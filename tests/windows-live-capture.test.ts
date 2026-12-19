// Drives the compiled Windows launcher against a synthetic window: what a Live picture may contain,
// when it must be refused, and what the click check reports.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { after, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WinHostBridge, type WinHostBridgeEvent } from "../server/broker/win-host-bridge.ts";
import { evaluateDesktopCommit } from "../server/broker/desktop-commit-gate.ts";
import { desktopCommand } from "../server/broker/desktop-command.ts";
import { compileBridgeHarness, compileCaptureFixture, windowsCompiler } from "./helpers/windows-launcher.ts";

const APP = "CaptureFixture.exe";
const PILL = { active: true, style: "liveDesktop", label: "Sharing screen with Google Gemini", keyText: "Esc", hintText: "Esc to stop" } as const;

let compiledBinaries: Promise<{ dir: string; harness: string; fixtureExe: string }> | undefined;

function getCompiledBinaries(): Promise<{ dir: string; harness: string; fixtureExe: string }> {
  if (!compiledBinaries) {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-live-capture-bin-"));
    compiledBinaries = Promise.all([compileBridgeHarness(binDir), compileCaptureFixture(binDir)]).then(
      ([harness, fixtureExe]) => ({ dir: binDir, harness, fixtureExe }),
    );
  }
  return compiledBinaries;
}

after(async () => {
  if (!compiledBinaries) return;
  try {
    const { dir } = await compiledBinaries;
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Compilation failed or temp dir was already removed.
  }
});

async function waitForLiveReady<T extends { ok: boolean; errorCode?: string }>(
  run: () => Promise<T>,
  retryCodes: readonly string[],
  attempts = 4,
): Promise<T> {
  let result = await run();
  for (let attempt = 0; attempt < attempts && !result.ok && result.errorCode && retryCodes.includes(result.errorCode); attempt++) {
    assert.deepEqual(result, { ok: false, errorCode: result.errorCode });
    await delay(1_000);
    result = await run();
  }
  return result;
}

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usw-live-capture-"));
  const { harness, fixtureExe } = await getCompiledBinaries();
  const secret = "live-capture-fixture-secret-0123456789";
  const launcher = spawn(harness, [secret, path.join(dir, "Unswitch")], { stdio: ["pipe", "pipe", "inherit"] });
  const events: WinHostBridgeEvent[] = [];
  const bridge = new WinHostBridge({ secret, input: launcher.stdout, output: launcher.stdin, onEvent: (event) => events.push(event) });
  const fixture = spawn(fixtureExe, [], { stdio: ["pipe", "pipe", "inherit"] });
  const lines: AsyncIterator<string> = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    bridge.close();
    const closed = [launcher, fixture].map((child) => (child.exitCode === null ? once(child, "close") : undefined));
    launcher.stdin.end();
    fixture.stdin.end();
    const timer = setTimeout(() => [launcher, fixture].forEach((child) => child.kill()), 4_000);
    await Promise.all(closed);
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const [ready, handleLine] = await Promise.all([bridge.ping(60_000), lines.next()]);
  assert.equal(ready, true);
  const windowId = `w-${handleLine.value}`;
  const target = { windowId, apps: ["other", APP], extraBlocked: [] as string[], ownPorts: [8787] };
  return {
    bridge,
    events,
    target,
    capture: (over: Partial<typeof target> & { maxSide?: number } = {}) => bridge.captureLiveWindow({ ...target, ...over }),
    async tell(command: string): Promise<string> {
      fixture.stdin.write(`${command}\n`);
      let reply = "";
      for (;;) {
        const line = String((await lines.next()).value);
        if (line === `ok ${command}`) return reply;
        reply = line;
      }
    },
    async inspectAt(command: string) {
      const [, x, y] = (await this.tell(command)).split(" ").map(Number);
      return bridge.inspectLiveWindow({ ...target, x, y });
    },
    pixels(jpegBase64: string) {
      const file = path.join(dir, "capture.jpg");
      fs.writeFileSync(file, Buffer.from(jpegBase64, "base64"));
      const [width, height, secretPixels, openPixels, blackPixels] = execFileSync(fixtureExe, ["--pixels", file], { encoding: "utf8" }).trim().split(" ").map(Number);
      return { width, height, secretPixels, openPixels, blackPixels };
    },
  };
}

