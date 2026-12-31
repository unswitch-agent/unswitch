// Pairing on Windows: the broker runs in WSL, and Tailscale on Windows. A simulated launcher on every system, then the
// real one with a stand-in for Tailscale on Windows.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import tls from "node:tls";
import { TailscaleHttpsManager } from "../server/broker/tailscale.ts";
import { WinHostBridge } from "../server/broker/win-host-bridge.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";
import { compileBridgeHarness, compileTailscaleFixture, connectLauncher, windowsCompiler, type LauncherCall } from "./helpers/windows-launcher.ts";

const hostname = "my-pc.tail1234.ts.net";
const ca = createTestTlsCa();
const leaf = issueTestDnsCert(ca, [hostname], { notAfterMs: Date.now() + 60 * 86_400_000 });
const pem = `${leaf.chainPem}\n${leaf.keyPem}`;
const certSha256 = createHash("sha256").update(new X509Certificate(leaf.chainPem).raw).digest("hex");
const status = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${hostname}.`, TailscaleIPs: ["100.70.2.1"] }, CertDomains: [hostname] });

async function listen(server: net.Server, port = 0, host = "127.0.0.1"): Promise<number> {
  server.listen(port, host);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** What answers on a port of this computer, as the launcher checks it. */
function certificateOn(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, servername: hostname, ca: ca.caCertPem }, () => {
      resolve(createHash("sha256").update(socket.getPeerCertificate().raw).digest("hex"));
      socket.destroy();
    });
    socket.once("error", reject);
  });
}

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-tailscale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function runtime(t: TestContext): Promise<number> {
  const server = http.createServer((req, res) => res.end(`${req.headers.host}${req.url}`));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return listen(server);
}

const b64 = (text: string) => Buffer.from(text).toString("base64");
const ran = (stdout: string, code = 0, stderr = "") => ({ code, stdoutB64: b64(stdout), stderrB64: b64(stderr), timedOut: false });

test("pairs through Tailscale on Windows, on a port that is free on both sides, and gets it back when it is lost", { timeout: 20_000 }, async (t) => {
  const calls: LauncherCall[] = [];
  const refused: number[] = [];
  let forward: (port: number) => object = (port) => {
    if (refused.length) return { state: "ready", detail: "" };
    refused.push(port);
    return { state: "port_taken", detail: "" };
  };
  const windows = connectLauncher(calls, async (op, args) => {
    if (op === "tailscale_locate") return { installed: true };
    if (op === "tailscale_exec") return ran((args.args as string[])[0] === "cert" ? pem : status);
    assert.equal(op, "tailscale_forward");
    // The broker already listens, with the certificate it names. Tailscale's own address belongs to Windows.
    assert.equal(await certificateOn(args.port as number), args.certSha256);
    assert.equal(args.hostname, hostname);
    return forward(args.port as number);
  });
  t.after(() => windows.close());
  t.mock.timers.enable({ apis: ["setInterval"] });
  const configs: (number | null)[] = [];
  const manager = new TailscaleHttpsManager({
    dataDir: folder(t), runtimePort: await runtime(t), proxySecret: "fixture", windows, bootRetryDelaysMs: [50], retryPreferredPortMs: 0,
    onConfigChange: (config) => configs.push(config?.httpsPort ?? null),
  });
  t.after(() => manager.close());

  const paired = await manager.prepare();
  assert.ok(paired.ready, JSON.stringify(paired));
  assert.deepEqual(calls.slice(0, 3).map(({ op, args }) => [op, args.args]), [
    ["tailscale_locate", undefined],
    ["tailscale_exec", ["status", "--json"]],
    ["tailscale_exec", ["cert", "--cert-file=-", "--key-file=-", "--min-validity=168h", hostname]],
  ]);
  assert.notEqual(paired.httpsPort, refused[0]);
  await assert.rejects(certificateOn(refused[0]!), /ECONNREFUSED/);
  assert.equal(paired.origin, `https://${hostname}:${paired.httpsPort}`);

  const forwards = () => calls.filter(({ op }) => op === "tailscale_forward").map(({ args }) => args.port);
  const until = async (done: () => boolean) => { while (!done()) await new Promise((resolve) => setTimeout(resolve, 10)); };
  // Every renewal asks again, in case the launcher lost it.
  let before = forwards().length;
  t.mock.timers.tick(15 * 60_000);
  await until(() => forwards().length > before);
  assert.equal(forwards().at(-1), paired.httpsPort);
  assert.deepEqual(configs, [paired.httpsPort]);

  // Tailscale restarts at that moment. The listener then returns on the port that paired phones know.
  before = forwards().length;
  forward = () => forwards().length < before + 3 ? { state: "failed", detail: "Tailscale is stopped." } : { state: "ready", detail: "" };
  t.mock.timers.tick(15 * 60_000);
  await until(() => configs.length === 3);
  assert.deepEqual(configs, [paired.httpsPort, null, paired.httpsPort]);
});

