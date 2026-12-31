import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { MAX_UPLOAD_MS } from "../../shared/connector-files.ts";
import { isCanonicalApiPath } from "../security/gate-helpers.ts";
import {
  buildTailscaleOrigin,
  isTailscaleIpv4,
  isTailscaleIpv6,
  isValidTailscaleHostname,
} from "../security/lan-address.ts";
import { buildSecurityHeadersRecord } from "../../shared/security-headers.ts";
import type { SignInReturn } from "./sign-in-return.ts";

export interface LanHttpsProxy {
  port: number;
  hostname: () => string;
  origin: () => string;
  bindAddressesKey: string;
  updateCert: (hostname: string, certPem: string, keyPem: string) => void;
  close: () => Promise<void>;
}

export interface StartLanHttpsProxyOptions {
  runtimePort: number;
  webPort?: number;
  httpsPort?: number;
  /** Last-used HTTPS port to try first (with brief EADDRINUSE retry during fast restarts) before scanning fallback ports. */
  preferredPort?: number;
  /** Max time to wait for the preferred/default port to free up across a restart before falling back. */
  retryPreferredPortMs?: number;
  proxySecret: string;
  hostname: string;
  certPem: string;
  keyPem: string;
  bindAddresses: string[];
  /**
   * For a system without a Tailscale address of its own, which is WSL. The listener then stays on 127.0.0.1, and this has
   * Tailscale on Windows pass connections on to its port. False when that port is taken there.
   */
  openOnWindows?: (port: number) => Promise<boolean>;
  /** Answers the one callback address of a sign-in started on a paired device. */
  signInReturn?: SignInReturn;
  /** How long a request may pause before all of it has arrived. */
  uploadIdleMs?: number;
  allowLoopbackForTest?: boolean;
}

const signInPageHeaders = {
  ...buildSecurityHeadersRecord(),
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

const STRIPPED_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
  "x-unswitch-proxy-auth",
  "x-unswitch-https-host",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
]);

function rejectJson(res: http.ServerResponse, status: 400 | 403, error: string): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error }));
}

function listenOnAddress(server: https.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      // Prevent transient post-listen socket errors (e.g. Tailscale interface sleep/wake) from crashing the broker.
      server.on("error", () => undefined);
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("Could not determine bound HTTPS port."));
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host, port });
  });
}

/**
 * Starts the broker-owned TLS reverse proxy bound strictly to the host's Tailscale interface IP(s), or in WSL to 127.0.0.1,
 * serving a real Tailscale-provisioned Let's Encrypt certificate for `<node>.<tailnet>.ts.net`.
 */