test("Windows Live capture masks every password field and refuses whatever it cannot verify", { timeout: 120_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const { bridge, events, target, capture, tell, pixels } = await setup(t);
  const refused = async (code: string, over?: Parameters<typeof capture>[0]) => assert.deepEqual(await capture(over), { ok: false, errorCode: code });

  await refused("INDICATOR_NOT_VISIBLE");
  assert.equal(await bridge.setOverlayState(PILL), true);
  await refused("INDICATOR_NOT_VISIBLE");
  assert.equal(await bridge.setEscapeWatch(true), true);

  // Windows can still be bringing up UI Automation when the form first appears.
  // Like Live's frame loop, require a fresh, verified capture after each refusal.
  const shot = await waitForLiveReady(() => capture(), ["REDACTION_INCOMPLETE", "CAPTURE_TIMEOUT", "CAPTURE_BUSY"]);
  assert.ok(shot.ok, JSON.stringify(shot));
  assert.equal(shot.app, APP);
  assert.equal(shot.windowId, target.windowId);
  assert.equal(shot.window, "Live capture fixture");
  // Neither password field has the focus, and one is nested in a panel.
  const seen = pixels(shot.jpegBase64);
  assert.equal(seen.secretPixels, 0);
  assert.ok(seen.openPixels! > 500 && seen.blackPixels! > 1_000, JSON.stringify(seen));
  assert.deepEqual([seen.width, seen.height], [shot.imageWidth, shot.imageHeight]);

  const small = await capture({ maxSide: 200 });
  assert.ok(small.ok);
  assert.equal(Math.max(small.imageWidth, small.imageHeight), 200);
  assert.equal(pixels(small.jpegBase64).secretPixels, 0);

  await refused("WINDOW_MISMATCH", { apps: ["other.exe"] });
  await refused("WINDOW_MISMATCH", { apps: [] });
  await refused("WINDOW_NOT_FOUND", { windowId: "w-1" });
  await refused("WINDOW_NOT_FOUND", { windowId: "w-12; calc" });
  await refused("BLOCKED", { extraBlocked: ["win:capturefixture"] });
  await tell("unswitch");
  await refused("UNSWITCH_WINDOW");
  await tell("title");
  await tell("minimize");
  await refused("WINDOW_OFF_SPACE");
  await tell("restore");

  // Browsers stop drawing a fully covered window, so an old picture could be masked in the wrong place.
  await tell("cover");
  await refused("WINDOW_COVERED");
  await tell("uncover");
  await tell("cover-most");
  const beneath = await capture();
  assert.ok(beneath.ok, JSON.stringify(beneath));
  // Only this window is in the picture, not the one lying on top of it.
  assert.ok(pixels(beneath.jpegBase64).openPixels! > 500);
  await tell("uncover");

  await tell("jitter");
  for (let i = 0; i < 6; i++) {
    const moving = await capture();
    if (moving.ok) assert.equal(pixels(moving.jpegBase64).secretPixels, 0);
    else assert.equal(moving.errorCode, "SECURE_FIELD_CHANGED");
  }
  await tell("still");

  // Ordinary status pills cannot replace or hide the sharing warning.
  await bridge.setOverlayState({ active: true, style: "computerUse", label: "Clicking" });
  await bridge.setOverlayState({ active: false, style: "observation" });
  assert.equal((await capture()).ok, true);
  assert.equal(events.some((event) => event.event === "live_indicator_lost"), false);

  await bridge.setEscapeWatch(false);
  await refused("INDICATOR_NOT_VISIBLE");
  await bridge.setEscapeWatch(true);
  await bridge.setOverlayState({ active: false, style: "liveDesktop" });
  await refused("INDICATOR_NOT_VISIBLE");
});

