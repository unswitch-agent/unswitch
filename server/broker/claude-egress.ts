import { locateInClaudeRequest } from "../disclosure/credential-place.ts";
import { credentialFinding } from "../disclosure/precheck.ts";
import { localRefusal } from "../models/local-refusals.ts";
import { providerAuthority, withProviderAuthority } from "./provider-authority.ts";
import { once } from "node:events";
// The subscription provider has its own narrow gateway. It only accepts TLS for
// the official API and account services, and the exact tool route for this turn.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { isolatedFetch } from "../egress/dispatch.ts";
import { stripHopByHopHeaders } from "../security/http-gateway.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { brokerDirectory, safeRmTree } from "../store/private.ts";
import { requireChildVolume } from "./child-volumes.ts";
import type { ClaudeInvocation } from "./claude-invocation.ts";
import { type BlockedRequest, sameSecret } from "./protocol.ts";

const MAX_EGRESS_BODY_BYTES = 32 * 1024 * 1024;

// https://code.claude.com/docs/en/network-config#network-access-requirements
const destinations = ["api.anthropic.com", "platform.claude.com", "claude.ai", "claude.com", "sso.claude.com"];
const linuxPort = 18765; // Each CLI has its own Linux network namespace.
let certificate: { cert: Buffer; key: Buffer; expires: number } | undefined;

function serverCertificate(dataDir: string) {
  if (certificate && Date.now() < certificate.expires) return certificate;
  requireChildVolume(dataDir, "work");
  const dir = fs.mkdtempSync(path.join(brokerDirectory(path.join(dataDir, "child-work")), "tls-"));
  try {
    const config = "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=leaf\n[dn]\nCN=Unswitch private subscription gateway\n[leaf]\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=" + destinations.map(s => "DNS:" + s).join(",") + "\n";
    fs.writeFileSync(path.join(dir, "config"), config, { mode: 0o600 });
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", "private", "-out", "public", "-config", "config"], { cwd: dir, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore", timeout: 15000 });
    certificate = { cert: fs.readFileSync(path.join(dir, "public")), key: fs.readFileSync(path.join(dir, "private")), expires: Date.now() + 86_400_000 };
    return certificate;
  } finally { safeRmTree(dir); }
}

function endError(res: http.ServerResponse, status: number) {
  if (!res.headersSent) res.writeHead(status, { "connection": "close" });
  res.end();
}

/** The CLI only learns that the request failed. The reason goes to the app outside the CLI. */
function blockedRequest(raw: string, data: unknown, inspect?: (data: unknown) => void): BlockedRequest | undefined {
  try {
    const findings = [credentialFinding(raw), credentialFinding(data)];
    if (findings.includes("credential")) return { kind: "secret_blocked", place: locateInClaudeRequest(data) };
    if (findings.some(Boolean)) return { kind: "content_unchecked" };
    inspect?.(data);
  } catch (error) {
    const secret = error instanceof Error && localRefusal(error.message) === "secret_blocked";
    return { kind: secret ? "secret_blocked" : "content_unchecked" };
  }
}

/** `outcome` follows model requests only. The last one that failed decides why the CLI stopped, so a failure
 * from the provider replaces an older local block and a request that got through changes nothing. */
async function forward(req: http.IncomingMessage, res: http.ServerResponse, destination: URL, send: typeof fetch,
  model?: { outcome: { blocked?: BlockedRequest }; inspect?: (data: unknown) => void }) {
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  const declared = Number(req.headers["content-length"]);
  if (declared > MAX_EGRESS_BODY_BYTES) return endError(res, 413);
  const outcome = destination.protocol === "https:" && destination.pathname.startsWith("/v1/messages") ? model?.outcome ?? {} : undefined;
  try {
    const bytes = await readBoundedStream(Readable.toWeb(req) as ReadableStream<Uint8Array>, MAX_EGRESS_BODY_BYTES);
    if (!bytes) return endError(res, 413);
    if (outcome) {
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return endError(res, 415);
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const data = req.headers["content-type"]?.includes("application/json") ? JSON.parse(raw) : raw;
      const blocked = blockedRequest(raw, data, model?.inspect);
      if (blocked) {
        outcome.blocked = blocked;
        return endError(res, 403);
      }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(stripHopByHopHeaders(req.headers, ["host", "content-length"]))) {
      if (value !== undefined) {
        for (const entry of Array.isArray(value) ? value : [value]) headers.append(name, entry);
      }
    }
    const reply = await send(destination, { method: req.method, headers, redirect: "manual", signal: abort.signal,
      ...(bytes.length ? { body: new Uint8Array(bytes) } : {}) });
    if (outcome && !reply.ok) outcome.blocked = undefined;
    const outHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(stripHopByHopHeaders(Object.fromEntries(reply.headers)))) {
      if (v !== undefined) outHeaders[k] = v;
    }
    const setCookies = typeof reply.headers.getSetCookie === "function" ? reply.headers.getSetCookie() : [];
    if (setCookies.length) outHeaders["set-cookie"] = setCookies;
    res.writeHead(reply.status, outHeaders);
    if (!reply.body) return res.end();
    for await (const data of Readable.fromWeb(reply.body as import("node:stream/web").ReadableStream<Uint8Array>)) {
      if (!res.write(data)) await once(res, "drain", { signal: abort.signal });
    }
    res.end();
  } catch {
    if (outcome && !abort.signal.aborted) outcome.blocked = undefined;
    if (res.headersSent) res.destroy(); else endError(res, 502);
  }
}

