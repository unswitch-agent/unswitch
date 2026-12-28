import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { spawnWrapped, wrapEgressWorkerCommand } from "../security/process-sandbox.ts";
import { mailEffect } from "../broker/direct-effect.ts";
import { authorizeProviderSend } from "../broker/provider-authority.ts";
import { checkProviderPolicy, connectAny } from "./dispatch.ts";
import { isLoopbackHost } from "../../shared/http-target.ts";
import { assertSafePublicUrlWithPin } from "../security/ssrf.ts";
import { buildImapOptions, buildSmtpTransportOptions, type DirectMailAppId, type MailTransportAccount } from "../broker/direct-mail-transport.ts";
import { resolveMailEndpoints, type MailEndpointInputs } from "../connectors/direct/mail-rules.ts";

const workerPath = fileURLToPath(new URL("./mail-relay.mjs", import.meta.url));
const maxMailWorkers = 16;
let activeMailWorkers = 0;

/** `onStop`: called when this app itself ends the connection, because it may no longer send. What was still waiting never left. */
type MailChannel = { protocol: "imap"; operation: string } | { protocol: "smtp"; onStop?: () => void };

function mailPolicyMethod(channel: MailChannel) {
  // SMTP verification checks submission access but sends no message.
  if (channel.protocol === "smtp") return "POST";
  const effect = mailEffect(channel.operation);
  if (effect === "send") throw new Error("Mail submission requires SMTP.");
  return effect === "read" ? "GET" : "POST";
}

/** Called only with a host and port returned by the account's verified mail profile. */
export async function mailConnection(
  dataDir: string,
  app: DirectMailAppId,
  host: string,
  port: number,
  callerSignal: AbortSignal | undefined,
  channel: MailChannel,
  profile?: MailEndpointInputs,
) {
  callerSignal?.throwIfAborted();
  const local = app === "proton-mail";
  if (local !== isLoopbackHost(host)) throw new Error("Unexpected mail endpoint.");
  if (!local) {
    const ep = resolveMailEndpoints(app, profile ?? {});
    const matches = channel.protocol === "imap" ? host === ep.imapHost && port === ep.imapPort : host === ep.smtpHost && port === ep.smtpPort;
    if (!matches) throw new Error("Unexpected mail endpoint.");
  }
  // The broker opens a separate session per operation. An IMAP write stays on the IMAP endpoint.
  const method = mailPolicyMethod(channel);
  const bareHost = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  const checkWebPolicy = () => {
    if (local) return;
    checkProviderPolicy(new URL(`https://${bareHost}:${port}/`), method);
    // Also evaluate the default-port host origin so site-level deny rules without a port block mail (`F193`).
    checkProviderPolicy(new URL(`https://${bareHost}/`), method);
  };
  const checkAllowed = async () => {
    try {
      await authorizeProviderSend();
      checkWebPolicy();
    } catch (error) {
      if (channel.protocol === "smtp") channel.onStop?.();
      throw error;
    }
  };
  await checkAllowed();
  const addresses = local
    ? [bareHost === "::1" ? "::1" : "127.0.0.1"]
    : (await assertSafePublicUrlWithPin("https://" + bareHost)).addresses.map(a => a.address);
  await checkAllowed();
  if (activeMailWorkers >= maxMailWorkers) throw new Error("The mail gateway is busy. Try again shortly.");
  const signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000);
  const socket = await connectAny(addresses, port, signal);
  try {
    await checkAllowed();
    signal.throwIfAborted();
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
    adapter.once("error", close);
    adapter.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    // TLS/authentication and IMAP pagination happen inside the mail libraries. Recheck
    // the captured enrollment and connector policy for each pending network write.
    child.stdin!.on("error", close);
    void (async () => {
      try {
        for await (const request of child.stdout!) {
          if (request.length !== 1 || request[0] !== 1) throw new Error("Invalid mail worker request.");
          await checkAllowed();
          signal.throwIfAborted();
          if (released) return;
          child.stdin!.write(Buffer.from([1]));
        }
      } catch { close(); }
    })();
    return adapter;
  } catch (error) { socket.destroy(); throw error; }
}

/** Verify SMTP authentication on the pinned relay without transmitting a message. */
export async function verifyMailSubmission(dataDir: string, app: DirectMailAppId, account: MailTransportAccount, signal?: AbortSignal) {
  const options = buildSmtpTransportOptions(app, account);
  const connection = await mailConnection(dataDir, app, options.host, options.port, signal, { protocol: "smtp" }, account);
  try {
    const transport = nodemailer.createTransport({ ...options, connection });
    try {
      await authorizeProviderSend();
      if (!await transport.verify()) throw new Error("Could not verify mail submission.");
    } finally { transport.close(); }
  } finally { connection.destroy(); }
}

export async function mailReader(dataDir: string, app: DirectMailAppId, account: MailTransportAccount, operation: string, callerSignal?: AbortSignal) {
  const options = buildImapOptions(app, account);
  const { host, port } = options;
  if (!host || !port) throw new Error("Mail profile has no endpoint.");
  const socket = await mailConnection(dataDir, app, host, port, callerSignal, { protocol: "imap", operation }, account);
  const handshake = (stream: net.Socket, ready: () => void) => tls.connect({
    ...options.tls, socket: stream, host,
    ...(net.isIP(host) ? {} : { servername: host }),
  }, ready);
  const client = new ImapFlow({ ...options, transport: {
    connect: (endpoint, ready) => {
      if (endpoint.secure) return handshake(socket, ready);
      queueMicrotask(ready);
      return socket;
    },
    upgrade: (_stream, _endpoint, ready) => handshake(socket, ready),
  } });
  // Post-login protocol failures arrive as error events. Closing rejects pending
  // operations without letting server-controlled diagnostics reach the broker log.
  client.on("error", () => client.close());
  return client;
}
