import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { duplexPair } from "node:stream";
import { describe, it } from "node:test";
import { BrokerClient } from "../server/broker/client.ts";
import { BrokerServer } from "../server/broker/service.ts";
import { hostPromptCommand } from "../server/broker/host-permissions.ts";
import { alwaysDenied } from "../server/files/paths.ts";
import { takeStdinMasterKey } from "../server/security/secret-pipe.ts";
import { resolveMasterKey } from "../server/store/keyring/index.ts";
import { updateRpc } from "../server/broker/update-check.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { en } from "../src/locales/en.ts";
import { ptBR } from "../src/locales/pt-BR.ts";

describe("Cross-OS install, WSL vault handoff, and update-check server support", () => {
  it("reads 256-bit stdin master key strictly on Linux pipelines and refuses darwin/win32", () => {
    const keyHex = "ab".repeat(32);
    const linuxEnv = { UNSWITCH_MASTER_KEY_STDIN: "1" };
    const key = takeStdinMasterKey("linux", linuxEnv, 0, () => keyHex, () => true);
    assert.equal(key?.toString("hex"), keyHex);
    assert.equal("UNSWITCH_MASTER_KEY_STDIN" in linuxEnv, false);

    // Non-pipe stdin returns null cleanly without throwing.
    assert.equal(takeStdinMasterKey("linux", { UNSWITCH_MASTER_KEY_STDIN: "1" }, 0, () => keyHex, () => false), null);

    // Non-Linux platforms must fail closed when flag is set.
    assert.throws(
      () => takeStdinMasterKey("darwin", { UNSWITCH_MASTER_KEY_STDIN: "1" }, 0, () => keyHex, () => true),
      /Keychain/,
    );
    assert.throws(
      () => takeStdinMasterKey("win32", { UNSWITCH_MASTER_KEY_STDIN: "1" }, 0, () => keyHex, () => true),
      /Linux/,
    );

    const tmp = mkdtempSync(path.join(os.tmpdir(), "unswitch-stdin-key-"));
    try {
      const resolved = resolveMasterKey(tmp, { stdinKey: Buffer.from(keyHex, "hex"), platform: "linux" });
      assert.equal(resolved.key.toString("hex"), keyHex);
      assert.equal(resolved.status.backend, "env");
      const viaWindows = resolveMasterKey(tmp, {
        stdinKey: Buffer.from(keyHex, "hex"), platform: "linux", stdinSource: "windows-dpapi",
      });
      assert.equal(viaWindows.status.backend, "windows-dpapi");
      assert.equal(viaWindows.key.equals(resolved.key), true);
      assert.throws(
        () => resolveMasterKey(tmp, { stdinKey: Buffer.from(keyHex, "hex"), platform: "darwin" }),
        /Keychain/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("selects Windows PowerShell MessageBox with Base64 stdin under managed Unswitch WSL 2 distro", () => {
    const plan = hostPromptCommand(
      "linux",
      { WSL_DISTRO_NAME: "Unswitch" },
      false,
      "Allow read access to ~/Docs?",
      "Unswitch permissions",
      false,
      true,
    );
    assert.equal(plan.kind, "exec");
    if (plan.kind === "exec") {
      assert.match(plan.command, /powershell\.exe$/);
      assert.ok(plan.args.includes("-EncodedCommand"));
      assert.ok(plan.stdin);
      const [tB64, mB64] = plan.stdin.trim().split("\n");
      assert.equal(Buffer.from(tB64, "base64").toString("utf8"), "Unswitch permissions");
      assert.equal(Buffer.from(mB64, "base64").toString("utf8"), "Allow read access to ~/Docs?");
    }

    // Other WSL distros do not match the dedicated Unswitch WSL host prompt.
    const otherDistro = hostPromptCommand("linux", { WSL_DISTRO_NAME: "Ubuntu" }, false, "msg", "title", false, true);
    assert.equal(otherDistro.kind, "unavailable");
  });

  it("protects per-user CLI install directories (~/.local/lib/unswitch and ~/.local/bin/unswitch) via alwaysDenied", () => {
    const denied = alwaysDenied();
    assert.ok(denied.some((p) => p.endsWith(path.join(".local", "lib", "unswitch"))));
    assert.ok(denied.some((p) => p.endsWith(path.join(".local", "bin", "unswitch"))));
  });

  it("BrokerServer system.checkUpdate validates GitHub origins, compares semver, and honors Web Policies deny", async (t) => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "unswitch-broker-upd-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 3072 });
    const original = crypto.createPublicKey;
    t.mock.method(crypto, "createPublicKey", (key: Parameters<typeof original>[0]) =>
      typeof key === "object" && "format" in key && key.format === "jwk" ? publicKey : original(key));
    let scenario = "newer";
    const vault = new EncryptedVaultStore(tmp, { backendOverride: "file", requireOsKeyring: false });
    const broker = new BrokerServer({
      dataDir: tmp,
      vault,
      isolation: { engine: "macos-seatbelt", state: "enforced", detail: "test" },
      updateFetch: async (url) => {
        if (scenario === "evil-redirect") {
          return new Response(null, { status: 302, headers: { location: "https://evil.example.com/payload.json" } });
        }
        const version = scenario === "older" ? "0.0.1" : "99.0.0";
        const bytes = JSON.stringify({
          repository: "unswitch-agent/unswitch", tag: "v" + version, version, releaseUrl: "https://example.org/",
        });
        if (String(url).endsWith(".sig")) {
          if (scenario === "unsigned") return new Response(null, { status: 404 });
          const signed = Buffer.from(scenario === "tamper" ? bytes + " " : bytes);
          return new Response(new Uint8Array(crypto.sign("sha256", signed, privateKey)));
        }
        return new Response(bytes);
      },
    });
    t.after(() => broker.stop());

    const [brokerEnd, clientEnd] = duplexPair();
    broker.attach(brokerEnd);
    const client = new BrokerClient(clientEnd);
    t.after(() => client.close());

    await client.call("web.initialize", { apps: [] });

    const newer = await client.call<{ updateAvailable: boolean; latestVersion: string; releaseUrl: string }>("system.checkUpdate");
    assert.equal(newer.updateAvailable, true);
    assert.equal(newer.latestVersion, "99.0.0");

    assert.equal(newer.releaseUrl, "https://github.com/unswitch-agent/unswitch/releases/tag/v99.0.0");
    scenario = "tamper";
    await assert.rejects(() => client.call("system.checkUpdate"), /manifest signature/);
    scenario = "unsigned";
    await assert.rejects(() => client.call("system.checkUpdate"), /HTTP 404/);

    scenario = "older";
    const older = await client.call<{ updateAvailable: boolean }>("system.checkUpdate");
    assert.equal(older.updateAvailable, false);

    scenario = "evil-redirect";
    await assert.rejects(() => client.call("system.checkUpdate"), /destination is not allowed/);

    vault.writeBlob("policy:web-rules:v1", [{ target: "https://github.com", scope: "site", access: "read", decision: "deny" }]);
    scenario = "newer";
    await assert.rejects(() => client.call("system.checkUpdate"), /Web Policies blocks update checks/);

    // Locale key parity & length check for update UI copy
    for (const k of ["settings.help.checkUpdate", "settings.help.checkingUpdate", "settings.help.upToDate", "settings.help.updateAvailable", "settings.help.updateError", "settings.help.updateReady", "settings.help.installUpdate", "settings.help.updateInstalling"] as const) {
      assert.ok(en[k].length > 0 && en[k].length <= 140);
      assert.ok(ptBR[k].length > 0 && ptBR[k].length <= 140);
    }
  });

  it("installs an update on Windows only after a yes there, and only the newest signed version", async () => {
    const found = { currentVersion: "1.0.0", latestVersion: "1.1.0", updateAvailable: true, releaseUrl: "", checkedAt: "" };
    const steps: string[] = [];
    let allow = false;
    const host = {
      confirmUpdate: async (version: string) => {
        steps.push("ask " + version);
        if (!allow) throw new Error("Access was not confirmed on this computer.");
      },
    };
    const bridge = { connected: true, installUpdate: async (version: string) => void steps.push("install " + version) };
    const check = async () => found;
    assert.deepEqual(await updateRpc("system.checkUpdate", check, host, bridge), { ...found, canInstall: true });
    assert.deepEqual(await updateRpc("system.checkUpdate", check, host), { ...found, canInstall: false });
    assert.deepEqual(steps, []);
    await assert.rejects(updateRpc("system.installUpdate", check, host, bridge), /not confirmed/);
    assert.deepEqual(steps.splice(0), ["ask 1.1.0"]);
    allow = true;
    assert.deepEqual(await updateRpc("system.installUpdate", check, host, bridge), { ...found, canInstall: true });
    assert.deepEqual(steps.splice(0), ["ask 1.1.0", "install 1.1.0"]);
    await updateRpc("system.installUpdate", async () => ({ ...found, updateAvailable: false }), host, bridge);
    await assert.rejects(updateRpc("system.installUpdate", check, host), /unswitch update/);
    assert.deepEqual(steps, []);
  });

  it("C4/I4/I6/S10: covers SemVer prereleases in update-check, UNSWITCH_APP_PATH helper lookup, verified /opt/unswitch/guest fallback, and bound QEMU resolution", async (t) => {
    const fs = await import("node:fs");
    const { compareAppVersions } = await import("../server/broker/update-check.ts");
    assert.equal(compareAppVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
    assert.equal(compareAppVersions("1.0.0-rc.10", "1.0.0-rc.2"), 1);
    assert.equal(compareAppVersions("1.0.0-rc.10", "1.0.0"), -1);

    // I6: resolveGuestBundlePath accepts verified non-symlink non-group-writable Linux /opt/unswitch/guest fallback and refuses symlinks
    const tmp = mkdtempSync(path.join(os.tmpdir(), "unswitch-guest-wsl-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const { resolveGuestBundlePath, resolveQemuBinary } = await import("../server/guest/launch.ts");
    if (process.platform !== "win32") {
      const absentDefault = path.join(tmp, "missing-default");
      const wslGuest = path.join(tmp, "opt-guest");
      fs.mkdirSync(wslGuest, { recursive: true, mode: 0o755 });
      fs.writeFileSync(path.join(wslGuest, "release.json"), "{}");
      assert.equal(resolveGuestBundlePath({ platform: "linux", defaultBundle: absentDefault, wslGuestDir: wslGuest, allowNonRootForTest: true }), wslGuest);
      // Strict UID=0 check rejects non-root directory when allowNonRootForTest is unset
      if (process.getuid?.() !== 0) {
        assert.equal(resolveGuestBundlePath({ platform: "linux", defaultBundle: absentDefault, wslGuestDir: wslGuest }), absentDefault);
      }
      const symGuest = path.join(tmp, "sym-guest");
      fs.symlinkSync(wslGuest, symGuest);
      assert.equal(resolveGuestBundlePath({ platform: "linux", defaultBundle: absentDefault, wslGuestDir: symGuest, allowNonRootForTest: true }), absentDefault);
    }

    // S10: resolveQemuBinary enforces packaged .app code-signature + digest seal, CLI release layout, and checkout fail-closed order
    if (process.platform === "darwin") {
      const { execFileSync } = await import("node:child_process");
      const appBundle = path.join(tmp, "Test.app");
      const appContents = path.join(appBundle, "Contents");
      const appMacOs = path.join(appContents, "MacOS");
      const appRes = path.join(appContents, "Resources");
      const appQemuDir = path.join(appRes, "runtime/qemu");
      fs.mkdirSync(appQemuDir, { recursive: true });
      fs.mkdirSync(appMacOs, { recursive: true });
      fs.writeFileSync(
        path.join(appContents, "Info.plist"),
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.unswitch.test</string><key>CFBundleExecutable</key><string>TestLauncher</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n',
      );
      fs.copyFileSync("/usr/bin/true", path.join(appMacOs, "TestLauncher"));
      fs.chmodSync(path.join(appMacOs, "TestLauncher"), 0o755);
      const qemuName = process.arch === "arm64" ? "qemu-system-aarch64" : "qemu-system-x86_64";
      const appQemuBin = path.join(appQemuDir, qemuName);
      fs.copyFileSync("/usr/bin/true", appQemuBin);
      fs.chmodSync(appQemuBin, 0o755);
      // Missing qemu.sha256 MUST fail closed (never fail open when digest files are deleted).
      assert.equal(resolveQemuBinary({ platform: "darwin", resourcesDir: appRes, rootDir: path.join(appRes, "app") }), undefined);
      // Unsigned .app bundle with matching digest MUST fail closed (codesign verification required).
      const unsignedDigest = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(appQemuBin)).digest("hex");
      fs.writeFileSync(path.join(appRes, "qemu.sha256"), unsignedDigest + "\n");
      assert.equal(resolveQemuBinary({ platform: "darwin", resourcesDir: appRes, rootDir: path.join(appRes, "app") }), undefined);
      // Ad-hoc sign QEMU first, seal its post-signing digest, then sign the enclosing .app bundle.
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", appQemuBin], { stdio: "ignore" });
      const signedDigest = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(appQemuBin)).digest("hex");
      fs.writeFileSync(path.join(appRes, "qemu.sha256"), signedDigest + "\n");
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", appBundle], { stdio: "ignore" });
      assert.equal(resolveQemuBinary({ platform: "darwin", resourcesDir: appRes, rootDir: path.join(appRes, "app") }), fs.realpathSync(appQemuBin));
      // Tampering qemu.sha256 after signing fails closed.
      fs.writeFileSync(path.join(appRes, "qemu.sha256"), "0".repeat(64) + "\n");
      assert.equal(resolveQemuBinary({ platform: "darwin", resourcesDir: appRes, rootDir: path.join(appRes, "app") }), undefined);

      // CLI release layout with corrupted QEMU bundle fails closed instead of falling back to Homebrew
      const cliInst = path.join(tmp, "cli-install");
      const cliRel = path.join(cliInst, "releases/0.2.0");
      fs.mkdirSync(cliRel, { recursive: true });
      fs.mkdirSync(path.join(cliInst, "runtime/qemu"), { recursive: true });
      fs.writeFileSync(path.join(cliInst, "release.json"), JSON.stringify({ version: "0.2.0" }));
      fs.mkdirSync(path.join(cliRel, "packaging/qemu"), { recursive: true });
      fs.copyFileSync(path.join(process.cwd(), "packaging/qemu/build.sh"), path.join(cliRel, "packaging/qemu/build.sh"));
      fs.writeFileSync(path.join(cliInst, "runtime/qemu", qemuName), "#!/bin/sh\n", { mode: 0o755 });
      assert.equal(resolveQemuBinary({ platform: "darwin", rootDir: cliRel }), undefined);

      // Checkout with present but invalid packaging/qemu/build/qemu fails closed
      const coRoot = path.join(tmp, "checkout");
      fs.mkdirSync(path.join(coRoot, "packaging/qemu/build/qemu"), { recursive: true });
      fs.copyFileSync(path.join(process.cwd(), "packaging/qemu/build.sh"), path.join(coRoot, "packaging/qemu/build.sh"));
      assert.equal(resolveQemuBinary({ platform: "darwin", rootDir: coRoot }), undefined);

      // I4: local-llm & disclosure services check <UNSWITCH_APP_PATH>/Contents/Resources/app/server/...
      const { locateLocalLlmBinary } = await import("../server/local-llm/service.ts");
      const sealedLlm = path.join(tmp, "Unswitch.app/Contents/Resources/app/server/local-llm/build/llama-server");
      fs.mkdirSync(path.dirname(sealedLlm), { recursive: true });
      fs.writeFileSync(sealedLlm, "#!/bin/sh\n", { mode: 0o755 });
      const prevAppPath = process.env.UNSWITCH_APP_PATH;
      process.env.UNSWITCH_APP_PATH = path.join(tmp, "Unswitch.app");
      try {
        assert.equal(locateLocalLlmBinary().path, sealedLlm);
      } finally {
        if (prevAppPath === undefined) delete process.env.UNSWITCH_APP_PATH;
        else process.env.UNSWITCH_APP_PATH = prevAppPath;
      }
    }
  });
});