export async function startLanHttpsProxy(opts: StartLanHttpsProxyOptions): Promise<LanHttpsProxy> {
  let currentHostname = opts.hostname.trim().toLowerCase();
  if (!isValidTailscaleHostname(currentHostname)) {
    throw new TypeError("Invalid Tailscale hostname.");
  }
  const bindAddresses = opts.openOnWindows ? ["127.0.0.1"] : opts.bindAddresses.map((addr) => addr.trim()).filter(Boolean);
  if (!bindAddresses.length) {
    throw new Error("At least one Tailscale bind address is required.");
  }
  const allowLoopback = opts.openOnWindows !== undefined || (opts.allowLoopbackForTest === true && process.env.NODE_ENV === "test");
  for (const addr of bindAddresses) {
    const isAllowedLoopback = allowLoopback && (addr === "127.0.0.1" || addr === "::1");
    if (!isAllowedLoopback && !isTailscaleIpv4(addr) && !isTailscaleIpv6(addr)) {
      throw new RangeError(`Refusing non-Tailscale bind address: ${addr}`);
    }
  }

  let currentCertPem = opts.certPem;
  let currentKeyPem = opts.keyPem;
  let boundPort = 0;

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    // Without a handler for it, Node closes the connection when the time is up.
    req.setTimeout(opts.uploadIdleMs ?? 30_000);
    req.once("end", () => req.setTimeout(0));
    const rawHost = (req.headers.host ?? "").trim().toLowerCase();
    if (rawHost !== `${currentHostname}:${boundPort}`) {
      return rejectJson(res, 403, "Not allowed.");
    }

    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || !isCanonicalApiPath(rawUrl)) {
      return rejectJson(res, 400, "Invalid request path.");
    }
    let url: URL;
    try {
      url = new URL(rawUrl, buildTailscaleOrigin(currentHostname, boundPort));
    } catch {
      return rejectJson(res, 400, "Invalid request path.");
    }
    const { pathname } = url;
    const returned = opts.signInReturn?.answer(req.method, url);
    if (returned) {
      res.writeHead(returned.status, signInPageHeaders);
      res.end(returned.page);
      return;
    }
    const lowerPath = pathname.toLowerCase();
    if (
      lowerPath === "/internal" ||
      lowerPath.startsWith("/internal/") ||
      lowerPath === "/mcp" ||
      lowerPath.startsWith("/mcp/") ||
      lowerPath === "/oauth" ||
      lowerPath.startsWith("/oauth/") ||
      lowerPath === "/api/session/recover" ||
      lowerPath.startsWith("/api/session/recover/")
    ) {
      return rejectJson(res, 403, "Not allowed.");
    }

    const isApi = pathname === "/api" || pathname.startsWith("/api/");
    const forwardToWeb = opts.webPort !== undefined && !isApi;
    const targetPort = forwardToWeb ? opts.webPort! : opts.runtimePort;

    const outHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (STRIPPED_HEADERS.has(lower) || v === undefined) continue;
      outHeaders[lower] = v;
    }
    if (forwardToWeb) {
      outHeaders.host = `127.0.0.1:${targetPort}`;
    } else {
      outHeaders.host = rawHost;
      outHeaders["x-unswitch-proxy-auth"] = opts.proxySecret;
      outHeaders["x-unswitch-https-host"] = rawHost;
    }

    const upstreamReq = http.request(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: req.method ?? "GET",
        path: rawUrl,
        headers: outHeaders,
      },
      (upstreamRes) => {
        const contentType = String(upstreamRes.headers["content-type"] ?? "").toLowerCase();
        // Disable socket timeouts ONLY after the local runtime confirms an authenticated SSE stream.
        if (
          (pathname === "/api/events" || pathname === "/api/plugins/browser/stream") &&
          upstreamRes.statusCode === 200 &&
          contentType.startsWith("text/event-stream")
        ) {
          req.setTimeout(0);
          res.setTimeout(0);
          upstreamReq.setTimeout(0);
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.on("error", () => res.destroy());
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Local runtime unavailable." }));
      } else {
        res.destroy();
      }
    });
    req.on("aborted", () => upstreamReq.destroy());
    req.on("error", () => upstreamReq.destroy());
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  };

  const sockets = new Set<net.Socket>();
  const servers: https.Server[] = [];
  const createTrackedServer = () => {
    const srv = https.createServer({ key: currentKeyPem, cert: currentCertPem }, handler);
    // Bound concurrent connections and slow-loris / unauthenticated stalls on the broker TLS listener.
    srv.maxConnections = 128;
    srv.headersTimeout = 15_000;
    srv.requestTimeout = MAX_UPLOAD_MS;
    srv.keepAliveTimeout = 15_000;
    srv.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    return srv;
  };

  const candidates: number[] = [];
  const addCandidate = (port: number) => {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
    if (port === opts.runtimePort || port === opts.webPort) return;
    if (!candidates.includes(port)) candidates.push(port);
  };
  if (opts.httpsPort !== undefined) {
    if (!Number.isInteger(opts.httpsPort) || (opts.httpsPort !== 0 && (opts.httpsPort < 1024 || opts.httpsPort > 65535))) {
      throw new RangeError("Invalid HTTPS port.");
    }
    candidates.push(opts.httpsPort);
  } else {
    if (opts.preferredPort !== undefined) addCandidate(opts.preferredPort);
    for (let port = opts.runtimePort + 1; port <= Math.min(65535, opts.runtimePort + 20); port++) {
      addCandidate(port);
    }
  }

  let lastErr: unknown;
  const primaryBindAddress = bindAddresses[0];
  if (!primaryBindAddress) throw new Error("No bind address available for Tailscale HTTPS proxy.");
  const retryPreferredMs =
    opts.retryPreferredPortMs !== undefined
      ? Math.max(0, opts.retryPreferredPortMs)
      : opts.httpsPort === undefined && process.env.NODE_ENV !== "test"
        ? 2_500
        : 0;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const retryDeadline = i === 0 && retryPreferredMs > 0 ? Date.now() + retryPreferredMs : 0;
    while (true) {
      const primary = createTrackedServer();
      try {
        const port = await listenOnAddress(primary, primaryBindAddress, candidate);
        if (opts.openOnWindows && !(await opts.openOnWindows(port))) {
          throw Object.assign(new Error(`Another program on Windows uses port ${port}.`), { code: "EADDRINUSE" });
        }
        boundPort = port;
        servers.push(primary);
        lastErr = undefined;
        break;
      } catch (err) {
        if (primary.listening) {
          try {
            primary.close();
          } catch {
            // Best-effort cleanup of a failed listen attempt before retrying or moving to the next candidate.
          }
        }
        lastErr = err;
        const code = (err as NodeJS.ErrnoException).code;
        // On Windows, Hyper-V/WinNAT excluded ranges and exclusive socket conflicts can report EACCES instead of EADDRINUSE.
        const retryablePortErr = code === "EADDRINUSE" || (process.platform === "win32" && code === "EACCES");
        if (retryablePortErr && retryDeadline > 0 && Date.now() < retryDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          continue;
        }
        if (opts.httpsPort !== undefined || !retryablePortErr) {
          throw err;
        }
        break;
      }
    }
    if (boundPort) break;
  }
  if (!boundPort) {
    throw lastErr ?? new Error("Could not find a free port for Tailscale HTTPS proxy.");
  }

  // Bind optional secondary Tailscale addresses (e.g. fd7a:... IPv6) on the same port when present.
  for (const extraAddr of bindAddresses.slice(1)) {
    const secondary = createTrackedServer();
    try {
      await listenOnAddress(secondary, extraAddr, boundPort);
      servers.push(secondary);
    } catch {
      try {
        secondary.close();
      } catch {
        // Primary listener is active; ignore secondary address bind failure (e.g. IPv6 unavailable).
      }
    }
  }

  const updateCert = (nextHostname: string, nextCertPem: string, nextKeyPem: string) => {
    const cleanHost = nextHostname.trim().toLowerCase();
    if (!isValidTailscaleHostname(cleanHost)) {
      throw new TypeError("Invalid Tailscale hostname.");
    }
    currentHostname = cleanHost;
    currentCertPem = nextCertPem;
    currentKeyPem = nextKeyPem;
    for (const srv of servers) {
      srv.setSecureContext({ key: nextKeyPem, cert: nextCertPem });
    }
  };

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      servers.map(async (srv) => {
        const waitClose = once(srv, "close");
        srv.close();
        await waitClose;
      }),
    );
  };

  return {
    port: boundPort,
    hostname: () => currentHostname,
    origin: () => buildTailscaleOrigin(currentHostname, boundPort),
    bindAddressesKey: bindAddresses.join(","),
    updateCert,
    close,
  };
}