test("says what is wrong with Tailscale on Windows", { timeout: 20_000 }, async (t) => {
  const runtimePort = await runtime(t);
  const attempt = async (answers: Record<string, () => object>) => {
    const windows = connectLauncher([], async (op, args) => answers[op === "tailscale_exec" ? (args.args as string[])[0]! : op]!());
    const manager = new TailscaleHttpsManager({ dataDir: folder(t), runtimePort, proxySecret: "fixture", windows, openMacApp: async () => false });
    try { return { status: await manager.status(), prepared: await manager.prepare() }; }
    finally { await manager.close(); windows.close(); }
  };
  const fail = () => { throw new Error("no answer"); };
  const installed = { tailscale_locate: () => ({ installed: true }), status: () => ran(status), cert: () => ran(pem) };
  const codes = async (answers: Record<string, () => object>) => {
    const { status: now, prepared } = await attempt({ ...installed, ...answers });
    return [now.code, prepared.ready ? undefined : prepared.code];
  };
  assert.deepEqual(await codes({ tailscale_locate: () => ({ installed: false }) }), ["not_installed", "not_installed"]);
  // A launcher that doesn't answer is no reason to install it again.
  assert.deepEqual(await codes({ tailscale_locate: fail, status: fail }), ["not_connected", "not_connected"]);
  assert.deepEqual(await codes({ status: () => ran("", 1, "failed to connect to local tailscaled") }), ["not_connected", "not_connected"]);

  // `sudo` and `--operator` are for Linux.
  const { prepared: denied } = await attempt({ ...installed, cert: () => ran("", 1, "Access denied: cert access denied") });
  assert.ok(!denied.ready);
  assert.deepEqual([denied.code, denied.command], ["cert_failed", undefined]);
  for (const [state, detail, message] of [["unreachable", "", /can't reach Unswitch in WSL/], ["failed", "serve is disabled", /serve is disabled/]] as const) {
    const { prepared } = await attempt({ ...installed, tailscale_forward: () => ({ state, detail }) });
    assert.ok(!prepared.ready);
    assert.equal(prepared.code, "proxy_failed");
    assert.match(prepared.error, message);
  }
});

test("the Windows launcher runs Tailscale for pairing only, and passes phones on to the broker", { timeout: 180_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const bin = folder(t);
  const tailscale = path.join(bin, "Tailscale");
  fs.mkdirSync(tailscale);
  const harness = await compileBridgeHarness(bin);
  await compileTailscaleFixture(tailscale);
  const icacls = (...args: string[]) => execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), args);
  await checkLauncher(t, tailscale, spawn(harness, ["ef".repeat(32), path.join(bin, "Unswitch")], {
    stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HARNESS_TAILSCALE: tailscale },
  }), "127.0.0.2", async (bridge) => {
    // Programs in Program Files can be read by every account, and changed by none of them.
    icacls(tailscale, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)");
    assert.equal(await bridge.hasTailscale(), true);
    icacls(tailscale, "/grant", "*S-1-5-32-545:(OI)(CI)(M)");
    assert.equal(await bridge.hasTailscale(), false);
    await assert.rejects(bridge.runTailscale(["status", "--json"], 5_000), /not installed/);
    icacls(tailscale, "/remove", "*S-1-5-32-545");
  });
});

