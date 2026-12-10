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
import type { CheckedWebRequest } from "./request.ts";

const workerPath = fileURLToPath(new URL("./http-worker.mjs", import.meta.url));
const maxHttpWorkers = 24;
const maxBridgeWorkers = 8;
let activeHttpWorkers = 0;
let activeBridgeWorkers = 0;
export interface WebReply { status: number; location: string | null; contentType: string; bodyBase64: string }
type ProviderPolicy = (url: URL, method: string) => void;
let providerPolicy: ProviderPolicy | undefined;
/** Installed once by the production supervisor, before starting providers or accepting runtime requests. */
export function installProviderPolicy(check: ProviderPolicy) {
  if (providerPolicy) throw new Error("Provider policy is already initialized.");
  providerPolicy = check;
}
/** Test-only helper to install/restore a provider policy across multiple test brokers in one process. */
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

async function fetchOnConnection(dataDir: string, socket: net.Socket, request: CheckedWebRequest,
  signal: AbortSignal, authorize: () => void, limit: number, complete: boolean,
  opts: { idleTimeoutMs?: number; bridgePool?: boolean } = {}): Promise<Response> {
  signal.throwIfAborted();
  socket.pause();
  const fd = (socket as net.Socket & { _handle?: { fd: number } })._handle?.fd;
  if (fd === undefined || fd < 0) throw transferFailed();
  const isBridge = opts.bridgePool === true;
  if (isBridge ? activeBridgeWorkers >= maxBridgeWorkers : activeHttpWorkers >= maxHttpWorkers) {
    throw new Error("The HTTP gateway is busy. Try again shortly.");
  }
  const wrapped = wrapEgressWorkerCommand(workerPath, { dataDir });
  const child = spawnWrapped(wrapped, { cwd: "/", stdio: ["pipe", "pipe", "ignore", fd, "pipe"] });
  if (isBridge) activeBridgeWorkers++;
  else activeHttpWorkers++;
  let released = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
  const kill = () => { clearIdle(); child.kill("SIGKILL"); };
  const bumpIdle = () => {
    if (!opts.idleTimeoutMs) return;
    clearIdle();
    idleTimer = setTimeout(kill, opts.idleTimeoutMs);
    idleTimer.unref();
  };
  const release = () => {
    if (released) return;
    released = true;
    clearIdle();
    if (isBridge) activeBridgeWorkers--;
    else activeHttpWorkers--;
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
  child.stdin!.on("error", kill);
  try {
    // Only the origin is available to the worker during TLS setup.
    child.stdin!.write(new URL(request.url).origin + "\n");
    const metadata = (child.stdio[4] as Readable)[Symbol.asyncIterator]();
    const ready = await metadata.next();
    if (ready.done || !Buffer.from(ready.value).equals(Buffer.from([1]))) throw transferFailed();
    await authorizeProviderSend();
    authorize();
    signal.throwIfAborted();
    child.stdin!.end(JSON.stringify({ request, limit, complete }));
    let header = "";
    for await (const bytes of metadata) {
      bumpIdle();
      header += bytes.toString("latin1");
      if (header.length > 65536) throw transferFailed();
      if (header.endsWith("\n")) break;
    }
    if (!header.endsWith("\n")) { await finished; throw new Error("The isolated HTTP worker stopped before sending headers (" + (child.exitCode ?? "signal") + ")."); }
    const meta = JSON.parse(Buffer.from(header, "latin1").toString("utf8"));
    const headers = new Headers();
    for (let i = 0; i < meta.headers.length; i += 2) headers.append(meta.headers[i], meta.headers[i + 1]);
    if (request.method === "HEAD" || [204, 205, 304].includes(meta.status) || (meta.status >= 300 && meta.status < 400)) {
      if (!await finished) throw new Error("HTTP worker did not finish (" + (child.exitCode ?? child.signalCode) + ").");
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
        if (!await finished) throw new Error("HTTP worker did not finish (" + (child.exitCode ?? child.signalCode) + ").");
      } finally { kill(); }
    })());
    content.once("close", kill);
    return new Response(Readable.toWeb(content) as ReadableStream<Uint8Array>, { status: meta.status, headers });
  } catch (error) { kill(); throw error; }
}

