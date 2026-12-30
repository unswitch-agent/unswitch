import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { getBrowserImageStatus } from "../server/guest/browser-launch.ts";
import { guestBundlePath, resolveQemuBinary } from "../server/guest/launch.ts";
import { spawnWrapped, wrapGuestCommand } from "../server/security/process-sandbox.ts";

interface Exec extends PromiseLike<{ exitCode: number; stdout: string; stderr: string }> {}
interface BrowserVm {
  start(): Promise<void>;
  close(): Promise<void>;
  exec(command: string[], options?: { stdin?: boolean | string; stdout?: PassThrough | "ignore"; signal?: AbortSignal }): Exec;
}

const PROXY = 1002, BROWSER = 1003;
const LAUNCHER = ["/usr/bin/python3", "-IS", "/opt/unswitch/browser-launcher.py"];
/** The controller's own command. Its sandbox lets it read no file of ours beside itself, so it can't import a shared one. */
const PREPARE_GUEST = JSON.parse(/^const PREPARE_GUEST = (".*");$/m
  .exec(fs.readFileSync(new URL("../server/guest/browser-controller.mjs", import.meta.url), "utf8"))![1]!) as string;

/** Starts the image as browser-controller.mjs does, but gives the test root inside it instead of a browser. */
async function startImage(imageDir: string, work: string): Promise<BrowserVm> {
  const bundle = fs.realpathSync(guestBundlePath()), image = fs.realpathSync(imageDir), qemu = resolveQemuBinary();
  assert.ok(qemu);
  Object.assign(process.env, { HOME: work, XDG_CACHE_HOME: work, TMPDIR: work, GONDOLIN_GUEST_DIR: path.join(image, "image"), GONDOLIN_VIRTIOFS: "0" });
  process.chdir(work); // The library refuses an image below the current folder.
  const { VM } = await import(pathToFileURL(path.join(bundle, "sdk.mjs")).href) as { VM: { create(options: object): Promise<BrowserVm> } };
  return VM.create({
    startTimeoutMs: 60_000,
    native: {
      image: path.join(image, "image"), remote: true,
      connect: () => {
        const monitor = spawnWrapped(wrapGuestCommand(bundle, qemu, work, true, work, { imageDir: image }), { cwd: work, stdio: ["pipe", "pipe", "pipe"] });
        assert.ok(monitor.stdin && monitor.stdout && monitor.stderr);
        const { stdin, stdout } = monitor;
        monitor.stderr.resume(); // A full pipe would block it.
        stdin.on("error", () => monitor.kill("SIGKILL"));
        return {
          write: (data: Buffer) => stdin.write(data), onStdout: (listener: (data: Buffer) => void) => stdout.on("data", listener),
          close: () => stdin.end(), kill: () => monitor.kill("SIGKILL"),
          exited: new Promise(resolve => monitor.once("close", code => resolve({ code }))),
        };
      },
    },
    sandbox: { vmm: "qemu", qemuPath: qemu }, cpus: 2, memory: "2G", rootfs: { mode: "readonly" },
    tmpfs: { "/tmp": { size: "128m" }, "/work": { size: "256m" }, "/proxy": { size: "8m" }, "/root": { size: "4m", mode: "0700" } },
    dns: { mode: "synthetic" }, allowWebSockets: false,
    httpHooks: { isRequestAllowed: () => false, isIpAllowed: () => false }, vfs: { mounts: {} },
  });
}

/** Every process of the two workers, as the guest's own kernel reports it. */
const PROCESSES = `
import json, os
found = []
for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
        status = dict(line.split(":", 1) for line in open(f"/proc/{pid}/status"))
        command = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\\0", b" ").decode(errors="replace")
    except OSError:
        continue
    if status["Uid"].split()[0] != "0":
        found.append({"command": command, **{key: status[key].split() for key in
            ("Uid", "Gid", "Groups", "CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb", "NoNewPrivs")}})
print(json.dumps(found))`;
/** Lists a folder as one of the workers. */
const LIST = `
import os, sys
uid = int(sys.argv[1])
os.setgroups([]); os.setresgid(uid, uid, uid); os.setresuid(uid, uid, uid)
try:
    print("read", *sorted(os.listdir(sys.argv[2])))
except PermissionError:
    print("refused")`;

