import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { macIconInstall, REPO_ROOT } from "./helpers/mac-icon-install.mjs";

it("I4: a Mac without Swift gets a shell-backed Unswitch.app, or a native one from prebuilt helpers", { skip: process.platform !== "darwin" }, (t) => {
  const { iconTmp, curDir, iconEnv, installIcon } = macIconInstall(t);

  // Shell fallback sets UNSWITCH_FROM_APP_WRAPPER=1
  const fallbackApp = path.join(iconTmp, "UnswitchFallback.app");
  installIcon(fallbackApp, { ...iconEnv, UNSWITCH_SKIP_SWIFTC: "1", UNSWITCH_BIN_PATH: "/tmp/unswitch" });
  assert.match(fs.readFileSync(path.join(fallbackApp, "Contents/MacOS/Unswitch"), "utf8"), /UNSWITCH_FROM_APP_WRAPPER=1/);

  // Stock Mac without Xcode CLT (simulated via UNSWITCH_XCODE_SELECT_BIN=/usr/bin/false and poisoned swiftc):
  // (a) without prebuilt helpers, falls back cleanly to shell wrapper without invoking swiftc.
  const poisonSwiftBin = path.join(iconTmp, "poison-swift-bin");
  fs.mkdirSync(poisonSwiftBin, { recursive: true });
  fs.writeFileSync(path.join(poisonSwiftBin, "swiftc"), '#!/bin/sh\necho "swiftc must not run without CLT" >&2\nexit 97\n', { mode: 0o755 });
  const noCltEnv = {
    ...iconEnv,
    PATH: `${poisonSwiftBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    UNSWITCH_XCODE_SELECT_BIN: "/usr/bin/false",
    UNSWITCH_BIN_PATH: "/tmp/unswitch",
  };
  const noCltFallbackApp = path.join(iconTmp, "UnswitchNoCltFallback.app");
  installIcon(noCltFallbackApp, noCltEnv);
  assert.match(fs.readFileSync(path.join(noCltFallbackApp, "Contents/MacOS/Unswitch"), "utf8"), /UNSWITCH_FROM_APP_WRAPPER=1/);

  // (b) with prebuilt Swift helpers + calendar helper, installs native signed Unswitch.app without invoking swiftc.
  const helperArch = process.arch === "arm64" ? "arm64" : "x86_64";
  const realMacHelpers = path.join(curDir, "server/mac-helpers/build");
  const realCalendar = path.join(curDir, "server/calendar/build");
  fs.mkdirSync(path.join(curDir, "plugins/fastforward/native/input-helper"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/bundle-lib.sh"), path.join(curDir, "packaging/mac/bundle-lib.sh"));
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/Calendar.swift"), path.join(curDir, "packaging/mac/Calendar.swift"));
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/Calendar-Info.plist"), path.join(curDir, "packaging/mac/Calendar-Info.plist"));
  fs.copyFileSync(path.join(REPO_ROOT, "packaging/mac/calendar.entitlements"), path.join(curDir, "packaging/mac/calendar.entitlements"));
  for (const f of fs.readdirSync(path.join(REPO_ROOT, "plugins/fastforward/native"))) {
    const srcPath = path.join(REPO_ROOT, "plugins/fastforward/native", f);
    if (f.endsWith(".swift") && fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(curDir, "plugins/fastforward/native", f));
    }
  }
  for (const f of fs.readdirSync(path.join(REPO_ROOT, "plugins/fastforward/native/input-helper"))) {
    const srcPath = path.join(REPO_ROOT, "plugins/fastforward/native/input-helper", f);
    if (f.endsWith(".swift") && fs.statSync(srcPath).isFile()) {
      fs.copyFileSync(srcPath, path.join(curDir, "plugins/fastforward/native/input-helper", f));
    }
  }
  execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/build-helpers.sh"), realMacHelpers, helperArch], { stdio: "pipe" });
  execFileSync("bash", [path.join(REPO_ROOT, "packaging/mac/build-calendar.sh"), realCalendar, helperArch], { stdio: "pipe" });
  const prebuiltApp = path.join(iconTmp, "UnswitchPrebuilt.app");
  installIcon(prebuiltApp, noCltEnv);
  execFileSync("codesign", ["--verify", "--strict", prebuiltApp]);
  assert.equal(fs.existsSync(path.join(prebuiltApp, "Contents/Resources/observer.sha256")), true);
  assert.equal(fs.existsSync(path.join(prebuiltApp, "Contents/Resources/input-helper.sha256")), true);
  assert.equal(fs.existsSync(path.join(prebuiltApp, "Contents/Resources/calendar.sha256")), true);
  assert.equal(fs.existsSync(path.join(prebuiltApp, "Contents/Resources/disclosure-reviewer.sha256")), true);
  assert.equal(fs.existsSync(path.join(prebuiltApp, "Contents/Resources/local-llm.sha256")), true);
  assert.match(execFileSync("/usr/bin/file", ["-b", path.join(prebuiltApp, "Contents/PlugIns/UnswitchFinder.appex/Contents/MacOS/UnswitchFinder")], { encoding: "utf8" }), /Mach-O/);
  assert.equal(fs.existsSync(path.join(noCltFallbackApp, "Contents/PlugIns")), false, "a script can't answer Finder");
  assert.match(execFileSync("/usr/bin/file", ["-b", path.join(prebuiltApp, "Contents/MacOS/Unswitch")], { encoding: "utf8" }), /Mach-O/);
});
