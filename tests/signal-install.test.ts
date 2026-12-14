import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { ensureSignalCli, signalInstalled, signalSupported } from "../server/broker/signal-install.ts";
import { _setProviderPolicyForTest } from "../server/egress/dispatch.ts";
import { DATA_DIR } from "../server/store/db.ts";
import { deferred } from "./helpers/deferred.ts";

const supported = { skip: !signalSupported() };
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const pin = (bytes: Buffer) => ({ bytes: bytes.length, sha256: sha(bytes) });
const cliFile = "signal-cli-0.14.11/lib/signal-cli-0.14.11.jar";
const javaFile = "jdk-25.0.5.1+2-jre/" + (process.platform === "darwin" ? "Contents/Home/" : "") + "bin/java";
const releaseHost = "https://release-assets.githubusercontent.com/github-production-release-asset/1/fixture";
const workspace = () => fs.mkdtempSync(path.join(DATA_DIR, "signal-install-"));

// Minimal ustar archives. No fixture is ever executed.
function archive(name: string, text: string, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write("0000600\0", 100);
  header.write(text.length.toString(8).padStart(11, "0") + "\0", 124);
  header.fill(0x20, 148, 156);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  header.write(header.reduce((total, byte) => total + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  return gzipSync(Buffer.concat([header, Buffer.from(text), Buffer.alloc(1536 - text.length)]));
}

function fixture(cli = archive(cliFile, "jar")) {
  const jre = archive(javaFile, "runtime");
  const calls: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    assert.equal(req.method, "GET");
    assert.equal(req.redirect, "manual");
    calls.push(req.url);
    if (req.url === releaseHost) return new Response(cli);
    if (req.url.startsWith("https://github.com/AsamK/")) return Response.redirect(releaseHost, 302);
    if (req.url.startsWith("https://github.com/adoptium/")) return new Response(jre);
    throw new Error("Unexpected download");
  };
  const tree = sha(javaFile + "\0" + sha("runtime") + "\n" + cliFile + "\0" + sha("jar") + "\n");
  return { calls, cli: pin(cli), jre: pin(jre), send, tree };
}

test("Signal installer uses confined, policy-checked downloads even for public release assets", supported, async t => {
  const work = workspace();
  const urls: string[] = [];
  const previous = _setProviderPolicyForTest(url => {
    urls.push(url.href);
    throw new Error("Denied before DNS");
  });
  t.after(() => { _setProviderPolicyForTest(previous); });
  await assert.rejects(ensureSignalCli(work, t.signal, () => {}), /Denied before DNS/);
  assert.deepEqual(urls, ["https://github.com/AsamK/signal-cli/releases/download/v0.14.11/signal-cli-0.14.11.tar.gz"]);
  assert.equal(signalInstalled(work), false);
});

test("Signal publishes only a verified private runtime and checks its content on every launch", supported, async t => {
  const work = workspace();
  const provider = fixture();
  const progress: number[] = [];
  const install = () => ensureSignalCli(work, t.signal, n => { progress.push(n); }, provider);
  const { binary, args, root } = await install();
  assert.equal(signalInstalled(work), true);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.at(0), 0);
  assert.equal(progress.at(-1), 100);
  assert.equal(provider.calls.length, 3);
  assert.match(provider.calls[2], /temurin25-binaries\/releases\/download\/jdk-25\.0\.5\.1%2B2\/OpenJDK25U-jre_(aarch64_mac|x64_mac|x64_linux)_hotspot_25\.0\.5\.1_2.tar.gz$/);
  assert.equal(path.dirname(root), path.join(fs.realpathSync(work), "broker-private", "signal"));
  assert.equal(fs.statSync(binary).mode & 0o777, 0o700);
  assert.equal(binary, path.join(root, javaFile));
  assert.deepEqual(args, ["--enable-native-access=ALL-UNNAMED", "-cp", path.join(root, "signal-cli-0.14.11/lib/*"), "org.asamk.signal.Main"]);
  assert.deepEqual(await install(), { binary, args, root });
  assert.equal(provider.calls.length, 3);
  const jar = path.join(root, cliFile);
  for (const tamper of [
    () => fs.writeFileSync(jar, "bad"),
    () => fs.writeFileSync(path.join(path.dirname(jar), "untrusted.jar"), "untrusted", { mode: 0o600 }),
    () => fs.chmodSync(binary, 0o777),
    () => { fs.unlinkSync(jar); fs.symlinkSync(binary, jar); },
    () => fs.linkSync(jar, path.join(work, "alias")),
  ]) {
    tamper();
    const count: number = provider.calls.length;
    await install();
    assert.equal(provider.calls.length, count + 3);
    assert.equal(fs.readFileSync(jar, "utf8"), "jar");
    assert.equal(fs.lstatSync(jar).isFile(), true);
    assert.equal(fs.statSync(jar).nlink, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(jar)), [path.basename(jar)]);
    assert.equal(fs.statSync(binary).mode & 0o777, 0o700);
  }
});

