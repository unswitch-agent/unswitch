import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";
import { spawnWrapped, wrapEgressWorkerCommand } from "../security/process-sandbox.ts";
import { authorizeProviderSend } from "../broker/provider-authority.ts";
import { checkProviderPolicy, connectPinned } from "./dispatch.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";
import { assertSafePublicUrlWithPin } from "../security/ssrf.ts";
import { buildImapOptions, type DirectMailAppId } from "../broker/direct-mail-transport.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";

const workerPath = fileURLToPath(new URL("./mail-relay.mjs", import.meta.url));
const maxMailWorkers = 16;
let activeMailWorkers = 0;

/** Called only with a host and port returned by the account's verified mail profile. */
export async function mailConnection(
  dataDir: string,
  app: DirectMailAppId,
  host: string,
  port: number,
  callerSignal?: AbortSignal,
  method: "GET" | "POST" = "GET",
) {
  const local = app === "proton-mail";
  if (local !== isLoopbackHost(host)) throw new Error("Unexpected mail endpoint.");
  const bareHost = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const checkWebPolicy = () => {
    if (local) return;
    checkProviderPolicy(new URL(`https://${bareHost}:${port}/`), method);
    // Also evaluate the default-port host origin so site-level deny rules without a port block mail (`F193`).
    checkProviderPolicy(new URL(`https://${bareHost}/`), method);
  };
  checkWebPolicy();
  await authorizeProviderSend();
  const address = local
    ? (bareHost === "::1" ? "::1" : "127.0.0.1")
    : (await assertSafePublicUrlWithPin("https://" + bareHost)).pinned.address;
  await authorizeProviderSend();
  if (activeMailWorkers >= maxMailWorkers) throw new Error("The mail gateway is busy. Try again shortly.");
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000);
  const socket = await connectPinned(address, port, signal);
  try {
    await authorizeProviderSend();
    const fd = (socket as net.Socket & { _handle?: { fd: number } })._handle?.fd;
    if (fd === undefined || fd < 0) throw new Error("Mail connection unavailable.");
    const worker = wrapEgressWorkerCommand(workerPath, { dataDir });
    const child = spawnWrapped(worker, { cwd: "/", stdio: ["pipe", "pipe", "ignore", fd, "pipe"] });
    activeMailWorkers++;
    const adapter = child.stdio[4] as net.Socket;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeMailWorkers--;
      signal.removeEventListener("abort", close);
      adapter.destroy();
      socket.destroy();
    };
    const close = () => {
      release();
      child.kill("SIGKILL");
    };
    child.once("error", close);
    child.once("close", release);
    adapter.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    // TLS/authentication and IMAP pagination happen inside the mail libraries. Recheck
    // the captured enrollment and connector policy for each pending network write.
    child.stdin!.on("error", close);
    void (async () => {
      try {
        for await (const request of child.stdout!) {
          if (request.length !== 1 || request[0] !== 1) throw new Error("Invalid mail worker request.");
          await authorizeProviderSend();
          checkWebPolicy();
          signal.throwIfAborted();
          if (released) return;
          child.stdin!.write(Buffer.from([1]));
        }
      } catch { close(); }
    })();
    return adapter;
  } catch (error) { socket.destroy(); throw error; }
}

export async function mailReader(dataDir: string, app: DirectMailAppId, account: DirectAccountSecret, callerSignal?: AbortSignal) {
  const options = buildImapOptions(app, account);
  const { host, port } = options;
  if (!host || !port) throw new Error("Mail profile has no endpoint.");
  const socket = await mailConnection(dataDir, app, host, port, callerSignal);
  const handshake = (stream: net.Socket, ready: () => void) => tls.connect({
    ...options.tls, socket: stream, host,
    ...(net.isIP(host) ? {} : { servername: host }),
  }, ready);
  return new ImapFlow({ ...options, transport: {
    connect: (endpoint, ready) => {
      if (endpoint.secure) return handshake(socket, ready);
      queueMicrotask(ready);
      return socket;
    },
    upgrade: (_stream, _endpoint, ready) => handshake(socket, ready),
  } });
}
