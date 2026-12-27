import { once } from "node:events";
import { mkdtempSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { isVoiceLocalFallbackReason } from "../../shared/voice.ts";
import { BRAND } from "../../shared/brand.ts";
import { MAX_UPLOAD_MS } from "../../shared/connector-files.ts";
import { buildSecurityHeadersRecord, PRODUCTION_SECURE_HEADERS } from "../../shared/security-headers.ts";
import { registerProductionStatic } from "../static-spa.ts";
import type { TailscaleProxyConfig } from "./tailscale.ts";

const dataType = /^(?:application\/(?:json|octet-stream|pdf|x-ndjson)|text\/(?:plain|event-stream|csv)|image\/(?:jpeg|png|gif|webp|avif)|audio\/(?:mpeg|mp4|wav|webm|ogg)|video\/(?:webm|mp4))$/;
const apiHeaders = {
  ...buildSecurityHeadersRecord(),
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Cache-Control": "no-store",
};

function isEmptyChunk(chunk: unknown): boolean {
  return (typeof chunk === "string" || chunk instanceof Uint8Array) && chunk.length === 0;
}

/** Open a fresh AF_UNIX socket per request and skip trailing zero-byte flush writes. */
function openApiSocket(socketPath: string): net.Socket {
  const socket = net.createConnection(socketPath);
  const rawWrite = socket._write.bind(socket);
  socket._write = (chunk, encoding, callback) => {
    // OutgoingMessage.end() appends a zero-byte write after Content-Length bodies to trigger
    // "finish". If the runtime has already replied and closed the Connection: close AF_UNIX
    // socket, write(fd, "", 0) fails synchronously with EPIPE and tears down the socket before
    // libuv reads the buffered HTTP response.
    if (!socket.connecting && !socket.destroyed && isEmptyChunk(chunk)) {
      callback();
      return;
    }
    rawWrite(chunk, encoding, callback);
  };
  if (socket._writev) {
    const rawWritev = socket._writev.bind(socket);
    socket._writev = (chunks, callback) => {
      if (!socket.connecting && !socket.destroyed) {
        const nonEmpty = chunks.filter((entry) => !isEmptyChunk(entry.chunk));
        if (nonEmpty.length === 0) {
          callback();
          return;
        }
        if (nonEmpty.length !== chunks.length) {
          rawWritev(nonEmpty, callback);
          return;
        }
      }
      rawWritev(chunks, callback);
    };
  }
  return socket;
}

/** Forward data streams, never runtime-selected response policies, executable types or redirects. */
function relay(req: http.IncomingMessage, res: http.ServerResponse, socketPath: string, port: number) {
  const headers: http.OutgoingHttpHeaders = { ...req.headers, connection: "close" };
  for (const name of ["transfer-encoding", "upgrade", "trailer", "expect", "proxy-connection", "keep-alive", "te"]) delete headers[name];
  let replied = false;
  const upstream = http.request({ path: req.url, method: req.method, headers, createConnection: () => openApiSocket(socketPath) }, reply => {
    replied = true;
    const type = reply.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
    const status = reply.statusCode ?? 502;
    res.statusCode = status >= 200 && status <= 599 && (status < 300 || status >= 400) ? status : 502;
    for (const [key, value] of Object.entries(apiHeaders)) res.setHeader(key, value);
    const path = req.url?.split("?", 1)[0];
    // Only this fixed broker-authored page may be HTML. Discard all runtime text, headers and URLs.
    if (req.method === "GET" && path === "/oauth/oura/callback" && type === "text/html") {
      const success = status === 200;
      const title = success ? "Oura Ring is connected" : "Oura sign-in did not finish";
      const note = success ? "You can close this tab and return to the app." : "Return to the app and start sign-in again.";
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Referrer-Policy", "no-referrer");
      reply.on("error", () => reply.destroy());
      reply.resume();
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><main><h1>${title}</h1><p>${note}</p></main></html>`);
      upstream.destroy();
      return;
    }
    const speak = req.method === "POST" && path === "/api/voice/speak";
    const pcm = speak && status === 200 && type === "audio/pcm";
    if (speak) {
      const provider = reply.headers["x-voice-provider"];
      const reason = reply.headers["x-voice-fallback-reason"];
      if (status === 204 && provider === "device") {
        res.setHeader("X-Voice-Provider", provider);
        if (isVoiceLocalFallbackReason(reason)) res.setHeader("X-Voice-Fallback-Reason", reason);
      } else if (status === 200 && (provider === "kokoro" || provider === "elevenlabs")) {
        res.setHeader("X-Voice-Provider", provider);
      }
      if (pcm && reply.headers["x-sample-rate"] === "24000") res.setHeader("X-Sample-Rate", "24000");
    }
    if (req.method === "POST" && status === 200 && type === "image/png" && /^\/api\/artifacts\/[\w-]+\/pdf-preview$/.test(path ?? "")) {
      for (const name of ["x-pdf-page", "x-pdf-page-count", "x-pdf-width", "x-pdf-height"]) {
        const value = reply.headers[name];
        if (typeof value === "string" && /^[1-9]\d{0,6}$/.test(value)) res.setHeader(name, value);
      }
    }
    res.setHeader("Content-Type", pcm || dataType.test(type) ? type + (type.startsWith("text/") ? "; charset=utf-8" : "") : "application/octet-stream");
    for (const key of ["content-range", "accept-ranges", "content-length", "retry-after"]) {
      const value = reply.headers[key];
      if (value) res.setHeader(key, value);
    }
    const disposition = reply.headers["content-disposition"];
    if (disposition && /^attachment(?:;|$)/i.test(disposition)) res.setHeader("Content-Disposition", disposition);
    const cookies = reply.headers["set-cookie"]?.filter(value =>
      value.startsWith(BRAND.cookieName + "_" + port + "=") &&
      /^(?:[0-9a-f]{64})?; Path=\/[^;]*; HttpOnly; SameSite=Strict; Max-Age=\d+(?:; Secure)?$/.test(value.slice(value.indexOf("=") + 1)));
    if (cookies?.length) res.setHeader("Set-Cookie", cookies);
    res.flushHeaders();
    reply.on("error", () => res.destroy());
    reply.pipe(res);
  });
  upstream.on("error", () => {
    if (res.writableEnded) return;
    if (replied || res.headersSent) res.destroy();
    else res.writeHead(502, apiHeaders).end();
  });
  req.on("aborted", () => upstream.destroy());
  req.on("error", () => upstream.destroy());
  res.once("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

/** The runtime inherits only an AF_UNIX listener. The broker is the only HTTP origin owner. */
export async function openTrustedUI(port: number, dist: string, proxy: () => TailscaleProxyConfig | null) {
  const app = new Hono();
  app.use("*", secureHeaders(PRODUCTION_SECURE_HEADERS));
  if (!registerProductionStatic(app, dist)) throw new Error("Trusted UI build is missing.");
  const assets = getRequestListener(app.fetch);
  const directory = mkdtempSync("/tmp/unswitch-ui-");
  const socketPath = directory + "/api";
  const backend = net.createServer(socket => socket.destroy());
  const servers: http.Server[] = [];
  const close = () => { if (backend.listening) backend.close(); };
  const shutdown = () => {
    close();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    try { unlinkSync(socketPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    rmdirSync(directory);
  };
  async function bind(host: string) {
    const server = http.createServer((req, res) => {
      const authority = req.headers.host?.toLowerCase();
      const tls = proxy();
      const fromProxy = req.headers["x-unswitch-proxy-auth"] !== undefined || req.headers["x-unswitch-https-host"] !== undefined;
      const allowed = fromProxy
        ? tls && req.headers["x-unswitch-proxy-auth"] === tls.proxySecret &&
          authority === tls.hostname + ":" + tls.httpsPort && req.headers["x-unswitch-https-host"] === authority
        : ["localhost", "127.0.0.1", "[::1]"].some(name => authority === name + ":" + port);
      if (!allowed || !req.url?.startsWith("/") || req.url.startsWith("//")) return res.writeHead(403, apiHeaders).end();
      if (/^\/(?:api|oauth|internal|mcp)(?:\/|\?|$)/.test(req.url)) return relay(req, res, socketPath, port);
      void assets(req, res);
    });
    server.requestTimeout = MAX_UPLOAD_MS;
    server.listen({ host, port, ipv6Only: host === "::1" });
    await once(server, "listening");
    servers.push(server);
    const address = server.address();
    if (address && typeof address !== "string") port = address.port;
  }
  try {
    backend.listen(directory + "/handoff");
    await once(backend, "listening");
    // Node unlinks the original name when closing the parent's descriptor after spawn.
    renameSync(directory + "/handoff", socketPath);
    const fd = (backend as net.Server & { _handle?: { fd?: number } })._handle?.fd;
    if (fd === undefined || fd < 0) throw new Error("No private API listener.");
    await bind("127.0.0.1");
    try { await bind("::1"); } catch (error) {
      if (!["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    return { ipv4: fd, ipv6: undefined, port, close, shutdown };
  } catch (error) { shutdown(); throw error; }
}