test("Signal fails closed on unsafe redirects, size or digest mismatches, and untrusted archive paths", supported, async t => {
  for (const redirect of ["http://example.test/x", "https://example.test/x", "https://github.com/untrusted",
    releaseHost.replace("https://", "https://user@"), releaseHost.replace(".com/", ".com:444/"),
    "https://release-assets.githubusercontent.com/untrusted"]) {
    const provider = fixture();
    let requests = 0;
    provider.send = async () => {
      requests++;
      return new Response(null, { status: 302, headers: { location: redirect } });
    };
    await refused(t, provider);
    assert.equal(requests, 1);
  }
  for (const provider of [
    fixture(archive("signal-cli-0.14.11/../../../escaped", "jar")),
    fixture(archive("/signal-cli-0.14.11/lib/evil.jar", "jar")),
    fixture(archive(cliFile, "jar", "2")),
    fixture(archive(cliFile, "jar", "1")),
    { ...fixture(), tree: "0".repeat(64) },
    { ...fixture(), cli: { ...fixture().cli, sha256: "0".repeat(64) } },
    { ...fixture(), cli: { ...fixture().cli, bytes: fixture().cli.bytes + 1 } },
    { ...fixture(), jre: { ...fixture().jre, bytes: fixture().jre.bytes - 1 } },
  ]) await refused(t, provider);
});

async function refused(t: TestContext, provider: ReturnType<typeof fixture>) {
  const work = workspace();
  await assert.rejects(ensureSignalCli(work, t.signal, () => {}, provider), /verification failed/);
  assert.equal(signalInstalled(work), false);
  assert.deepEqual(fs.readdirSync(path.join(work, "broker-private", "signal")), []);
}

test("Signal cancels cleanly, rejects simultaneous installs and cannot follow a planted broker path", supported, async t => {
  const work = workspace();
  const waiting = deferred();
  const resume = deferred();
  const provider = fixture();
  const controller = new AbortController();
  const installing = ensureSignalCli(work, controller.signal, () => {}, {
    ...provider,
    send: async () => {
      waiting.resolve();
      await resume.promise;
      return Response.redirect(releaseHost, 302);
    },
  });
  await waiting.promise;
  await assert.rejects(ensureSignalCli(work, t.signal, () => {}, provider), /in progress/);
  controller.abort();
  resume.resolve();
  await assert.rejects(installing, /abort/i);
  const parent = path.join(work, "broker-private", "signal");
  assert.deepEqual(fs.readdirSync(parent), []);
  const outside = workspace();
  fs.rmdirSync(parent);
  fs.symlinkSync(outside, parent);
  await assert.rejects(ensureSignalCli(work, t.signal, () => {}, provider));
  assert.deepEqual(fs.readdirSync(outside), []);
});