export async function openClaudeEgress(dataDir: string, runDir: string, invocation: ClaudeInvocation, runtimePort: number, providerFixture?: typeof fetch, inspect?: (data: unknown) => void) {
  if (providerFixture !== undefined && process.env.NODE_ENV !== "test") {
    throw new Error("openClaudeEgress providerFixture is available only when NODE_ENV is test.");
  }
  if (!["darwin", "linux"].includes(process.platform)) throw new Error("The subscription CLI requires a supported host sandbox.");
  const identity = serverCertificate(dataDir);
  const userPass = "claude:" + randomBytes(32).toString("hex");
  const auth = Buffer.from("Basic " + Buffer.from(userPass).toString("base64"));
  const budgets = { requestLimit: MAX_EGRESS_BODY_BYTES, responseLimit: MAX_EGRESS_BODY_BYTES, timeoutMs: 10 * 60_000 };
  const bridgeBudgets = { requestLimit: MAX_EGRESS_BODY_BYTES, responseLimit: MAX_EGRESS_BODY_BYTES, timeoutMs: 60 * 60_000 };
  const authority = providerAuthority();
  const outcome: { blocked?: BlockedRequest } = {};
  const providerSend: typeof fetch = providerFixture ? async (input, init) => { await authority?.(); return providerFixture(input, init); } : isolatedFetch(dataDir, { ...budgets, authorize: url => {
    if (url.protocol !== "https:" || url.port || !destinations.includes(url.hostname)) throw new Error("Unknown subscription destination.");
  } });
  const tlsServers = new Map(destinations.map(host => [host, https.createServer({ cert: identity.cert, key: identity.key }, (req, res) => {
    const target = req.url ?? "";
    if (![host, host + ":443"].includes(req.headers.host ?? "") || !/^\/(?!\/)/.test(target) || /[\\#]/.test(target)) return endError(res, 403);
    const destination = new URL("https://" + host + target);
    if (destination.hostname !== host) return endError(res, 403);
    void withProviderAuthority(authority, () => forward(req, res, destination, providerSend, { outcome, inspect }));
  })]));
  const bridge = invocation.action === "turn" ? "/mcp/" + invocation.bridgeToken : undefined;
  let activeBridgeRequests = 0;
  const MAX_BRIDGE_REQUESTS_PER_GATEWAY = 6;
  const listener = http.createServer((req, res) => {
    if (!bridge || req.url !== bridge || !["GET", "POST", "DELETE"].includes(req.method ?? "")) return endError(res, 403);
    if (activeBridgeRequests >= MAX_BRIDGE_REQUESTS_PER_GATEWAY) return endError(res, 503);
    activeBridgeRequests++;
    const target = new URL("http://127.0.0.1:" + runtimePort + bridge);
    void withProviderAuthority(undefined, () => forward(req, res, target, isolatedFetch(dataDir, {
      ...bridgeBudgets,
      loopback: true,
      bridgePool: true,
      skipProviderPolicy: true,
      authorize: url => {
        if (url.href !== target.href) throw new Error("Unknown tool bridge.");
      },
    }))).finally(() => { activeBridgeRequests--; });
  });
  listener.on("connect", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const supplied = req.headers["proxy-authorization"] ?? "";
    const match = /^([a-z0-9.-]+):443$/.exec(req.url ?? "");
    const server = match?.[1] ? tlsServers.get(match[1]) : undefined;
    if (!server || !sameSecret(auth.toString("utf8"), supplied)) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    server.emit("connection", socket);
  });
  const sockets = new Set<net.Socket>();
  listener.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  // Seatbelt names the loopback host, which includes IPv4 and IPv6. Reserve
  // both addresses before starting the CLI so another listener cannot share it.
  const ipv6 = net.createServer({ pauseOnConnect: true }, socket => {
    listener.emit("connection", socket);
    socket.resume();
  });
  const unixDir = process.platform === "linux" ? fs.mkdtempSync(path.join("/tmp", "unswitch-egress-")) : undefined;
  const socketPath = unixDir && path.join(unixDir, "gateway");
  const close = () => {
    for (const socket of sockets) socket.destroy();
    listener.close();
    if (ipv6.listening) ipv6.close();
    if (unixDir) safeRmTree(unixDir);
  };
  try {
    const caFile = path.join(runDir, "provider.pem");
    fs.writeFileSync(caFile, identity.cert, { flag: "wx", mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      if (socketPath) listener.listen(socketPath, resolve);
      else listener.listen(0, "127.0.0.1", resolve);
    });
    const port = socketPath ? linuxPort : (listener.address() as net.AddressInfo).port;
    if (!socketPath) {
      try {
        await new Promise<void>((resolve, reject) => {
          ipv6.once("error", reject);
          ipv6.listen({ port, host: "::1", ipv6Only: true }, resolve);
        });
      } catch (error) {
        if (!["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    const proxy = "http://" + userPass + "@127.0.0.1:" + port;
    return { port, socketPath, close, outcome, env: { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost", NODE_EXTRA_CA_CERTS: caFile, SSL_CERT_FILE: caFile } };
  } catch (error) { close(); throw error; }
}