async function connectAndFetch(dataDir: string, request: CheckedWebRequest, address: string,
  signal: AbortSignal, authorize: () => void, limit: number, complete: boolean,
  opts: { idleTimeoutMs?: number; connectTimeoutMs?: number; bridgePool?: boolean } = {}) {
  await authorizeProviderSend();
  authorize();
  signal.throwIfAborted();
  const url = new URL(request.url);
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(opts.connectTimeoutMs ?? 30_000)]);
  const socket = await connectPinned(address, Number(url.port || (url.protocol === "https:" ? 443 : 80)), connectSignal);
  try { return await fetchOnConnection(dataDir, socket, request, signal, authorize, limit, complete, opts); }
  catch (error) { socket.destroy(); throw error; }
}

export async function connectPinned(address: string, port: number, signal: AbortSignal) {
  if (!net.isIP(address)) throw new Error("A numeric destination is required.");
  const socket = net.createConnection({ host: address, port, signal });
  // Pause before Node handles connect. A parent read would race the worker on the shared receive queue.
  socket.pause();
  socket.on("error", () => {});
  try { await once(socket, "connect", { signal }); return socket; }
  catch (error) { socket.destroy(); throw error; }
}

/** Resolve after authorization and connect to that numeric address. The worker cannot open a second socket. */
export async function dispatchPublic(dataDir: string, request: CheckedWebRequest, signal: AbortSignal,
  authorize: () => void, limit = MAX_STANDARD_BODY_BYTES, complete = true): Promise<WebReply> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  await authorizeProviderSend();
  authorize();
  const { pinned } = await assertSafePublicUrlWithPin(request.url);
  const response = await connectAndFetch(dataDir, request, pinned.address, timeout, authorize, limit, complete);
  const body = response.body ? await readBoundedStream(response.body, limit) : Buffer.alloc(0);
  if (body === null) throw new Error("The isolated HTTP response exceeded its size limit.");
  return { status: response.status, location: response.headers.get("location"), contentType: response.headers.get("content-type") ?? "",
    bodyBase64: body.toString("base64") };
}

/** Private broker adapter for fixed providers, model storage and explicitly enrolled MCP endpoints. */
export function isolatedFetch(dataDir: string, options: {
  authorize: (url: URL) => void; loopback?: boolean; responseLimit?: number; requestLimit?: number;
  timeoutMs?: number; idleTimeoutMs?: number; bridgePool?: boolean; skipProviderPolicy?: boolean;
}): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const authorize = () => {
      options.authorize(url);
      if (!options.skipProviderPolicy) checkProviderPolicy(url, request.method);
    };
    await authorizeProviderSend();
    authorize();
    const local = Boolean(options.loopback && isLoopbackHost(url.hostname));
    const protocolOk = url.protocol === "https:" || (local && url.protocol === "http:");
    if (url.username || url.password || !protocolOk) throw new Error("Unsupported provider address.");
    const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs ?? 120_000)]);
    const bareHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const address = local ? (bareHost === "::1" ? "::1" : "127.0.0.1") : (await assertSafePublicUrlWithPin(url.href)).pinned.address;
    const body = request.body ? await readBoundedStream(request.body, options.requestLimit ?? 32 * 1024 * 1024) : undefined;
    if (body === null) throw new Error("Provider request exceeds its size limit.");
    const headers = stripHopByHopHeaders(Object.fromEntries(request.headers), ["host", "content-length"]);
    const outgoing = { url: url.href, headers, method: request.method, ...(body ? { bodyBase64: body.toString("base64") } : {}) };
    const response = await connectAndFetch(dataDir, outgoing, address, timeout, authorize, options.responseLimit ?? 32 * 1024 * 1024, true, {
      idleTimeoutMs: options.idleTimeoutMs,
      bridgePool: options.bridgePool,
    });
    if (response.status >= 300 && response.status < 400 && request.redirect !== "manual") throw new Error("The provider returned a redirect.");
    return response;
  };
}
