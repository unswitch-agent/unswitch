import { authorizeProviderSend } from "../broker/provider-authority.ts";
import net from "node:net";
import { once } from "node:events";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { isLoopbackHost } from "../../shared/http-target.ts";
import { wrapEgressWorkerCommand, spawnWrapped } from "../security/process-sandbox.ts";
import { assertSafePublicUrlWithPin } from "../security/ssrf.ts";
import { MAX_STANDARD_BODY_BYTES, stripHopByHopHeaders } from "../security/http-gateway.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { isCalendarReadMethod } from "../connectors/direct/calendar-effect.ts";
import type { CheckedWebRequest } from "./request.ts";

const workerPath = fileURLToPath(new URL("./http-worker.mjs", import.meta.url));
const maxHttpWorkers = 24;
const maxBridgeWorkers = 8;
const maxBrowserWorkers = 8;
const maxBrowserQueue = 64;
/** How long one address may take to answer while another is left to try. */
const CONNECT_ATTEMPT_MS = 5_000;
let activeHttpWorkers = 0;
let activeBridgeWorkers = 0;
let activeBrowserWorkers = 0;
const browserWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

function acquireBrowserSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("The browser request was cancelled."));
  if (activeBrowserWorkers < maxBrowserWorkers) {
    activeBrowserWorkers++;
    return Promise.resolve();
  }
  if (browserWaiters.length >= maxBrowserQueue) {
    return Promise.reject(new Error("The browser network gateway is busy. Try again shortly."));
  }
  return new Promise<void>((resolve, reject) => {
    const entry = {
      resolve: () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      reject: (err: Error) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    };
    const onAbort = () => {
      const idx = browserWaiters.indexOf(entry);
      if (idx !== -1) browserWaiters.splice(idx, 1);
      reject(new Error("The browser request was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    browserWaiters.push(entry);
  });
}

function releaseBrowserSlot() {
  const next = browserWaiters.shift();
  if (next) {
    next.resolve();
  } else if (activeBrowserWorkers > 0) {
    activeBrowserWorkers--;
  }
}

export function browserEgressPoolStats() {
  return { active: activeBrowserWorkers, queued: browserWaiters.length, maxWorkers: maxBrowserWorkers, maxQueue: maxBrowserQueue };
}

export interface WebReply { status: number; location: string | null; contentType: string; bodyBase64: string }
export interface BrowserReply { status: number; headers: string[]; bodyBase64: string }
type ProviderPolicy = (url: URL, method: string) => void;
let providerPolicy: ProviderPolicy | undefined;
/** Installed once by the production supervisor, before starting providers or accepting runtime requests. */
export function installProviderPolicy(check: ProviderPolicy) {
  if (providerPolicy) throw new Error("Provider policy is already initialized.");
  providerPolicy = check;
}
/** Test-only helper to install/restore a provider policy across multiple test brokers in one process. @internal */
export function _setProviderPolicyForTest(check: ProviderPolicy | undefined): ProviderPolicy | undefined {
  if (process.env.NODE_ENV !== "test") throw new Error("Test provider policy override is available in tests only.");
  const previous = providerPolicy;
  providerPolicy = check;
  return previous;
}
export function checkProviderPolicy(url: URL, method: string) {
  if (!providerPolicy) throw new Error("Web policy is unavailable.");
  providerPolicy(url, method);
}
const transferFailed = () => new Error("The isolated HTTP transfer did not complete.");
class PeerClosedBeforeHeaders extends Error {}

interface ConnectionOptions {
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Keep the provider deadline distinct from caller cancellation and browser retry policy. */
  providerDeadline?: AbortSignal;
  bridgePool?: boolean;
  browserSlotHeld?: boolean;
  browserRetry?: boolean;
}

function providerDeadlineExpired(opts: ConnectionOptions, signal: AbortSignal): boolean {
  return Boolean(opts.providerDeadline?.aborted && opts.providerDeadline.reason === signal.reason);
}

async function fetchOnConnection(dataDir: string, socket: net.Socket, request: CheckedWebRequest,
  signal: AbortSignal, authorize: () => void | Promise<void>, limit: number, complete: boolean,
  opts: ConnectionOptions = {}): Promise<Response> {
  signal.throwIfAborted();
  socket.pause();
  const fd = (socket as net.Socket & { _handle?: { fd: number } })._handle?.fd;
  if (fd === undefined || fd < 0) throw transferFailed();
  const isBridge = opts.bridgePool === true;
  const isBrowser = opts.browserSlotHeld === true;
  if (!isBrowser && (isBridge ? activeBridgeWorkers >= maxBridgeWorkers : activeHttpWorkers >= maxHttpWorkers)) {
    throw new Error("The HTTP gateway is busy. Try again shortly.");
  }
  const wrapped = wrapEgressWorkerCommand(workerPath, { dataDir });
  const child = spawnWrapped(wrapped, { cwd: "/", stdio: ["pipe", "pipe", "ignore", fd, "pipe"] });
  if (!isBrowser) {
    if (isBridge) activeBridgeWorkers++;
    else activeHttpWorkers++;
  }
  let released = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let idleExpired = false;
  const checkDeadline = (phase: "transfer" | "response") => {
    if (opts.providerDeadline && (idleExpired || providerDeadlineExpired(opts, signal))) {
      throw new Error(`The HTTP ${phase} timed out.`);
    }
  };
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
  const kill = () => { clearIdle(); child.kill("SIGKILL"); };
  const bumpIdle = () => {
    if (!opts.idleTimeoutMs) return;
    clearIdle();
    idleTimer = setTimeout(() => { idleExpired = true; kill(); }, opts.idleTimeoutMs);
    idleTimer.unref();
  };
  const release = () => {
    if (released) return;
    released = true;
    clearIdle();
    if (!isBrowser) {
      if (isBridge) activeBridgeWorkers--;
      else activeHttpWorkers--;
    }
    signal.removeEventListener("abort", kill);
    socket.destroy();
  };
  signal.addEventListener("abort", kill, { once: true });
  bumpIdle();
  const finished = new Promise<boolean>(resolve => {
    child.once("error", () => {
      release();
      resolve(false);
    });
    child.once("close", code => {
      release();
      resolve(code === 0);
    });
  });
  const checkResponseComplete = async () => {
    if (await finished) return;
    checkDeadline("response");
    throw new Error("HTTP worker did not finish (" + (child.exitCode ?? child.signalCode) + ").");
  };
  child.stdin!.on("error", kill);
  try {
    // TLS setup gets only the origin and a fixed transport hint. The path,
    // credentials, and all request bytes still wait for the live grant.
    const hint = isBrowser && opts.browserRetry ? "browser-retry " : "";
    child.stdin!.write(hint + new URL(request.url).origin + "\n");
    const metadata = (child.stdio[4] as Readable)[Symbol.asyncIterator]();
    const ready = await metadata.next();
    checkDeadline("transfer");
    if (ready.done && opts.providerDeadline && new URL(request.url).protocol === "https:") {
      await finished;
      // Stage 1 is socket/TLS setup. No request bytes have been released to the worker.
      if (child.exitCode !== null && child.exitCode >= 20 && child.exitCode < 30) {
        throw new Error("The TLS connection could not be established.");
      }
    }
    if (ready.done || !Buffer.from(ready.value).equals(Buffer.from([1]))) throw transferFailed();
    await authorizeProviderSend();
    await authorize();
    checkDeadline("transfer");
    signal.throwIfAborted();
    child.stdin!.end(JSON.stringify({ request, limit, complete }));
    let header = "";
    for await (const bytes of metadata) {
      bumpIdle();
      header += bytes.toString("latin1");
      if (header.length > 131_072) throw transferFailed();
      if (header.endsWith("\n")) break;
    }
    if (!header.endsWith("\n")) {
      await finished;
      checkDeadline("transfer");
      const code = child.exitCode;
      if (code === 34 || code === 35 || code === 37) {
        throw new PeerClosedBeforeHeaders(`The upstream server closed the connection before sending headers (${code}).`);
      }
      throw new Error("The isolated HTTP worker stopped before sending headers (" + (code ?? "signal") + ").");
    }
    const meta = JSON.parse(Buffer.from(header, "latin1").toString("utf8"));
    const headers = new Headers();
    for (let i = 0; i < meta.headers.length; i += 2) headers.append(meta.headers[i], meta.headers[i + 1]);
    if (request.method === "HEAD" || [204, 205, 304].includes(meta.status) || (meta.status >= 300 && meta.status < 400)) {
      await checkResponseComplete();
      return new Response(null, { status: meta.status, headers });
    }
    const content = Readable.from((async function* () {
      let received = 0;
      try {
        for await (const chunk of child.stdout!) {
          bumpIdle();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += buf.byteLength;
          // Broker independently enforces the response byte cap so a compromised remote-facing worker cannot OOM the broker.
          if (received > limit) {
            kill();
            throw new Error("The isolated HTTP response exceeded its size limit.");
          }
          yield buf;
        }
        await checkResponseComplete();
      } finally { kill(); }
    })());
    content.once("close", kill);
    return new Response(Readable.toWeb(content) as ReadableStream<Uint8Array>, { status: meta.status, headers });
  } catch (error) { kill(); throw error; }
}

async function connectAndFetch(dataDir: string, request: CheckedWebRequest, addresses: string[],
  signal: AbortSignal, authorize: () => void | Promise<void>, limit: number, complete: boolean,
  opts: ConnectionOptions = {}) {
  await authorizeProviderSend();
  await authorize();
  signal.throwIfAborted();
  const url = new URL(request.url);
  const connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
  const connectAbort = new AbortController();
  const onParentAbort = () => connectAbort.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const connectTimer = setTimeout(() => connectAbort.abort(), connectTimeoutMs);
  connectTimer.unref();
  let socket: net.Socket;
  try {
    socket = await connectAny(addresses, Number(url.port || (url.protocol === "https:" ? 443 : 80)), connectAbort.signal);
  } catch (error) {
    if (opts.providerDeadline && connectAbort.signal.aborted && (!signal.aborted || providerDeadlineExpired(opts, signal))) {
      throw new Error("The HTTP connection timed out.");
    }
    throw error;
  } finally {
    clearTimeout(connectTimer);
    signal.removeEventListener("abort", onParentAbort);
  }
  try { return await fetchOnConnection(dataDir, socket, request, signal, authorize, limit, complete, opts); }
  catch (error) { socket.destroy(); throw error; }
}

async function connectPinned(address: string, port: number, signal: AbortSignal) {
  if (!net.isIP(address)) throw new Error("A numeric destination is required.");
  signal.throwIfAborted();
  const socket = net.createConnection({ host: address, port });
  // Pause before Node handles connect. A parent read would race the worker on the shared receive queue.
  socket.pause();
  socket.on("error", () => {});
  const onAbort = () => socket.destroy();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await once(socket, "connect", { signal });
    signal.removeEventListener("abort", onAbort);
    return socket;
  } catch (error) {
    signal.removeEventListener("abort", onAbort);
    socket.destroy();
    throw error;
  }
}

/** Connects to the first of these checked addresses that answers. Nothing has been sent yet, so any request can use this. */
export async function connectAny(addresses: string[], port: number, signal: AbortSignal) {
  const [first, ...others] = addresses;
  if (!first) throw new Error("A numeric destination is required.");
  // Networks that drop one address family usually carry the other, so try that one second.
  const second = others.findIndex(address => net.isIP(address) !== net.isIP(first));
  const order = second > 0 ? [first, ...others.splice(second, 1), ...others] : addresses;
  for (const address of order.slice(0, -1)) {
    try {
      return await connectPinned(address, port, AbortSignal.any([signal, AbortSignal.timeout(CONNECT_ATTEMPT_MS)]));
    } catch { signal.throwIfAborted(); }
  }
  return connectPinned(order.at(-1)!, port, signal);
}

/** Resolve after authorization and connect to a numeric address from that answer. The worker cannot open a second socket. */
export async function dispatchPublic(dataDir: string, request: CheckedWebRequest, signal: AbortSignal,
  authorize: () => void, limit = MAX_STANDARD_BODY_BYTES, complete = true): Promise<WebReply> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  await authorizeProviderSend();
  authorize();
  const { addresses } = await assertSafePublicUrlWithPin(request.url);
  const response = await connectAndFetch(dataDir, request, addresses.map(a => a.address), timeout, authorize, limit, complete);
  const body = response.body ? await readBoundedStream(response.body, limit) : Buffer.alloc(0);
  if (body === null) throw new Error("The isolated HTTP response exceeded its size limit.");
  return { status: response.status, location: response.headers.get("location"), contentType: response.headers.get("content-type") ?? "",
    bodyBase64: body.toString("base64") };
}