test("the browser and its proxy run as different users without privileges, and only with a session certificate", { timeout: 120_000 }, async t => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-launcher-")));
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(work, { recursive: true, force: true });
  });
  const { ready, imageDir, reason } = getBrowserImageStatus(work);
  if (!ready || !imageDir) return t.skip("Browser guest image unavailable: " + reason);
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=Fixture session",
    "-keyout", path.join(work, "key.pem"), "-out", path.join(work, "ca.pem")], { stdio: "ignore" });

  const vm = await startImage(imageDir, work);
  const workers = new AbortController();
  t.after(async () => {
    workers.abort();
    await vm.close();
  });
  await vm.start();
  const python = async (script: string, ...args: string[]) => {
    const { exitCode, stdout, stderr } = await vm.exec(["/usr/bin/python3", "-IS", "-c", script, ...args]);
    assert.equal(exitCode, 0, stderr);
    return stdout.trim();
  };
  const processes = async () => JSON.parse(await python(PROCESSES)) as (Record<string, string[]> & { command: string })[];
  /** Starts a worker, and waits until its output holds this text. */
  const start = async (role: string, until?: string) => {
    const stdout = new PassThrough();
    let output = "";
    // Both workers stop when their input ends, so it stays open.
    const run = vm.exec([...LAUNCHER, role], { stdin: true, stdout, signal: workers.signal });
    const stopped = Promise.resolve(run).then(({ exitCode, stderr }) => assert.fail(`The ${role} stopped with ${exitCode}: ${stderr} ${output.slice(-600)}`));
    stopped.catch(() => {});
    const shown = new Promise<void>(resolve => stdout.on("data", chunk => { if ((output += chunk).includes(until ?? "")) resolve(); }));
    if (until) await Promise.race([shown, stopped]);
  };

  await start("proxy");
  // This waits for the proxy, and then finds no certificate.
  const refused = await vm.exec([...LAUNCHER, "browser"]);
  assert.equal(refused.exitCode, 79, refused.stderr);
  assert.match(refused.stderr, /Missing ephemeral browser CA certificate/);
  assert.deepEqual((await processes()).map(item => item.Uid![0]), [String(PROXY)], "only the proxy runs");

  // The controller runs this as root before it starts the browser.
  const prepared = await vm.exec(["/bin/sh", "-c", PREPARE_GUEST], { stdin: fs.readFileSync(path.join(work, "ca.pem"), "utf8") });
  assert.equal(prepared.exitCode, 0, prepared.stderr);
  // Chromium fails pages that are connecting when an address of eth0 changes, as its IPv6 address would after two seconds.
  assert.equal(await python("print(*(line.split()[-1] for line in open('/proc/net/if_inet6')))"), "lo");
  await start("browser", '"op":"ready"');

  const running = await processes();
  for (const [uid, script] of [[PROXY, "browser-proxy-bridge.mjs"], [BROWSER, "browser-worker.mjs"]] as const) {
    const [worker, ...others] = running.filter(item => item.command.includes("/opt/unswitch/" + script));
    assert.ok(worker && !others.length, script);
    assert.deepEqual(worker.Uid, Array(4).fill(String(uid)), script);
    assert.deepEqual(worker.Gid, Array(4).fill(String(uid)), script);
    assert.deepEqual(worker.Groups, [], script);
    for (const key of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) assert.match(worker[key]![0]!, /^0+$/, script + " " + key);
  }
  const chromium = running.filter(item => item.command.includes("chrom"));
  assert.ok(chromium.length > 2);
  for (const item of chromium) assert.equal(item.Uid![0], String(BROWSER), item.command);
  // Without this a program with the setuid bit could give either of them privileges again.
  for (const item of running) assert.deepEqual(item.NoNewPrivs, ["1"], item.command);

  assert.equal(await python(LIST, String(PROXY), "/proxy"), "read ready");
  assert.equal(await python(LIST, String(BROWSER), "/proxy"), "refused");
  assert.match(await python(LIST, String(BROWSER), "/work/profile"), /^read \w/);
  for (const folder of ["/work/profile", "/work/home", "/work/tmp"]) assert.equal(await python(LIST, String(PROXY), folder), "refused", folder);
});
