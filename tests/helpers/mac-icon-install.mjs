// A disposable per-user install that packaging/mac/install-icon.sh turns into a signed Unswitch.app.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const REPO_ROOT = process.cwd();

export function macIconInstall(t) {
  const iconTmp = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-i4-"));
  t.after(() => fs.rmSync(iconTmp, { recursive: true, force: true }));
  const instRoot = path.join(iconTmp, "install");
  const curDir = path.join(instRoot, "current");
  fs.mkdirSync(path.join(curDir, "packaging/mac"), { recursive: true });
  fs.mkdirSync(path.join(curDir, "public"), { recursive: true });
  fs.mkdirSync(path.join(curDir, "plugins/fastforward/native"), { recursive: true });
  fs.mkdirSync(path.join(curDir, "server/disclosure/build"), { recursive: true });
  fs.mkdirSync(path.join(curDir, "server/local-llm/build"), { recursive: true });
  fs.writeFileSync(path.join(curDir, "package.json"), JSON.stringify({ name: "unswitch", version: "0.2.0" }));
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/Launcher.swift"), path.join(curDir, "packaging/mac/Launcher.swift"));
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/LauncherProof.swift"), path.join(curDir, "packaging/mac/LauncherProof.swift"));
  fs.copyFileSync(path.join(REPO_ROOT, "public/logo-symbol.png"), path.join(curDir, "public/logo-symbol.png"));
  // Minimal valid Swift observer + compiled stub helper executables for sealing test
  fs.writeFileSync(path.join(curDir, "plugins/fastforward/native/Main.swift"), "_ = 0\n");
  const revBin = path.join(curDir, "server/disclosure/build/disclosure-reviewer");
  const llmBin = path.join(curDir, "server/local-llm/build/llama-server");
  const stubSrc = path.join(iconTmp, "stub.swift");
  fs.writeFileSync(stubSrc, "_ = 0\n");
  execFileSync("swiftc", [stubSrc, "-o", revBin]);
  fs.copyFileSync(revBin, llmBin);
  fs.chmodSync(revBin, 0o755);
  fs.chmodSync(llmBin, 0o755);

  const iconEnv = { ...process.env, HOME: iconTmp };
  delete iconEnv.UNSWITCH_DATA_DIR;
  delete iconEnv.UNSWITCH_LOCAL_SIGNING_DIR;
  // Keep all signing credentials, including the secondary password, away
  // from the real login keychain of the person running these tests. The keychain
  // search list follows HOME too, so files that use this helper can run at the same time.
  fs.mkdirSync(path.join(iconTmp, "Library/Keychains"), { recursive: true });
  const login = path.join(fs.realpathSync(iconTmp), "Library/Keychains/isolated-signing.keychain-db");
  iconEnv.UNSWITCH_LOCAL_SIGNING_LOGIN_KEYCHAIN = login;
  execFileSync("security", ["-i"], {
    input: `create-keychain -p "fixture-only" "${login}"\nunlock-keychain -p "fixture-only" "${login}"\n`,
    env: iconEnv, stdio: ["pipe", "ignore", "pipe"],
  });
  assert.ok(fs.existsSync(login));

  /** Runs the real icon installer and returns what it printed. */
  const installIcon = (app, env = iconEnv) =>
    execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/install-icon.sh"), instRoot, app], { env, encoding: "utf8", stdio: "pipe" });

  return { iconTmp, instRoot, curDir, iconEnv, login, installIcon };
}
