import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";
import { macIconInstall } from "./helpers/mac-icon-install.mjs";

const execAsync = promisify(execFile);

const readCodesignMeta = async (bundle) => {
  const { stderr } = await execAsync("codesign", ["-dvvv", bundle], { encoding: "utf8" });
  const { stdout: reqOut } = await execAsync("codesign", ["-d", "-r", "-", bundle], { encoding: "utf8" });
  const cdMatch = /^CDHash=(.+)$/m.exec(stderr);
  const drMatch = /^designated => (.+)$/m.exec(reqOut);
  assert.ok(cdMatch, "Expected CDHash from codesign");
  return {
    cdhash: cdMatch[1].trim(),
    designatedReq: drMatch ? drMatch[1].trim() : "",
    isAdHoc: /^Signature=adhoc$/m.test(stderr),
    authority: (/^Authority=(.+)$/m.exec(stderr)?.[1] ?? "").trim(),
  };
};

it("I4: install-icon.sh seals helpers inside Unswitch.app and keeps one signing identity across reruns, upgrades and ad-hoc bundles", { skip: process.platform !== "darwin" }, async (t) => {
  const { iconTmp, curDir, iconEnv, login, installIcon } = macIconInstall(t);
  const appDest = path.join(iconTmp, "Unswitch.app");

  installIcon(appDest);
  execFileSync("codesign", ["--verify", "--strict", appDest]);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/runtime/unswitch-observer")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/observer.sha256")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/disclosure-reviewer.sha256")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/local-llm.sha256")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/bundle-inputs.sha256")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/app/server/disclosure/build/disclosure-reviewer")), true);
  assert.equal(fs.existsSync(path.join(appDest, "Contents/Resources/app/server/local-llm/build/llama-server")), true);

  // Re-running with identical inputs preserves the existing bundle CDHash (keeps macOS TCC grants intact).
  const metaBefore = await readCodesignMeta(appDest);
  const obsMetaBefore = await readCodesignMeta(path.join(appDest, "Contents/Resources/runtime/unswitch-observer"));
  // Persistent local signing produces a certificate-pinned Designated Requirement (never cdhash-only ad-hoc)
  // so macOS TCC preserves Accessibility / Input Monitoring / Screen Recording across updates and reinstalls.
  assert.equal(metaBefore.isAdHoc, false, "macOS install-icon.sh should sign with persistent local identity, not ad-hoc");
  assert.equal(metaBefore.authority, "Unswitch Local Signing");
  assert.match(
    metaBefore.designatedReq,
    /^identifier "com\.unswitch\.app" and certificate leaf = H"[a-f0-9]{40}"$/,
  );
  assert.match(
    obsMetaBefore.designatedReq,
    /^identifier "com\.unswitch\.observer" and certificate leaf = H"[a-f0-9]{40}"$/,
  );
  const signingDir = path.join(iconTmp, "Library", "Application Support", "Unswitch", "broker-private", "signing");
  assert.equal(fs.statSync(signingDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(signingDir, "unswitch-local-signing.keychain-db")).mode & 0o777, 0o600);
  const legacyPass = path.join(signingDir, "keychain.pass");
  assert.equal(fs.existsSync(legacyPass), false);
  assert.equal(fs.statSync(path.join(signingDir, "cert.sha1")).mode & 0o777, 0o600);
  const sha = fs.readFileSync(path.join(signingDir, "cert.sha1"), "utf8").trim();
  const item = ["-a", sha, "-s", "com.unswitch.local-signing"];
  const storedPass = () => execFileSync("security", ["find-generic-password", ...item, "-w", login], { encoding: "utf8", env: iconEnv }).trim();
  // Simulate an upgrade from the prior sidecar-based installation.
  const initial = storedPass();
  assert.match(initial, /^[0-9a-f]{64}$/);
  fs.writeFileSync(legacyPass, initial + "\n", { mode: 0o600 });
  execFileSync("security", ["delete-generic-password", ...item, login], { env: iconEnv, stdio: "ignore" });

  const rerunOut = installIcon(appDest);
  assert.match(rerunOut, /preserving macOS permissions/);
  assert.equal(fs.existsSync(legacyPass), false);
  assert.equal(storedPass(), initial);
  assert.equal((await readCodesignMeta(appDest)).cdhash, metaBefore.cdhash);

  // Upgrading version + modifying Main.swift rebuilds with a new CDHash, while keeping the
  // EXACT SAME Designated Requirement so macOS TCC grants remain valid without re-adding.
  fs.writeFileSync(path.join(curDir, "package.json"), JSON.stringify({ name: "unswitch", version: "0.3.0" }));
  fs.writeFileSync(path.join(curDir, "plugins/fastforward/native/Main.swift"), "_ = 1\n");
  const upgradeOut = installIcon(appDest);
  assert.match(upgradeOut, /macOS permissions preserved/);
  execFileSync("codesign", ["--verify", "--strict", appDest]);
  execFileSync("codesign", ["--verify", "--strict", "-R", `=${metaBefore.designatedReq}`, appDest]);
  execFileSync("codesign", [
    "--verify",
    "--strict",
    "-R",
    `=${obsMetaBefore.designatedReq}`,
    path.join(appDest, "Contents/Resources/runtime/unswitch-observer"),
  ]);
  const finderMenu = path.join(appDest, "Contents/PlugIns/UnswitchFinder.appex");
  assert.equal((await readCodesignMeta(finderMenu)).designatedReq, metaBefore.designatedReq.replace("com.unswitch.app", "com.unswitch.app.finder"));
  // Finder loads it only with a sandbox, and the launcher's port is the one thing it reaches outside.
  const allowed = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
    input: execFileSync("codesign", ["-d", "--entitlements", "-", "--xml", finderMenu], { stdio: "pipe" }), encoding: "utf8",
  }));
  assert.deepEqual(allowed, {
    "com.apple.security.app-sandbox": true,
    "com.apple.security.temporary-exception.mach-lookup.global-name": ["com.unswitch.app.files"],
  });
  const metaAfter = await readCodesignMeta(appDest);
  const obsMetaAfter = await readCodesignMeta(path.join(appDest, "Contents/Resources/runtime/unswitch-observer"));
  assert.notEqual(metaAfter.cdhash, metaBefore.cdhash);
  assert.equal(metaAfter.designatedReq, metaBefore.designatedReq);
  assert.equal(obsMetaAfter.designatedReq, obsMetaBefore.designatedReq);

  // Upgrading an older ad-hoc bundle to persistent local signing prints the one-time migration notice.
  const legacyApp = path.join(iconTmp, "UnswitchLegacy.app");
  installIcon(legacyApp, { ...iconEnv, UNSWITCH_DISABLE_LOCAL_SIGNING: "1" });
  assert.equal((await readCodesignMeta(legacyApp)).isAdHoc, true);
  const migratedOut = installIcon(legacyApp);
  assert.match(migratedOut, /upgraded to a persistent local signing identity/i);
  assert.equal((await readCodesignMeta(legacyApp)).designatedReq, metaBefore.designatedReq);
});