test("Windows Live typing reaches only the selected window in front, and never a password field", { timeout: 120_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const { bridge, target, tell } = await setup(t);
  let focusedId = "";
  const type = (text: string, over: object = {}) => bridge.typeLiveText({ ...target, text, focusedId, toEnd: false, ...over });
  assert.deepEqual(await type("sample"), { ok: false, errorCode: "INDICATOR_NOT_VISIBLE" });
  await bridge.setOverlayState(PILL);
  await bridge.setEscapeWatch(true);
  await tell("focus-open");
  for (const text of ["", "a\u0007", "x".repeat(201)]) assert.deepEqual(await type(text), { ok: false, errorCode: "INVALID_TEXT" });
  assert.deepEqual(await type("sample", { apps: ["other"] }), { ok: false, errorCode: "WINDOW_MISMATCH" });

  await tell("activate");
  const state = await waitForLiveReady(() => bridge.inspectLiveWindow(target), ["CAPTURE_TIMEOUT", "CAPTURE_BUSY"]);
  assert.ok(state.ok, JSON.stringify(state));
  if (!state.focused) {
    // Windows lets a program take the front only in some situations. Behind another window, nothing may be typed.
    assert.deepEqual(await type("sample"), { ok: false, errorCode: "WINDOW_MISMATCH" });
    assert.equal(await tell("read-open"), "text ");
    return t.diagnostic("The fixture could not come to the front, so only refusals were checked");
  }
  assert.deepEqual([state.webWindow, state.focusedText], [false, "plain"]);
  assert.ok(state.focusedId);
  focusedId = state.focusedId;
  assert.deepEqual(await type("sample", { focusedId: "other" }), { ok: false, errorCode: "WINDOW_MISMATCH" });
  assert.equal(await tell("read-open"), "text ");
  assert.deepEqual(await type("Olá, sample 😀"), { ok: true, app: APP });
  let shown = "";
  // The window reads its keys a moment after they are sent.
  for (let i = 0; i < 40 && shown !== "text Olá, sample 😀"; i++) {
    shown = await tell("read-open");
    await delay(25);
  }
  assert.equal(shown, "text Olá, sample 😀");
  await tell("focus-other");
  assert.deepEqual(await type("sample"), { ok: false, errorCode: "WINDOW_MISMATCH" });
  assert.equal(await tell("read-other"), "text fixture-value");
  await tell("focus-secret");
  assert.deepEqual(await type("sample"), { ok: false, errorCode: "SECURE_FIELD" });
  assert.equal(await tell("read-secret"), "text fixture-value");
});

test("Windows click inspection names the control that would be clicked and never a password field's contents", { timeout: 120_000 }, async (t) => {
  if (!windowsCompiler()) return t.skip("Needs Windows with the .NET Framework compiler");
  const fixture = await setup(t);
  const { bridge, target, tell } = fixture;
  assert.deepEqual(await bridge.inspectLiveWindow(target), { ok: false, errorCode: "INDICATOR_NOT_VISIBLE" });
  await bridge.setOverlayState(PILL);
  await bridge.setEscapeWatch(true);
  await tell("front");

  const send = await waitForLiveReady(() => fixture.inspectAt("point-send"), ["CAPTURE_TIMEOUT", "CAPTURE_BUSY"]);
  assert.ok(send.ok, JSON.stringify(send));
  assert.deepEqual([send.role, send.label, send.isButtonLike, send.isSecure, send.app], ["AXButton", "Send", true, false, APP]);
  const cmd = desktopCommand(["--headed", "mouse-click", "--window-id", target.windowId, "--rel-xy", "0.5,0.5"], "win32");
  const decide = (inspection: typeof send) => evaluateDesktopCommit({
    cmd, inspection, hostPlatform: "win32", target: { app: APP, windowId: target.windowId },
  }).outcome;
  assert.equal(decide(send), "confirm");

  const secret = await fixture.inspectAt("point-secret");
  assert.ok(secret.ok, JSON.stringify(secret));
  assert.deepEqual([secret.label, secret.isSecure], ["Password", true]);
  assert.equal(decide(secret), "refuse");
  assert.doesNotMatch(JSON.stringify([send, secret]), /fixture-value/);

  await tell("cover");
  assert.deepEqual(await bridge.inspectLiveWindow({ ...target, x: 0, y: 0 }), { ok: false, errorCode: "WINDOW_MISMATCH" });
  await tell("uncover");
  assert.deepEqual(await bridge.inspectLiveWindow({ ...target, apps: ["other"] }), { ok: false, errorCode: "WINDOW_MISMATCH" });
});
