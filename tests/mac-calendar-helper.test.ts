import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { macCalendarAvailable, runMacCalendar } from "../server/broker/mac-calendar-helper.ts";
import { buildRuntimeMacProfile, wrapCalendarCommand } from "../server/security/process-sandbox.ts";
import { fileSha256, verifyStandaloneMacBinary } from "../server/security/sealed-binary.ts";

const unsupported = process.platform !== "darwin" || Number.parseInt(os.release(), 10) < 23;

test("the calendar helper is private to the broker and rejects oversize or cancelled requests", async () => {
  const role = process.env.UNSWITCH_ROLE;
  try {
    process.env.UNSWITCH_ROLE = "runtime";
    assert.equal(macCalendarAvailable(), false);
    assert.deepEqual(await runMacCalendar({ op: "invalid" }), { error: "failed" });
  } finally {
    if (role === undefined) delete process.env.UNSWITCH_ROLE;
    else process.env.UNSWITCH_ROLE = role;
  }
  assert.deepEqual(await runMacCalendar({ op: "invalid", value: "x".repeat(65536) }), { error: "failed" });
  assert.deepEqual(await runMacCalendar({ op: "invalid" }, AbortSignal.abort()), { error: "failed" });
  if (unsupported) assert.equal(macCalendarAvailable(), false);
});

test("the Mac installer builds and seals the calendar helper before publishing a no-icon install", () => {
  const installer = fs.readFileSync("install.sh", "utf8");
  assert.match(installer, /build_mac_calendar "\$STAGE_DIR"\s+publish_staged_release [^\n]+"local-repo"/);
  assert.match(installer, /build_mac_calendar "\$SRC_DIR"\s+"\$NODE_BIN" "\$RELEASE_HELPER" link/);
  for (const name of ["build.sh", "install-icon.sh"]) {
    const script = fs.readFileSync(path.join("packaging/mac", name), "utf8");
    assert.match(script, /build-calendar\.sh/);
    assert.match(script, /--identifier com\.unswitch\.calendar --entitlements/);
    assert.match(script, /calendar\.sha256/);
  }
});

test("the broker launches only the sealed calendar helper without touching a calendar", { skip: unsupported }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-calendar-")));
  const previous = process.env.UNSWITCH_APP_PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.UNSWITCH_APP_PATH;
    else process.env.UNSWITCH_APP_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bundle = path.join(dir, "Fixture.app");
  const contents = path.join(bundle, "Contents");
  const resources = path.join(contents, "Resources");
  const runtime = path.join(resources, "runtime");
  const binary = path.join(runtime, "unswitch-calendar");
  const seal = path.join(resources, "calendar.sha256");
  process.env.UNSWITCH_APP_PATH = bundle;
  assert.equal(macCalendarAvailable(), false);
  execFileSync("/bin/bash", ["packaging/mac/build-calendar.sh", runtime]);
  fs.renameSync(path.join(runtime, "calendar.sha256"), seal);
  assert.ok(verifyStandaloneMacBinary(binary, seal, "com.unswitch.calendar"));
  assert.ok(!verifyStandaloneMacBinary(binary, seal, "com.unswitch.input-helper"));
  // A valid standalone signature and digest are insufficient inside an unsigned .app.
  assert.deepEqual(await runMacCalendar({ op: "invalid" }), { error: "failed" });
  fs.mkdirSync(path.join(contents, "MacOS"));
  fs.copyFileSync(binary, path.join(contents, "MacOS/Unswitch"));
  execFileSync("/bin/bash", ["-c", 'source packaging/mac/bundle-lib.sh && write_mac_info_plist "$1" 1.0', "fixture",
    path.join(contents, "Info.plist")]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  assert.equal(macCalendarAvailable(), true);
  const wrapped = wrapCalendarCommand(binary);
  assert.deepEqual(Object.keys(wrapped.env).sort(), ["LANG", "PATH"]);
  assert.deepEqual(await runMacCalendar({ op: "invalid" }), { error: "invalid" });
  const runtimeAttempt = spawnSync("/usr/bin/sandbox-exec", ["-p", buildRuntimeMacProfile(), binary],
    { input: "{}", timeout: 8000, encoding: "utf8" });
  assert.notEqual(runtimeAttempt.status, 0);
  assert.equal(runtimeAttempt.stdout, "");
  fs.writeFileSync(seal, "0".repeat(64));
  assert.equal(macCalendarAvailable(), false);
  fs.appendFileSync(binary, "tampered");
  fs.writeFileSync(seal, fileSha256(binary));
  assert.equal(macCalendarAvailable(), false);
  assert.deepEqual(await runMacCalendar({ op: "invalid" }), { error: "failed" });
});

test("the calendar helper reads and writes how an event repeats", { skip: unsupported, timeout: 120_000 }, t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-calendar-rules-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helper = fs.readFileSync("packaging/mac/Calendar.swift", "utf8"), request = helper.lastIndexOf("\ndo {\n");
  assert.ok(request > 0, "the part that takes a request is left out, so no calendar is opened");
  const source = path.join(dir, "checks.swift"), binary = path.join(dir, "checks");
  fs.writeFileSync(source, helper.slice(0, request) + "\n" + fs.readFileSync("tests/CalendarRuleChecks.swift", "utf8"));
  execFileSync("/usr/bin/swiftc", ["-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, source, "-framework", "EventKit", "-framework", "AppKit", "-framework", "CryptoKit", "-o", binary]);
  assert.equal(execFileSync(binary, { encoding: "utf8" }).trim(), "ok");
});