const IDEMPOTENT_BROWSER_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isRetryableBrowserTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "ERR_SOCKET_CLOSED"
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : "";
  return (
    err instanceof PeerClosedBeforeHeaders ||
    /stopped before sending headers \((24|25|27)\)/.test(msg) ||
    msg === "The isolated HTTP transfer did not complete."
  );
}

function orderValidatedAddresses(entries: ReadonlyArray<{ address: string; family: number }>): string[] {
  // Prefer IPv4 candidates before IPv6 (avoids stalling on hosts with broken IPv6 routes),
  // deduplicated while retaining validated IPv6 fallbacks.
  const v4: string[] = [];
  const v6: string[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.address)) continue;
    seen.add(e.address);
    if (e.family === 4) v4.push(e.address);
    else v6.push(e.address);
  }
  return [...v4, ...v6];
}

/**
 * Dedicated bounded-pool egress dispatch for the hosted browser VM.
 * Requires an explicit non-optional `authorize` callback checked before DNS, before TCP connect,
 * and again after upstream TLS completes right before request bytes leave the host.
 */
export async function dispatchBrowser(
  dataDir: string,
  request: CheckedWebRequest,
  signal: AbortSignal,
  authorize: () => void | Promise<void>,
  opts: { limit?: number; timeoutMs?: number; idleTimeoutMs?: number; loopbackForTest?: boolean } = {},
): Promise<BrowserReply> {
  if (typeof authorize !== "function") throw new Error("Explicit broker browser grant is required.");
  const limit = opts.limit ?? 16 * 1024 * 1024;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(opts.timeoutMs ?? 30_000)]);
  await authorize();
  // Acquire bounded browser slot BEFORE opening any upstream TCP socket so queued
  // subresource bursts never hold idle sockets open against CDN reset timers.
  await acquireBrowserSlot(timeout);
  try {
    await authorize();
    const url = new URL(request.url);
    const localTest = opts.loopbackForTest === true && process.env.NODE_ENV === "test" && isLoopbackHost(url.hostname);
    const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const candidates = localTest
      ? [bareHost === "::1" ? "::1" : "127.0.0.1"]
      : orderValidatedAddresses((await assertSafePublicUrlWithPin(request.url)).addresses);
    const method = request.method.toUpperCase();
    const bodyless = request.body === undefined && request.bodyBase64 === undefined;
    const maxAttempts = bodyless && IDEMPOTENT_BROWSER_METHODS.has(method) ? 3 : 1;
    const read = method === "GET" || method === "HEAD";

    let lastErr: unknown;
    let response: Response | undefined;
    let addressIndex = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      timeout.throwIfAborted();
      const address = candidates[addressIndex % candidates.length]!;
      try {
        response = await connectAndFetch(dataDir, request, [address], timeout, authorize, limit, true, {
          browserSlotHeld: true,
          // A reset can be specific to HTTP/1.1. Negotiate on a fresh socket
          // for the second read, leaving the last attempt as a 1.1 fallback.
          browserRetry: attempt === 1 && read,
          idleTimeoutMs: opts.idleTimeoutMs ?? 15_000,
          connectTimeoutMs: 12_000,
        });
        break;
      } catch (err) {
        lastErr = err;
        if (timeout.aborted || attempt + 1 >= maxAttempts || !isRetryableBrowserTransportError(err)) {
          throw err;
        }
        // If the first peer was reachable, negotiate on that same address
        // before trying a different (possibly unreachable IPv6) route.
        if (attempt !== 0 || !read || !(err instanceof PeerClosedBeforeHeaders)) addressIndex++;
        await new Promise<void>((resolve) => {
          const onAbort = () => { clearTimeout(t); resolve(); };
          const t = setTimeout(() => { timeout.removeEventListener("abort", onAbort); resolve(); }, 120 * (attempt + 1));
          t.unref();
          timeout.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
    if (!response) throw lastErr instanceof Error ? lastErr : transferFailed();
    const body = response.body ? await readBoundedStream(response.body, limit) : Buffer.alloc(0);
    if (body === null) throw new Error("The isolated browser response exceeded its size limit.");
    const flatHeaders: string[] = [];
    for (const [k, v] of response.headers.entries()) {
      flatHeaders.push(k, v);
    }
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    if (setCookies.length) {
      // Replace combined set-cookie entry with individual header entries.
      const filtered: string[] = [];
      for (let i = 0; i < flatHeaders.length; i += 2) {
        if (flatHeaders[i] !== "set-cookie") filtered.push(flatHeaders[i]!, flatHeaders[i + 1]!);
      }
      for (const sc of setCookies) filtered.push("set-cookie", sc);
      return { status: response.status, headers: filtered, bodyBase64: body.toString("base64") };
    }
    return { status: response.status, headers: flatHeaders, bodyBase64: body.toString("base64") };
  } finally {
    releaseBrowserSlot();
  }
}

/** Private broker adapter for fixed providers, model storage and explicitly enrolled MCP endpoints. */
export function isolatedFetch(dataDir: string, options: {
  authorize: (url: URL) => void; loopback?: boolean; responseLimit?: number; requestLimit?: number;
  timeoutMs?: number; idleTimeoutMs?: number; bridgePool?: boolean; skipProviderPolicy?: boolean; caldav?: true;
  /** For a server the person runs. Returns the checked addresses to connect to, or throws. It also decides whether http is fine. */
  ownAddresses?: (url: URL) => Promise<string[]>;
}): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    // Only calendar adapters map DAV discovery and queries to read rules. Forward the original method.
    const policyMethod = options.caldav && isCalendarReadMethod(request.method) ? "GET" : request.method;
    const authorize = () => {
      options.authorize(url);
      if (!options.skipProviderPolicy) checkProviderPolicy(url, policyMethod);
    };
    await authorizeProviderSend();
    authorize();
    const local = Boolean(options.loopback && isLoopbackHost(url.hostname));
    const protocolOk = url.protocol === "https:" || ((local || options.ownAddresses) && url.protocol === "http:");
    if (url.username || url.password || !protocolOk) throw new Error("Unsupported provider address.");
    const providerDeadline = AbortSignal.timeout(options.timeoutMs ?? 120_000);
    const timeout = AbortSignal.any([request.signal, providerDeadline]);
    const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const addresses = options.ownAddresses ? await options.ownAddresses(url) : local
      ? [bareHost === "::1" ? "::1" : "127.0.0.1"]
      : (await assertSafePublicUrlWithPin(url.href)).addresses.map(a => a.address);
    const body = request.body ? await readBoundedStream(request.body, options.requestLimit ?? 32 * 1024 * 1024) : undefined;
    if (body === null) throw new Error("Provider request exceeds its size limit.");
    const headers = stripHopByHopHeaders(Object.fromEntries(request.headers), ["host", "content-length"]);
    const outgoing = { url: url.href, headers, method: request.method, ...(body ? { bodyBase64: body.toString("base64") } : {}) };
    const response = await connectAndFetch(dataDir, outgoing, addresses, timeout, authorize, options.responseLimit ?? 32 * 1024 * 1024, true, {
      providerDeadline,
      idleTimeoutMs: options.idleTimeoutMs,
      bridgePool: options.bridgePool,
    });
    if (response.status >= 300 && response.status < 400 && request.redirect !== "manual") throw new Error("The provider returned a redirect.");
    return response;
  };
}