async function checkLauncher(
  t: TestContext, tailscale: string, launcher: ReturnType<typeof spawn>, address: string, checkFiles: (bridge: WinHostBridge) => Promise<void>,
): Promise<void> {
  assert.ok(launcher.stdout && launcher.stdin);
  const bridge = new WinHostBridge({ secret: "ef".repeat(32), input: launcher.stdout, output: launcher.stdin });
  const stop = async () => {
    bridge.close();
    const closed = launcher.exitCode === null && launcher.signalCode === null ? once(launcher, "close") : undefined;
    launcher.stdin?.end();
    const timer = setTimeout(() => launcher.kill(), 8_000);
    await closed;
    clearTimeout(timer);
  };
  t.after(stop);
  const file = (name: string) => path.join(tailscale, name);
  const calls = () => fs.readFileSync(file("calls.txt"), "utf8").trim().split("\n");
  fs.writeFileSync(file("status.json"), status);
  fs.writeFileSync(file("cert.pem"), pem);
  await checkFiles(bridge);
  assert.equal(await bridge.hasTailscale(), true);
  assert.deepEqual(await bridge.runTailscale(["status", "--json"], 20_000), { code: 0, stdout: status, stderr: "" });

  const cert = ["cert", "--cert-file=-", "--key-file=-", "--min-validity=168h"];
  for (const args of [
    [], ["down"], ["status"], ["status", "--json", "--active"], ["up"], ["up", "--timeout=5s", "--reset"], ["up", "--timeout=50s"],
    ["serve", "--tcp=443", "tcp://127.0.0.1:22"], [...cert, "my-pc.example.test"], [...cert, hostname, "--help"], [...cert, `${hostname}\n`],
    ["cert", `--cert-file=${file("written.pem")}`, "--key-file=-", "--min-validity=168h", hostname],
  ]) await assert.rejects(bridge.runTailscale(args, 5_000), /Unsupported Tailscale command/, args.join(" "));
  await assert.rejects(bridge.forwardTailscale(80, hostname, certSha256), /Invalid Tailscale/);
  await assert.rejects(bridge.forwardTailscale(8788, "example.test", certSha256), /Invalid Tailscale/);

  // Another program must never be what other devices reach, even with a valid certificate or none.
  const stranger = issueTestDnsCert(ca, [hostname]);
  let unused = 0;
  for (const other of [https.createServer({ cert: stranger.chainPem, key: stranger.keyPem }), http.createServer()]) {
    const port = await listen(other);
    assert.equal(await bridge.forwardTailscale(port, hostname, certSha256), false);
    other.closeAllConnections();
    other.close();
    unused = port;
  }
  await assert.rejects(bridge.forwardTailscale(unused, hostname, certSha256), /can't reach Unswitch in WSL/);
  assert.ok(!calls().some((call) => call.startsWith("serve")));

  // The first port is still taken in Tailscale.
  fs.writeFileSync(file("held.txt"), "");
  const manager = new TailscaleHttpsManager({ dataDir: folder(t), runtimePort: await runtime(t), proxySecret: "fixture", windows: bridge, retryPreferredPortMs: 0 });
  t.after(() => manager.close());
  const paired = await manager.prepare();
  assert.ok(paired.ready, JSON.stringify(paired));
  const port = paired.httpsPort;
  const served = calls().filter((call) => call.startsWith("serve"));
  assert.equal(served.length, 2);
  assert.notEqual(served[0], served[1]);
  assert.equal(served[1], `serve --tcp=${port} tcp://127.0.0.1:${port}`);

  const visit = () => new Promise<string>((resolve, reject) => {
    https.get({ host: address, port, path: "/api/hello", ca: ca.caCertPem, servername: hostname, agent: false, headers: { host: `${hostname}:${port}` } }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk; });
      res.on("end", () => resolve(text));
    }).on("error", reject);
  });
  assert.equal(await visit(), `${hostname}:${port}/api/hello`);
  // Asking again keeps the running one.
  assert.equal(await bridge.forwardTailscale(port, hostname, certSha256), true);
  assert.equal(calls().filter((call) => call.startsWith("serve")).length, 2);

  // Tailscale restarts itself, for example after an update.
  fs.writeFileSync(file("restart.txt"), "");
  for (const end = Date.now() + 30_000; calls().filter((call) => call.startsWith("serve")).length < 3;) {
    assert.ok(Date.now() < end, "It was not started again");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  for (const end = Date.now() + 10_000; ;) {
    const answer = await visit().catch((err: unknown) => { if (Date.now() > end) throw err; });
    if (answer) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  await stop();
  await assert.rejects(visit(), /ECONNREFUSED/);
}
