import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { envName } from "../shared/brand.ts";
import { ensureUberBrowser } from "../server/broker/uber-browser-install.ts";
import { uberRuntime } from "../server/broker/uber-login.ts";
import { _setProviderPolicyForTest } from "../server/egress/dispatch.ts";
import { resolveMacChrome } from "../server/security/sealed-binary.ts";
import { DATA_DIR } from "../server/store/db.ts";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const workspace = () => fs.mkdtempSync(path.join(DATA_DIR, "uber-install-"));
const supported = { skip: process.platform === "win32" };
const expected = "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.59/";
const mac = "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const platforms = { "darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "linux-x64": "linux64", "linux-arm64": "linux-arm64" };

test("Uber prefers signed Mac Chrome and limits writable paths to root, self and the admin group", supported, async t => {
  const app = "/Applications/Google Chrome.app";
  const binary = app + "/Contents/MacOS/Google Chrome";
  const dir = workspace();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let invalid = {};
  let executable = true;
  let signed = true;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.mock.method(fs, "lstatSync", (file: string) => ({
    isFile: () => file === binary, isDirectory: () => file !== binary,
    mode: 0o775, uid: file.startsWith(app) ? process.getuid?.() : 0, gid: 80, nlink: 1,
    ...(file === app + "/Contents" ? invalid : {}),
  }));
  t.mock.method(fs, "accessSync", (file: string, mode: number) => {
    assert.equal(file, binary);
    assert.equal(mode, fs.constants.X_OK);
    if (!executable) throw new Error("Not executable");
  });
  const signature = t.mock.method(childProcess, "execFileSync", (command: string, args: string[]) => {
    assert.equal(command, "/usr/bin/codesign");
    assert.deepEqual(args, ["--verify", "--deep", "--strict=symlinks", "-R",
      '=identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"', app]);
    if (!signed) throw new Error("Invalid signature");
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await ensureUberBrowser(dir, t.signal, () => {}), binary);
    for (invalid of [{ uid: -1 }, { gid: 20 }, { mode: 0o777 }, { isDirectory: () => false }]) {
      assert.equal(resolveMacChrome(), null);
    }
    invalid = {};
    executable = false;
    assert.equal(resolveMacChrome(), null);
    assert.equal(signature.mock.callCount(), 1);
    executable = true;
    signed = false;
    assert.equal(resolveMacChrome(), null);
    assert.equal(signature.mock.callCount(), 2);
  } finally {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("a Windows host running the Linux runtime stops before any browser download", async t => {
  const name = envName("HOST_PLATFORM");
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  process.env[name] = "win32";
  const dir = workspace();
  await assert.rejects(uberRuntime.prepare(dir, t.signal, () => assert.fail("Unexpected download")), { code: "unsupported" });
  assert.deepEqual(fs.readdirSync(dir), []);
});

// No real browser, external network calls or interpreter scripts in fixtures.
async function fixture(host: keyof typeof platforms = "linux-x64", extra?: { name: string; mode: number }) {
  const platform = platforms[host];
  const folder = "chrome-" + platform + "/";
  const binary = host.startsWith("darwin") ? mac : "chrome";
  const zip = new JSZip();
  zip.file(folder + binary, "binary", { unixPermissions: 0o100755 });
  zip.file(folder + "Resources/license", "notice", { unixPermissions: 0o100644 });
  if (extra) zip.file(folder + extra.name, "outside", { unixPermissions: extra.mode });
  const bytes = await zip.generateAsync({ platform: "UNIX", type: "nodebuffer", compression: "DEFLATE" });
  const tree = sha([binary + "\0exec\0" + sha("binary") + "\n", "Resources/license\0file\0" + sha("notice") + "\n"].sort().join(""));
  const pin = { tree, bytes: bytes.length, sha256: sha(bytes) };
  const calls: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.redirect, "manual");
    assert.equal(request.method, "GET");
    calls.push(request.url);
    return new Response(new Uint8Array(bytes));
  };
  return { host, platform, send, pin, calls, binary };
}

test("Uber browser download goes through web policy before DNS", supported, async t => {
  const urls: string[] = [];
  const previous = _setProviderPolicyForTest(url => {
    urls.push(url.href);
    throw new Error("Test denied download");
  });
  t.after(() => { _setProviderPolicyForTest(previous); });
  await assert.rejects(ensureUberBrowser(workspace(), t.signal, () => {}, { host: "darwin-arm64" }), /Test denied download/);
  assert.deepEqual(urls, [expected + "mac-arm64/chrome-mac-arm64.zip"]);
});

test("a missing host browser automatically installs a verified private copy and reuses only an intact tree", supported, async t => {
  for (const host of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const) {
    const provider = await fixture(host);
    const dir = workspace();
    const progress: number[] = [];
    const install = () => ensureUberBrowser(dir, t.signal, percent => progress.push(percent), provider);
    const binary = await install();
    const root = path.join(fs.realpathSync(dir), "broker-private", "uber-browser", provider.platform + "-159.0.8154.59");
    assert.equal(binary, path.join(root, provider.binary));
    assert.equal(fs.statSync(binary).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(root, "Resources/license")).mode & 0o777, 0o600);
    assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
    assert.equal(progress.at(0), 0);
    assert.equal(progress.at(-1), 100);
    assert.equal(await install(), binary);
    assert.deepEqual(provider.calls, [expected + provider.platform + "/chrome-" + provider.platform + ".zip"]);
    for (const tamper of [
      () => fs.writeFileSync(binary, "other"),
      () => fs.chmodSync(binary, 0o777),
      () => fs.linkSync(binary, path.join(dir, "alias")),
      () => fs.writeFileSync(path.join(root, "unexpected"), "extra", { mode: 0o600 }),
      () => { fs.unlinkSync(binary); fs.symlinkSync(path.join(root, "Resources/license"), binary); },
    ]) {
      const count = provider.calls.length;
      tamper();
      assert.equal(await install(), binary);
      assert.equal(provider.calls.length, count + 1);
      assert.equal(fs.lstatSync(binary).isFile(), true);
      assert.equal(fs.readFileSync(binary, "utf8"), "binary");
    }
  }
});

test("redirects, bad pins, unsafe ZIP members and cancellation never publish a browser", supported, async t => {
  const f = await fixture();
  const pin = f.pin;
  for (const bad of [
    { ...f, send: async () => Response.redirect("https://example.test/other", 302) },
    { ...f, pin: { ...pin, bytes: pin.bytes + 1 } },
    { ...f, pin: { ...pin, bytes: pin.bytes - 1 } },
    { ...f, pin: { ...pin, tree: sha("other") } },
    { ...f, pin: { ...pin, sha256: sha("other") } },
    await fixture("linux-x64", { name: "sub/../../outside", mode: 0o100644 }),
    await fixture("darwin-arm64", { name: "bad-link", mode: 0o120777 }),
    await fixture("linux-arm64", { name: "device", mode: 0o060000 }),
  ]) {
    const dir = workspace();
    await assert.rejects(ensureUberBrowser(dir, t.signal, () => {}, bad), { code: "unavailable" });
    assert.deepEqual(fs.readdirSync(path.join(dir, "broker-private", "uber-browser")), []);
  }

  const dir = workspace();
  const controller = new AbortController();
  await assert.rejects(ensureUberBrowser(dir, controller.signal, n => {
    if (n >= 80) controller.abort();
  }, f), { name: "AbortError" });
  assert.deepEqual(fs.readdirSync(path.join(dir, "broker-private", "uber-browser")), []);

  const other = workspace();
  const target = workspace();
  fs.symlinkSync(target, path.join(other, "broker-private"));
  await assert.rejects(ensureUberBrowser(other, t.signal, () => {}, f));
  assert.deepEqual(fs.readdirSync(target), []);
});
