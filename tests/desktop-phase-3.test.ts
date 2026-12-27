// Phase 3 verification: broker-only macOS fast input helper (`unswitch-input`), Seatbelt confinement,
// packaged-build integrity checks, short action batches (`desktop_act_batch`), per-action live rechecks,
// physical vs synthetic input separation, step-budget accounting, mid-drag release, and cross-platform fallback.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import type { CommitElementInspection } from "../server/broker/desktop-commit-gate.ts";
import {
  executeDesktopBatch,
  MAX_DESKTOP_BATCH_ACTIONS,
  parseBatchAction,
  parseDesktopBatchRequest,
} from "../server/broker/desktop-batch.ts";
import { BrokerDesktopInputHelper, type DesktopInputHelperClient, type VerifyWindowResult } from "../server/broker/desktop-input-helper.ts";
import { verifySnapshotIdentity } from "../server/broker/desktop-inventory.ts";
import { confirmResultTarget } from "../server/desktop/agent-desktop-parse.ts";
import { LIVE_TARGET_NOTICES } from "../server/desktop/window-title.ts";
import { captureRedactedWindow } from "../plugins/fastforward/desktop-review.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { sanitizeSpawnProfile, SpawnRefusedError } from "../server/broker/spawn-policy.ts";
import { inputHelperBinary, observerBinary } from "../server/desktop/mac-helper-binary.ts";
import { verifyDigestFile } from "../server/security/sealed-binary.ts";
import {
  ALL_MAC_PROFILES,
  buildDesktopInputMacProfile,
  wrapDesktopInputCommand,
} from "../server/security/process-sandbox.ts";
import { attachJsonLineReader } from "../server/workers/framing.mjs";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { DEFAULT_FASTFORWARD_SETTINGS, setHostCapabilities } from "../plugins/fastforward/settings.ts";
import type { PluginContext } from "../server/core/plugins.ts";
import { envName } from "../shared/brand.ts";
import type { HostPlatform } from "../shared/host-platform.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

process.env.NODE_ENV = "test";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeHelper(overrides: Partial<DesktopInputHelperClient> = {}): DesktopInputHelperClient & {
  calls: { op: string; payload?: unknown }[];
  cancelCount: number;
  stopCount: number;
} {
  const calls: { op: string; payload?: unknown }[] = [];
  const baseWindow: VerifyWindowResult = {
    ok: true,
    windowId: "4201",
    pid: 5510,
    app: "Microsoft Excel",
    bundleId: "com.microsoft.Excel",
    title: "Budget.xlsx",
    focused: true,
    secureInput: false,
    dialogCount: 0,
    bounds: { x: 100, y: 100, width: 1000, height: 700 },
  };
  const helper: DesktopInputHelperClient & {
    calls: { op: string; payload?: unknown }[];
    cancelCount: number;
    stopCount: number;
  } = {
    available: true,
    calls,
    cancelCount: 0,
    stopCount: 0,
    async listApps() {
      calls.push({ op: "listApps" });
      return {
        apps: [{ pid: 5510, name: "Microsoft Excel", bundle_id: "com.microsoft.Excel", policy: 0 }],
        frontmost_pid: 5510,
        layer0_pids: [5510],
        all_layer0_pids: [5510],
        window_owners: { "4201": 5510 },
        window_bounds: { "4201": baseWindow.bounds },
      };
    },
    async listWindows(opts) {
      calls.push({ op: "listWindows", payload: opts });
      return {
        windows: [
          {
            id: "4201",
            pid: 5510,
            app: "Microsoft Excel",
            bundle_id: "com.microsoft.Excel",
            title: "Budget.xlsx",
            focused: true,
            is_focused: true,
            bounds: baseWindow.bounds,
          },
        ],
      };
    },
    async verifyWindow(windowId) {
      calls.push({ op: "verifyWindow", payload: windowId });
      return { ...baseWindow, windowId };
    },
    async inspectTarget(req) {
      calls.push({ op: "inspectTarget", payload: req });
      return {
        ok: true,
        role: "AXCell",
        label: "Cell B2",
        isButtonLike: false,
        isCanvasLike: true,
        isSecure: false,
        windowTitle: "Budget.xlsx",
        pid: req.pid,
      };
    },
    async mouseClick(req) {
      calls.push({ op: "mouseClick", payload: req });
      return true;
    },
    async hover(req) {
      calls.push({ op: "hover", payload: req });
      return true;
    },
    async drag(req) {
      calls.push({ op: "drag", payload: req });
      return true;
    },
    async mouseWheel(req) {
      calls.push({ op: "mouseWheel", payload: req });
      return true;
    },
    async press(req) {
      calls.push({ op: "press", payload: req });
      return true;
    },
    async focusWindow(req) {
      calls.push({ op: "focusWindow", payload: req });
      return true;
    },
    async cancelAndRelease() {
      helper.cancelCount++;
      calls.push({ op: "cancelAndRelease" });
    },
    async stop() {
      helper.stopCount++;
      calls.push({ op: "stop" });
    },
    ...overrides,
  };
  return helper;
}

async function setupAuthority(opts: {
  fullControl?: boolean;
  commitGate?: boolean;
  liveScope?: (chatId: string) => { sessionId: string; selectedApps: readonly string[]; paused: boolean } | undefined;
  inputHelper?: DesktopInputHelperClient;
  runFallbackCli?: (args: string[], signal: AbortSignal) => Promise<boolean>;
  readInventory?: (verb: "list-apps" | "list-windows") => Promise<Record<string, unknown>>;
  hostPlatform?: HostPlatform;
} = {}) {
  const dir = makeTempDir("unswitch-p3-auth-");
  const brokerPriv = path.join(dir, "broker-private");
  fs.mkdirSync(brokerPriv, { recursive: true });
  const signMac = (data: string) => createHmac("sha256", "p3-test-key").update(data).digest("hex");
  const host = new HostPermissions(brokerPriv, () => {}, async () => {}, async () => {}, signMac);
  await host.setCapabilities(
    {
      enabled: true,
      physical: true,
      readOnly: false,
      fullControl: opts.fullControl ?? true,
      commitGate: opts.commitGate ?? true,
      liveStreaming: Boolean(opts.liveScope),
      blocked: [],
    },
    undefined,
    false,
  );
  const authority = new DesktopAuthority(
    host,
    dir,
    opts.readInventory,
    undefined,
    undefined,
    () => undefined,
    undefined,
    () => true,
    undefined,
    {
      inputHelper: opts.inputHelper,
      runFallbackCli: opts.runFallbackCli,
      hostPlatform: opts.hostPlatform ?? (opts.inputHelper ? "darwin" : undefined),
    },
    opts.liveScope,
  );
  const scope = await authority.begin("chat_p3_test", new AbortController().signal, false, opts.liveScope?.("chat_p3_test")?.sessionId);
  return { dir, host, authority, scope, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("a window check that never answers ends with its step and stays visible to a stop meanwhile", { skip: process.platform !== "darwin", timeout: 15_000 }, async t => {
  const env = await setupAuthority({ fullControl: false });
  const binary = path.join(env.dir, "agent-desktop");
  fs.writeFileSync(binary, "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o700 });
  const previous = process.env.UNSWITCH_AGENT_DESKTOP_PATH;
  process.env.UNSWITCH_AGENT_DESKTOP_PATH = binary;
  t.after(() => {
    if (previous === undefined) delete process.env.UNSWITCH_AGENT_DESKTOP_PATH;
    else process.env.UNSWITCH_AGENT_DESKTOP_PATH = previous;
    env.cleanup();
  });
  // The first command of a conversation makes this folder.
  fs.mkdirSync(path.join(env.dir, "child-work", "ad-" + env.scope), { recursive: true, mode: 0o700 });
  const step = new AbortController();
  const batch = env.authority.runBatch({ scope: env.scope, windowId: "4201", app: "Reader", actions: [{ action: "click", x: 0.1, y: 0.1 }, { action: "click", x: 0.2, y: 0.2 }] }, step.signal);
  const early = await Promise.race([
    batch.then(() => "finished", (error: Error) => error.message),
    (async () => { while (!step.signal.aborted && !env.authority.preparationChildren().length) await new Promise(resolve => setTimeout(resolve, 5)); })(),
  ]);
  step.abort();
  assert.equal(early, undefined, "the check started and is still waiting");
  await assert.rejects(batch);
  assert.equal(env.authority.preparationChildren().length, 0);
});

test("Live Desktop broker can restore a selected unfocused workbook only if its owner and window still match", async () => {
  const live = { sessionId: "fixture_restore", selectedApps: ["Microsoft Excel"], paused: false };
  const base = makeFakeHelper();
  let changed: Partial<VerifyWindowResult> = {};
  const helper = makeFakeHelper({
    async listWindows() {
      return { windows: [{
        id: "4201", pid: 5510, app: "Microsoft Excel", bundle_id: "com.microsoft.Excel",
        title: "Budget.xlsx", focused: false, is_focused: false,
      }] };
    },
    async verifyWindow(id) {
      const win = await base.verifyWindow(id);
      assert.ok(win);
      return { ...win, focused: false, ...changed };
    },
  });
  const env = await setupAuthority({ liveScope: () => live, inputHelper: helper });
  const focus = () => env.authority.prepare({
    kind: "computer-use", desktopScope: env.scope, binaryPath: "/bin/true",
    args: ["--headed", "focus-window", "--window-id", "4201"], agentDesktopHome: env.dir, tmpDir: env.dir,
    env: { PATH: "/usr/bin:/bin", HOME: env.dir, TMPDIR: env.dir, AGENT_DESKTOP_HOME: env.dir },
  }, new AbortController().signal);
  try {
    for (changed of [{ pid: 999 }, { windowId: "999" }, { app: "Notes" }, { bundleId: "" }, { title: "Different.xlsx" }]) {
      await assert.rejects(focus());
    }
    changed = { dialogCount: 1 };
    await assert.rejects(focus());
    changed = {};
    const prep = await focus();
    try {
      assert.match(prep.immediateResult ?? "", /"ok":true/);
      assert.deepEqual(helper.calls.filter((c) => c.op === "focusWindow"), [
        { op: "focusWindow", payload: { pid: 5510, windowId: "4201" } },
      ]);
    } finally {
      prep.finish();
    }
  } finally {
    env.cleanup();
  }
});

test("Live Desktop broker stops single native keyboard and pointer input while a dialog is open", async () => {
  const live = { sessionId: "fixture_modal", selectedApps: ["Microsoft Excel"], paused: false };
  const base = makeFakeHelper();
  const helper = makeFakeHelper({
    async verifyWindow(id) {
      const win = await base.verifyWindow(id);
      assert.ok(win);
      return { ...win, dialogCount: 1 };
    },
  });
  const env = await setupAuthority({ liveScope: () => live, inputHelper: helper });
  try {
    for (const args of [
      ["press", "tab", "--window-id", "4201"],
      ["--headed", "hover", "--window-id", "4201", "--rel-xy", "0.4,0.3"],
    ]) {
      await assert.rejects(env.authority.prepare({
        kind: "computer-use", desktopScope: env.scope, binaryPath: "/bin/true", args,
        agentDesktopHome: env.dir, tmpDir: env.dir,
        env: { PATH: "/usr/bin:/bin", HOME: env.dir, TMPDIR: env.dir, AGENT_DESKTOP_HOME: env.dir },
      }, new AbortController().signal), new RegExp(LIVE_TARGET_NOTICES.dialog));
    }
    assert.equal(base.calls.filter((c) => c.op === "verifyWindow").length, 2);
    assert.equal(helper.calls.some((c) => c.op === "press" || c.op === "hover"), false);
  } finally {
    env.cleanup();
  }
});

test("Live Desktop requires Full control and never inherits authority across sessions or a downgrade", async (t) => {
  let live = { sessionId: "fixture_once", selectedApps: ["Microsoft Excel"], paused: false };
  let title = "Budget.xlsx";
  const base = makeFakeHelper();
  const helper = makeFakeHelper({
    async listWindows() {
      return { windows: [{
        id: "4201", pid: 5510, app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", title,
        focused: true, is_focused: true, bounds: { x: 100, y: 100, width: 1000, height: 700 },
      }] };
    },
    async verifyWindow(id) {
      const win = await base.verifyWindow(id);
      assert.ok(win);
      return { ...win, title };
    },
  });
  const env = await setupAuthority({ fullControl: true, liveScope: () => live, inputHelper: helper });
  const prompts: string[] = [];
  t.mock.method(env.host, "confirmDesktop", async (message: string) => { prompts.push(message); });
  const signal = new AbortController().signal;
  const prepare = async (scope: string, args: string[]) => {
    const prep = await env.authority.prepare({
      kind: "computer-use", desktopScope: scope, binaryPath: "/bin/true", args,
      agentDesktopHome: env.dir, tmpDir: env.dir,
      env: { PATH: "/usr/bin:/bin", HOME: env.dir, TMPDIR: env.dir, AGENT_DESKTOP_HOME: env.dir },
    }, signal);
    prep.finish();
    return prep;
  };
  const step = { action: "press", keys: "tab" };
  try {
    for (title of ["Budget.xlsx", "Budget.xlsx — Edited", "Plan.xlsx"]) {
      await prepare(env.scope, ["press", "tab", "--window-id", "4201"]);
      await prepare(env.scope, ["--headed", "hover", "--window-id", "4201", "--rel-xy", "0.4,0.3"]);
      const batch = await env.authority.runBatch({ scope: env.scope, windowId: "4201", app: "Microsoft Excel", actions: [step, step] }, signal);
      assert.equal(batch.stoppedReason, "completed");
    }
    await assert.rejects(env.authority.begin("chat_p3_test", signal), "a chat ID cannot authorize a Live scope");
    const renewed = await env.authority.begin("chat_p3_test", signal, false, live.sessionId);
    await prepare(renewed, ["press", "tab", "--window-id", "4201"]);
    assert.deepEqual(prompts, []);

    live = { sessionId: "fixture_twice", selectedApps: ["Microsoft Excel"], paused: false };
    await assert.rejects(prepare(renewed, ["press", "tab", "--window-id", "4201"]), "access never carries over to a new session");
    const next = await env.authority.begin("chat_p3_test", signal, false, live.sessionId);
    assert.equal(prompts.length, 0, "the owner already consented before starting Live");
    live = { ...live, paused: true };
    await assert.rejects(env.authority.begin("chat_p3_test", signal, false, live.sessionId));
    assert.equal(prompts.length, 0, "a paused session is refused, not asked about");
    live = { ...live, paused: false };
    await env.host.setCapabilities({ fullControl: false });
    assert.equal(env.host.desktopPolicy.liveStreaming, false);
    await assert.rejects(prepare(next, ["press", "tab", "--window-id", "4201"]));
    await assert.rejects(env.authority.begin("chat_p3_test", signal, false, live.sessionId));
    await assert.rejects(env.host.setCapabilities({ liveStreaming: true }), /Full control/);
    await env.host.setCapabilities({ fullControl: true });
    assert.equal(env.host.desktopPolicy.liveStreaming, false, "changing back requires a fresh opt-in");
  } finally {
    env.cleanup();
  }
});

test("Live Desktop reports a window's state only for a selected, unblocked window that stays the same", async () => {
  const live = { sessionId: "fixture_state", selectedApps: ["Microsoft Excel"], paused: false };
  const base = makeFakeHelper();
  let first: Partial<VerifyWindowResult> = {};
  let second: Partial<VerifyWindowResult> | undefined;
  let checks = 0;
  const inspected: unknown[] = [];
  const helper = makeFakeHelper({
    async verifyWindow(id) {
      const win = await base.verifyWindow(id);
      assert.ok(win);
      return { ...win, ...(++checks % 2 === 0 && second ? second : first) };
    },
    async inspectTarget(req) {
      inspected.push(req);
      return { ok: true, focusedRole: "AXTextField", focusedLabel: "Name Box" };
    },
  });
  const env = await setupAuthority({ liveScope: () => live, inputHelper: helper });
  const read = (windowId: unknown = "4201", scope: unknown = env.scope) => {
    checks = 0;
    return env.authority.liveActionState({ scope, windowId }, new AbortController().signal);
  };
  try {
    assert.deepEqual(await read(), {
      title: "Budget.xlsx", focused: true, dialogOpen: false, passwordFocused: false, field: { role: "AXTextField", label: "Name Box" },
    });
    second = { title: "Other.xlsx" };
    assert.deepEqual(await read(), { title: "Other.xlsx", focused: true, dialogOpen: false, passwordFocused: false });
    second = undefined;
    const inspections = inspected.length;
    first = { secureInput: true };
    assert.deepEqual(await read(), { title: "Budget.xlsx", focused: true, dialogOpen: false, passwordFocused: true });
    first = { focused: false, dialogCount: 1 };
    assert.deepEqual(await read(), { title: "Budget.xlsx", focused: false, dialogOpen: true, passwordFocused: false });
    assert.equal(inspected.length, inspections, "focus is not read during Secure Input or for a window behind another");
    for (first of [{ app: "Notes" }, { app: "Terminal", bundleId: "com.apple.Terminal" }, { title: "Unswitch" }, { title: "" }, { ok: false }]) {
      assert.equal(await read(), null, JSON.stringify(first));
    }
    first = {};
    assert.equal(await read("4201; rm"), null);
    assert.equal(await read("4201", "not-a-scope"), null);
    live.paused = true;
    await assert.rejects(read());
    assert.equal(helper.calls.length, 0, "reading state never sends input");
  } finally {
    env.cleanup();
  }
});

test("Live Desktop distinguishes missing controls from blocked clicks and only sends verified Excel selections", async (t) => {
  const live = { sessionId: "fixture_cells", selectedApps: ["Microsoft Excel"], paused: false };
  let hit: Partial<CommitElementInspection> = {};
  const base = makeFakeHelper();
  const helper = makeFakeHelper({
    async inspectTarget(req) {
      return { ...await base.inspectTarget(req), ok: true, ...hit };
    },
  });
  const env = await setupAuthority({ liveScope: () => live, inputHelper: helper });
  t.after(env.cleanup);
  const signal = new AbortController().signal;
  const single = async () => {
    const prep = await env.authority.prepare({
      kind: "computer-use", desktopScope: env.scope, binaryPath: "/bin/true",
      args: ["--headed", "mouse-click", "--window-id", "4201", "--rel-xy", "0.5,0.5", "--modifiers", "cmd"],
      agentDesktopHome: env.dir, tmpDir: env.dir,
      env: { PATH: "/usr/bin:/bin", HOME: env.dir, TMPDIR: env.dir, AGENT_DESKTOP_HOME: env.dir },
    }, signal);
    prep.finish();
    assert.ok(prep.immediateResult);
    return JSON.parse(prep.immediateResult);
  };
  const click = { action: "click", x: 0.5, y: 0.5, modifiers: ["cmd"] };
  const batch = () => env.authority.runBatch({
    scope: env.scope, windowId: "4201", app: "Microsoft Excel", actions: [click, click],
  }, signal);
  for (const [control, code, reason] of [
    [{ role: "", label: "" }, "LIVE_CONTROL_UNVERIFIED", "control_unverified"],
    [{ role: "AXUnknown" }, "LIVE_CONTROL_UNVERIFIED", "control_unverified"],
    [{ role: "element" }, "LIVE_CONTROL_UNVERIFIED", "control_unverified"],
    [{ role: "AXButton", label: "" }, "LIVE_COMMIT_BLOCKED", "commit_action"],
    [{ role: "", label: "", isButtonLike: true }, "LIVE_COMMIT_BLOCKED", "commit_action"],
    [{ role: "AXUnknown", label: "Send" }, "LIVE_COMMIT_BLOCKED", "commit_action"],
    [{ role: "AXTextField", isSecure: true }, "BLOCKED_ACTION", "target_blocked"],
  ] as const) {
    hit = control;
    assert.equal((await single()).error.code, code);
    const stopped = await batch();
    assert.equal(stopped.stoppedReason, reason);
    assert.equal(stopped.completed.length, 0);
    assert.equal(stopped.notRun.length, 2);
    assert.doesNotMatch(stopped.stoppedMessage ?? "", /individually|desktop_click|desktop_press/);
  }
  for (const invalidWindow of [{ ok: false }, { role: "", pid: 991 }, { role: "", windowTitle: "Another.xlsx" }]) {
    hit = invalidWindow;
    assert.equal((await batch()).stoppedReason, "target_blocked");
  }
  assert.equal(helper.calls.some(c => c.op === "mouseClick"), false);
  hit = { role: "AXCell", label: "" };
  assert.equal((await single()).ok, true);
  assert.equal((await batch()).completed.length, 2);
  assert.deepEqual(helper.calls.filter(c => c.op === "mouseClick").map(c => c.payload),
    Array.from({ length: 3 }, () => ({ x: 600, y: 450, button: "left", count: 1, modifiers: ["cmd"] })));
});

test("Live Desktop broker validates selected apps, batch shape and navigation keys before any input", async () => {
  const live = { sessionId: "fixture_session", selectedApps: ["Microsoft Excel"], paused: false, allowCommits: true };
  const base = makeFakeHelper();
  let inspectOverride: CommitElementInspection | undefined;
  const helper = makeFakeHelper({
    async inspectTarget(req) {
      if (inspectOverride) return { ...(await base.inspectTarget(req)), ...inspectOverride };
      return base.inspectTarget(req);
    },
  });
  const env = await setupAuthority({ liveScope: () => live, inputHelper: helper });
  const signal = new AbortController().signal;
  const run = (actions: unknown[], app = "Microsoft Excel") =>
    env.authority.runBatch({ scope: env.scope, windowId: "4201", app, actions }, signal);
  const click = { action: "click", x: 0.4, y: 0.2 };
  const cmdClick = { action: "click", x: 0.5, y: 0.2, modifiers: ["cmd"] };
  try {
    for (const step of [
      { ...click, action: "double_click", modifiers: ["cmd"] },
      { ...click, action: "triple_click" },
      { action: "scroll", amount: 11, direction: "down" },
      ...["cmd+c", "a", "return", "space", "delete", "shift+tab"].map((keys) => ({ action: "press", keys })),
    ]) await assert.rejects(run([click, step]));
    await assert.rejects(run([]));
    await assert.rejects(run(Array.from({ length: 26 }, () => cmdClick)));
    await assert.rejects(run([click, click], "Notes"));
    await assert.rejects(env.authority.runBatch({ scope: env.scope, windowId: "4201", actions: [click, click] }, signal));
    assert.equal(helper.calls.length, 0);

    // macOS may report an empty hit as a canvas. It must not count as a verified grid cell.
    for (const role of ["", "AXUnknown", "AXButton"]) {
      inspectOverride = { ok: true, role, label: "", isCanvasLike: true };
      assert.equal((await run([click])).completed.length, 0);
      assert.equal((await run([{ action: "drag", x: 0.2, y: 0.2, to_x: 0.6, to_y: 0.5 }])).completed.length, 0);
    }
    assert.equal(helper.calls.some(({ op }) => op === "mouseClick" || op === "drag"), false);
    // Excel multi-cell selection: 1..25 actions including Cmd+click and drag on canvas grid cells.
    inspectOverride = { ok: true, role: "AXCell", label: "", isCanvasLike: true, isSecure: false, pid: 5510, windowTitle: "Budget.xlsx" };
    const single = await run([click]);
    assert.equal(single.stoppedReason, "completed");
    const multi = await run([click, ...Array.from({ length: 24 }, () => cmdClick)]);
    assert.equal(multi.completed.length, 25);
    assert.equal(multi.stoppedReason, "completed");
    const mixed = await run([
      click, cmdClick, { action: "drag", x: 0.2, y: 0.2, to_x: 0.6, to_y: 0.5 },
      { action: "double_click", x: 0.3, y: 0.3 }, { action: "right_click", x: 0.3, y: 0.3 },
      { action: "press", keys: "tab" }, { action: "scroll", direction: "down" }, { action: "hover", x: 0.1, y: 0.4 },
    ]);
    assert.equal(mixed.completed.length, 8);
    assert.equal(mixed.stoppedReason, "completed");

    // Live drag still fails closed on secure fields and stops on destructive targets.
    inspectOverride = { ok: true, role: "AXTextField", isSecure: true, pid: 5510, windowTitle: "Budget.xlsx" };
    const secureDrag = await run([{ action: "drag", x: 0.2, y: 0.2, to_x: 0.6, to_y: 0.5 }]);
    assert.equal(secureDrag.stoppedReason, "target_blocked");
    inspectOverride = { ok: true, role: "AXButton", label: "Delete", isSecure: false, pid: 5510, windowTitle: "Budget.xlsx" };
    const destructiveDrag = await run([{ action: "drag", x: 0.2, y: 0.2, to_x: 0.6, to_y: 0.5 }]);
    assert.equal(destructiveDrag.stoppedReason, "commit_action");
    assert.doesNotMatch(destructiveDrag.stoppedMessage ?? "", /individually|desktop_click|desktop_press/);

    // Single-action Live drag also works on Excel canvas and refuses secure/destructive targets.
    const singleDrag = () => env.authority.prepare({
      kind: "computer-use", desktopScope: env.scope, binaryPath: "/bin/true",
      args: ["--headed", "drag", "--window-id", "4201", "--from-rel-xy", "0.2,0.2", "--to-rel-xy", "0.6,0.5"],
      agentDesktopHome: env.dir, tmpDir: env.dir,
      env: { PATH: "/usr/bin:/bin", HOME: env.dir, TMPDIR: env.dir, AGENT_DESKTOP_HOME: env.dir },
    }, signal);
    inspectOverride = { ok: true, role: "AXCell", label: "", isCanvasLike: true, isSecure: false, pid: 5510, windowTitle: "Budget.xlsx" };
    const okDrag = await singleDrag();
    try {
      assert.match(okDrag.immediateResult ?? "", /"ok":true/);
    } finally {
      okDrag.finish();
    }
    for (const control of [{ role: "AXTextField", isSecure: true }, { role: "AXButton", label: "" }, { role: "", isCanvasLike: true }]) {
      inspectOverride = { ok: true, ...control };
      const blockedDrag = await singleDrag();
      try {
        assert.match(blockedDrag.immediateResult ?? "", /BLOCKED_ACTION/);
      } finally {
        blockedDrag.finish();
      }
    }
  } finally {
    env.cleanup();
  }
});

test("Live Desktop broker never retries uncertain native input and stops on scope, dialog or target changes", async () => {
  for (const change of ["helper", "input", "dialog", "move", "app", "secure", "pause", "replace", "cancel", "commit", "physical", "voice"]) {
    let live = { sessionId: "fixture_session", selectedApps: ["Microsoft Excel"], paused: false };
    let windowChecks = 0;
    const base = makeFakeHelper();
    const helper = makeFakeHelper({
      async verifyWindow(id) {
        const win = await base.verifyWindow(id);
        assert.ok(win);
        if (++windowChecks < 2) return win;
        if (change === "helper") return null;
        if (change === "dialog") return { ...win, dialogCount: 1 };
        if (change === "move") return { ...win, bounds: { ...win.bounds!, x: 5 } };
        if (change === "app") return { ...win, app: "Notes" };
        if (change === "secure") return { ...win, secureInput: true };
        return win;
      },
      async inspectTarget(req) {
        if (change === "pause") live.paused = true;
        if (change === "cancel") abort.abort();
        if (change === "physical") env.authority.notePhysicalUserInput();
        if (change === "voice") env.authority.setVoiceHold("chat_p3_test", true);
        if (change === "replace") live = { ...live, selectedApps: [...live.selectedApps] };
        if (change === "commit") return { ok: true, role: "AXButton", label: "Send", isButtonLike: true };
        return base.inspectTarget(req);
      },
      async mouseClick(req) {
        if (change === "input") return false;
        return base.mouseClick(req);
      },
    });
    const abort = new AbortController();
    const env = await setupAuthority({
      liveScope: () => live,
      inputHelper: helper,
      runFallbackCli: async () => assert.fail("Live must not replay input through an unchecked fallback"),
    });
    try {
      const stopped = await env.authority.runBatch({
        scope: env.scope, app: "Microsoft Excel", windowId: "4201",
        actions: [{ action: "press", keys: "down" }, { action: "click", x: 0.5, y: 0.5 }, { action: "press", keys: "tab" }],
      }, abort.signal);
      assert.equal(stopped.completed.length, 1, change);
      assert.equal(stopped.notRun.length, 2, change);
      assert.equal(stopped.ok, false, change);
      assert.equal(base.calls.some((c) => c.op === "mouseClick"), false, change);
      if (change === "commit") assert.equal(stopped.stoppedReason, "commit_action");
      if (change === "input") assert.equal(helper.cancelCount, 1);
    } finally {
      env.authority.setVoiceHold("chat_p3_test", false);
      env.cleanup();
    }
  }
});

test("Phase 3: runtime cannot request or spawn the broker-only desktop-input helper", () => {
  const ctx = {
    dataDir: process.env.UNSWITCH_DATA_DIR!,
    findClaude: () => undefined,
    findAgentDesktop: () => "/usr/local/bin/agent-desktop",
  };
  for (const kind of ["desktop-input", "unswitch-input", "input-helper", "fast-input"]) {
    assert.throws(
      () => sanitizeSpawnProfile({ kind, args: ["--ping"] }, ctx),
      SpawnRefusedError,
      `Runtime spawn kind "${kind}" must be refused`,
    );
  }
  assert.ok(ALL_MAC_PROFILES.includes("desktop-input"), "desktop-input must be registered in ALL_MAC_PROFILES");
  const profile = buildDesktopInputMacProfile({ dataDir: process.env.UNSWITCH_DATA_DIR!, binaryPath: process.execPath });
  assert.match(profile, /\(deny network\*\)/);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.match(profile, /com\.apple\.pasteboard\.1/);
  assert.match(profile, /com\.apple\.replayd/);
  assert.match(profile, /com\.apple\.SecurityServer/);
});

test("Phase 3: batch parser enforces <=25 actions and rejects commit keys, launches, switches, and bad coords", () => {
  const validScope = `${"a".repeat(64)}-00000000-0000-0000-0000-000000000001`;
  assert.equal(MAX_DESKTOP_BATCH_ACTIONS, 25);
  const tooMany = parseDesktopBatchRequest(
    {
      scope: validScope,
      windowId: "4201",
      actions: Array.from({ length: 26 }, () => ({ action: "click", x: 0.2, y: 0.2 })),
    },
    "darwin",
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.reason, /at most 25/);
  assert.equal(
    parseDesktopBatchRequest(
      {
        scope: validScope,
        windowId: "4201",
        actions: Array.from({ length: 25 }, () => ({ action: "click", x: 0.2, y: 0.2, modifiers: ["cmd"] })),
      },
      "darwin",
    ).ok,
    true,
  );
  for (const badKey of ["return", "enter", "space", "cmd+return", "ctrl+return", "cmd+q", "cmd+w"]) {
    const res = parseBatchAction({ action: "press", keys: badKey }, "darwin");
    assert.equal(res.ok, false, `Key "${badKey}" must be refused in batch`);
  }
  for (const badAction of ["launch", "open_app", "switch_to", "focus_window", "type"]) {
    const res = parseBatchAction({ action: badAction, app: "Safari" }, "darwin");
    assert.equal(res.ok, false, `Action "${badAction}" must be refused in batch`);
  }
  assert.equal(parseBatchAction({ action: "click", x: 1.2, y: 0.5 }, "darwin").ok, false);
  assert.equal(parseBatchAction({ action: "click", x: 0.3, y: 0.4, modifiers: ["cmd"] }, "darwin").ok, true);
  assert.equal(parseBatchAction({ action: "press", keys: "tab" }, "darwin").ok, true);
  assert.equal(parseBatchAction({ action: "press", keys: "cmd+c" }, "darwin").ok, true);
});

test("Phase 3: batch stops mid-batch on title change, dialog appearance, focus loss, secure input, physical user input, and commit action", async () => {
  // 1) Title changes before action #2
  {
    let verifyCount = 0;
    const helper = makeFakeHelper({
      async verifyWindow(wid) {
        verifyCount++;
        return {
          ok: true,
          windowId: wid,
          pid: 5510,
          app: "Microsoft Excel",
          bundleId: "com.microsoft.Excel",
          title: verifyCount === 1 ? "Budget.xlsx" : "Different Sheet.xlsx",
          focused: true,
          secureInput: false,
          dialogCount: 0,
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
        };
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [
            { action: "click", x: 0.2, y: 0.3 },
            { action: "click", x: 0.4, y: 0.3, modifiers: ["cmd"] },
            { action: "press", keys: "tab" },
          ],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "title_changed");
      assert.equal(res.completed.length, 1);
      assert.equal(res.notRun.length, 2);
      assert.equal(res.usedFastHelper, true);
    } finally {
      env.cleanup();
    }
  }

  // 2) Modal dialog / sheet appears before action #2
  {
    let verifyCount = 0;
    const helper = makeFakeHelper({
      async verifyWindow(wid) {
        verifyCount++;
        return {
          ok: true,
          windowId: wid,
          pid: 5510,
          app: "Microsoft Excel",
          bundleId: "com.microsoft.Excel",
          title: "Budget.xlsx",
          focused: true,
          secureInput: false,
          dialogCount: verifyCount === 1 ? 0 : 1,
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
        };
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [
            { action: "click", x: 0.2, y: 0.3 },
            { action: "click", x: 0.4, y: 0.3 },
          ],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "dialog_appeared");
      assert.equal(res.completed.length, 1);
      assert.equal(res.notRun.length, 1);
    } finally {
      env.cleanup();
    }
  }

  // 3) Physical user input vs synthetic input mid-batch
  {
    const envHolder: { authority?: DesktopAuthority } = {};
    const helper = makeFakeHelper({
      async mouseClick(req) {
        // First click finishes; then physical user touches mouse/keyboard before click #2!
        envHolder.authority?.notePhysicalUserInput();
        return Boolean(req);
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    envHolder.authority = env.authority;
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [
            { action: "click", x: 0.2, y: 0.3 },
            { action: "click", x: 0.4, y: 0.3 },
          ],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "user_input");
      assert.equal(res.completed.length, 1);
      assert.equal(res.notRun.length, 1);
    } finally {
      env.cleanup();
    }
  }

  // 4) Secure Input turns on mid-batch
  {
    let verifyCount = 0;
    const helper = makeFakeHelper({
      async verifyWindow(wid) {
        verifyCount++;
        return {
          ok: true,
          windowId: wid,
          pid: 5510,
          app: "Microsoft Excel",
          bundleId: "com.microsoft.Excel",
          title: "Budget.xlsx",
          focused: true,
          secureInput: verifyCount >= 2,
          dialogCount: 0,
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
        };
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [
            { action: "hover", x: 0.2, y: 0.3 },
            { action: "click", x: 0.4, y: 0.3 },
          ],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "secure_input");
      assert.equal(res.completed.length, 1);
      assert.equal(res.notRun.length, 1);
    } finally {
      env.cleanup();
    }
  }

  // 5) Commit action ("Send") detected on action #2 -> stopped, NEVER executed
  {
    let inspectCount = 0;
    const helper = makeFakeHelper({
      async inspectTarget(req) {
        inspectCount++;
        if (inspectCount === 2) {
          return {
            ok: true,
            role: "AXButton",
            label: "Send",
            isButtonLike: true,
            isCanvasLike: false,
            isSecure: false,
            windowTitle: "Budget.xlsx",
            pid: req.pid,
          };
        }
        return {
          ok: true,
          role: "AXCell",
          label: "B2",
          isButtonLike: false,
          isCanvasLike: true,
          isSecure: false,
          windowTitle: "Budget.xlsx",
          pid: req.pid,
        };
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [
            { action: "click", x: 0.2, y: 0.3 },
            { action: "click", x: 0.8, y: 0.9 },
          ],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "commit_action");
      assert.equal(res.completed.length, 1);
      assert.equal(res.notRun.length, 1);
    } finally {
      env.cleanup();
    }
  }
});

test("Phase 3: Escape/abort mid-drag releases held inputs, and helper crash falls back cleanly", async () => {
  // 1) Abort mid-drag invokes cancelAndRelease
  {
    const abortCtrl = new AbortController();
    const helper = makeFakeHelper({
      async drag(_req, sig) {
        return await new Promise<boolean>((resolve) => {
          const onAbort = () => resolve(false);
          sig?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            void env.authority.abortAndReleaseInputs();
            abortCtrl.abort();
          }, 15);
        });
      },
    });
    const env = await setupAuthority({ inputHelper: helper });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [{ action: "drag", x: 0.2, y: 0.2, to_x: 0.6, to_y: 0.6 }],
        },
        abortCtrl.signal,
      );
      assert.equal(res.ok, false);
      assert.equal(res.stoppedReason, "aborted");
      assert.ok(helper.cancelCount >= 1, "abortAndReleaseInputs must release held drag buttons/modifiers");
    } finally {
      env.cleanup();
    }
  }

  // 2) Helper crash before click falls back cleanly to verified agent-desktop CLI
  {
    const fallbackCalls: string[][] = [];
    const helper = makeFakeHelper({
      async mouseClick() {
        return false; // simulate helper crash on dispatch
      },
    });
    const env = await setupAuthority({
      inputHelper: helper,
      readInventory: async (verb) =>
        verb === "list-apps"
          ? { apps: [{ pid: 5510, name: "Microsoft Excel", bundle_id: "com.microsoft.Excel", policy: 0 }] }
          : {
              windows: [
                {
                  id: "4201",
                  pid: 5510,
                  app: "Microsoft Excel",
                  bundle_id: "com.microsoft.Excel",
                  title: "Budget.xlsx",
                  focused: true,
                  is_focused: true,
                  bounds: { x: 100, y: 100, width: 1000, height: 700 },
                },
              ],
            },
      runFallbackCli: async (args) => {
        fallbackCalls.push(args);
        return true;
      },
    });
    try {
      const res = await env.authority.runBatch(
        {
          scope: env.scope,
          windowId: "4201",
          actions: [{ action: "click", x: 0.5, y: 0.5 }],
        },
        new AbortController().signal,
      );
      assert.equal(res.ok, true);
      assert.equal(res.completed.length, 1);
      assert.equal(fallbackCalls.length, 1);
      assert.equal(fallbackCalls[0]?.[1], "mouse-click");
    } finally {
      env.cleanup();
    }
  }
});

test("Phase 3: cross-platform Windows/Linux batch path fails closed on uninspected coordinate clicks and runs safe scroll/key batches", async () => {
  const ran: string[][] = [];
  const baseWin: VerifyWindowResult = {
    ok: true,
    windowId: "win-101",
    pid: 101,
    app: "LibreOffice Calc",
    bundleId: "libreoffice-calc",
    title: "Sheet1",
    focused: true,
    secureInput: false,
    dialogCount: 0,
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
  };
  const sharedDeps = {
    hostPlatform: "linux" as const,
    blockedApps: [] as string[],
    ownPorts: [31415],
    hasSelfSiblingApp: () => false,
    validateScope: () => undefined,
    getPhysicalInputSeq: () => 0,
    isVoiceHeld: () => false,
    waitWhileVoiceHeld: async () => undefined,
    verifyWindowFallback: async () => baseWin,
    inspectTargetFallback: async () => ({ ok: false, errorCode: "UNSUPPORTED_PLATFORM" }),
    runFallbackCli: async (args: string[]) => {
      ran.push(args);
      return true;
    },
    signal: new AbortController().signal,
  };

  // Safe scroll + navigation key batch runs cleanly on Linux/Windows
  const safeRes = await executeDesktopBatch({
    ...sharedDeps,
    req: {
      scope: "a1b2c3d4e5f6a1b2-00000000-0000-0000-0000-000000000001",
      windowId: "win-101",
      actions: [
        { action: "scroll", x: 0.5, y: 0.5, direction: "down", amount: 5 },
        { action: "press", keys: "tab" },
      ],
    },
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.completed.length, 2);
  assert.equal(ran.length, 2);

  // Coordinate click fails closed on Linux/Windows under commitGate (never silently clicks uninspected coords!)
  const clickRes = await executeDesktopBatch({
    ...sharedDeps,
    req: {
      scope: "a1b2c3d4e5f6a1b2-00000000-0000-0000-0000-000000000001",
      windowId: "win-101",
      actions: [{ action: "click", x: 0.5, y: 0.5 }],
    },
  });
  assert.equal(clickRes.ok, false);
  assert.equal(clickRes.stoppedReason, "commit_action");
  assert.equal(clickRes.completed.length, 0);
});

test("Phase 3: desktop_act_batch counts every sub-action against turn step budget, attaches one screenshot, and suppresses cursor-overlay keepalive", async (t) => {
  const brokerDir = makeTempDir("unswitch-p3-tool-");
  const harness = startTestBroker({ dataDir: brokerDir, simulateDesktopEscape: true, confirmHostPermission: async () => undefined });
  t.after(() => {
    harness.close();
    fs.rmSync(brokerDir, { recursive: true, force: true });
  });
  await harness.client.call("permissions.capabilities", {
    desktop: { enabled: true, readOnly: false, fullControl: false, commitGate: true, physical: true, blocked: [] },
    paused: false,
  });
  const cursorCalls: string[][] = [];
  let batchCount = 0;
  let captureCount = 0;
  const sessions = new DesktopSessionManager({
    keepaliveMs: 20,
    suppressCursorKeepalive: true,
    locateBinary: () => "/fake/agent-desktop",
    brokerVerifiesTargets: false,
    runCommand: async (_bin, args) => {
      if (args[0] === "cursor-overlay") cursorCalls.push(args);
      if (args[0] === "session" && args[1] === "start") {
        return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: { session_id: "sess_1" }, rawStdout: "" };
      }
      if (args[0] === "list-windows") {
        return {
          ok: true,
          retrySafe: false,
          needsFreshSnapshot: false,
          data: {
            windows: [
              {
                id: "4201",
                app: "Microsoft Excel",
                bundle_id: "com.microsoft.Excel",
                title: "Budget.xlsx",
                focused: true,
                bounds: { x: 0, y: 0, width: 1000, height: 700 },
              },
            ],
          },
          rawStdout: "",
        };
      }
      return { ok: true, retrySafe: false, needsFreshSnapshot: false, data: {}, rawStdout: "" };
    },
    runBatch: async (params) => {
      batchCount++;
      return {
        ok: true,
        windowId: params.windowId,
        app: "Microsoft Excel",
        bundleId: "com.microsoft.Excel",
        windowTitle: "Budget.xlsx",
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        completed: params.actions.map((a, index) => ({ index, action: a.action, detail: a.action })),
        notRun: [],
        stoppedReason: "completed",
        usedFastHelper: true,
        timings: { totalMs: 18, avgStepMs: 6 },
      };
    },
  });

  const settingsStore: Record<string, unknown> = {
    computerUseEnabled: true,
    computerUseAccess: "full-control",
    fullControlCommitGate: true,
    allowPhysicalInput: true,
    paused: false,
  };
  setHostCapabilities({
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
    paused: false,
  });
  try {
  const pluginCtx: PluginContext = {
    userId: "local",
    locale: "en",
    getSetting: <T = unknown>(k: string) => settingsStore[k] as T | undefined,
    setSetting: () => undefined,
    notifyCatalogChanged: () => undefined,
  };
  const tools = desktopTools(pluginCtx, sessions, {
    nativeCaptureReady: () => true,
    postActionSettleMs: 0,
    captureRedacted: async () => {
      captureCount++;
      return {
        jpegBase64: Buffer.from("fake-jpeg").toString("base64"),
        app: "Microsoft Excel",
        bundleId: "com.microsoft.Excel",
        windowTitle: "Budget.xlsx",
        windowId: "4201",
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
        imageWidth: 1000,
        imageHeight: 700,
      };
    },
  });
  const listTool = tools.find((t) => t.name === "desktop_list_windows")!;
  const batchTool = tools.find((t) => t.name === "desktop_act_batch")!;
  assert.ok(batchTool, "desktop_act_batch must be registered");

  const toolCtx = {
    runIdentity: {},
    userId: "local",
    chatId: "chat_batch_budget",
    chatTitle: "Batch test",
    projectId: null,
    recordPrivate: () => undefined,
    model: { provider: "google", id: "gemini-4-hydrogen" },
    memoryAllowed: false,
    privateDataRead: false,
    externalUntrustedRead: false,
    privateSources: new Set<string>(),
    userRequestText: "",
    userPromptUrls: [],
    scheduled: false,
  };
  sessions.grantFullControlConsent("chat_batch_budget", "google/gemini-4-hydrogen");
  await listTool.run({}, toolCtx);

  const out = await batchTool.run(
    {
      window_id: "4201",
      actions: [
        { action: "click", x: 0.2, y: 0.2 },
        { action: "click", x: 0.3, y: 0.2, modifiers: ["cmd"] },
        { action: "click", x: 0.4, y: 0.2, modifiers: ["cmd"] },
      ],
    },
    toolCtx,
  );
  assert.equal(batchCount, 1);
  assert.equal(captureCount, 1, "Batch attaches exactly one redacted post-action screenshot");
  assert.equal(out.images?.length, 1);
  assert.equal(sessions.turnStepCount("chat_batch_budget"), 3, "Every sub-action counts against the turn budget");
  assert.equal(cursorCalls.length, 0, "cursor-overlay keepalive must stay suppressed when configured");

  // Parameter/lookup mistakes return retryable refusals, while blocked-app refusals remain non-retryable.
  const clickTool = tools.find((t) => t.name === "desktop_click")!;
  const badParamReview = clickTool.review!({ window_id: "4201" }, toolCtx);
  assert.equal(badParamReview.outcome, "refuse");
  if (badParamReview.outcome === "refuse") assert.equal(badParamReview.retryable, true);
  const unknownWinReview = clickTool.review!({ window_id: "w-unknown-999", x: 0.5, y: 0.5 }, toolCtx);
  assert.equal(unknownWinReview.outcome, "refuse");
  if (unknownWinReview.outcome === "refuse") assert.equal(unknownWinReview.retryable, true);
  const blockedAppReview = clickTool.review!({ app: "Terminal", x: 0.5, y: 0.5 }, toolCtx);
  assert.equal(blockedAppReview.outcome, "refuse");
  if (blockedAppReview.outcome === "refuse") assert.notEqual(blockedAppReview.retryable, true);

  // Push turn budget to 198 of 200 (Full Control ceiling) -> a 3-action batch must be refused upfront before running!
  for (let k = 0; k < 65; k++) {
    await batchTool.run(
      {
        window_id: "4201",
        actions: [
          { action: "hover", x: 0.2, y: 0.2 },
          { action: "hover", x: 0.3, y: 0.2 },
          { action: "hover", x: 0.4, y: 0.2 },
        ],
      },
      toolCtx,
    );
  }
  assert.equal(sessions.turnStepCount("chat_batch_budget"), 198);
  await assert.rejects(
    async () => {
      await batchTool.run(
        {
          window_id: "4201",
          actions: [
            { action: "hover", x: 0.2, y: 0.2 },
            { action: "hover", x: 0.3, y: 0.2 },
            { action: "hover", x: 0.4, y: 0.2 },
          ],
        },
        toolCtx,
      );
    },
    /safety ceiling/i,
  );
  await sessions.endRun("chat_batch_budget");
  } finally {
    setHostCapabilities();
  }
});

const realHelperDir = makeTempDir("unswitch-p3-bin-");
after(() => fs.rmSync(realHelperDir, { recursive: true, force: true }));
let realHelper: ReturnType<typeof inputHelperBinary.resolve> | undefined;
/** Compiling the Swift helper takes many seconds, so the tests that run it share one. */
const buildRealHelper = () => realHelper ??= inputHelperBinary.resolve(realHelperDir);

/** Compiles a small program that takes the place of a Swift helper and never touches the desktop. */
function buildStandIn(dir: string, source: string): string {
  const binary = path.join(dir, "stand-in-helper");
  execFileSync("/usr/bin/cc", ["-x", "c", "-", "-o", binary], { input: source });
  return binary;
}

/** Gives each request of the broker the same answer. */
function buildAnsweringHelper(dir: string, answer: Record<string, unknown>): string {
  const literal = JSON.stringify(JSON.stringify(answer).slice(1));
  return buildStandIn(dir, `#include <stdio.h>
      int main(void) {
        char line[4096], id[64];
        puts("{\\"event\\":\\"ready\\"}");
        fflush(stdout);
        while (fgets(line, sizeof line, stdin)) {
          if (sscanf(line, "{\\"id\\":\\"%63[^\\"]", id) != 1) continue;
          printf("{\\"reply\\":\\"%s\\",%s\\n", id, ${literal});
          fflush(stdout);
        }
        return 0;
      }`);
}

test("a stop ends the inspection of a click target at once", { skip: process.platform !== "darwin", timeout: 15_000 }, async (t) => {
  const env = await setupAuthority({
    readInventory: async (verb) => verb === "list-apps"
      ? { apps: [{ pid: 5510, name: "Reader", bundle_id: "test.reader", policy: 0 }] }
      : { windows: [{
          id: "4201", pid: 5510, app: "Reader", bundle_id: "test.reader", title: "Notes", focused: true, is_focused: true,
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
        }] },
    runFallbackCli: async () => assert.fail("No click may be sent"),
  });
  t.after(env.cleanup);
  const binary = buildStandIn(env.dir, "#include <unistd.h>\nint main(void) { return (int)sleep(60); }");
  t.mock.method(observerBinary, "resolve", async () => ({ path: binary }));
  // The first command of a conversation makes this folder.
  fs.mkdirSync(path.join(env.dir, "child-work", "ad-" + env.scope), { recursive: true, mode: 0o700 });
  const stop = new AbortController();
  let done = false;
  const batch = env.authority.runBatch(
    { scope: env.scope, windowId: "4201", app: "Reader", actions: [{ action: "click", x: 0.1, y: 0.1 }] },
    stop.signal,
  ).finally(() => { done = true; });
  while (!done && !env.authority.preparationChildren().length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(done, false, "a stop of the desktop can find the inspection while it runs");
  const stopped = performance.now();
  stop.abort();
  assert.equal((await batch).ok, false);
  assert.ok(performance.now() - stopped < 1_000, "the batch does not wait for the inspection's own time limit");
  assert.equal(env.authority.preparationChildren().length, 0);
});

test("an input helper that is stopped while it is being checked never starts", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = makeTempDir("unswitch-p3-stop-");
  let found!: (result: { path: string }) => void;
  const helper = new BrokerDesktopInputHelper(dir, () => new Promise((resolve) => { found = resolve; }));
  t.after(async () => {
    await helper.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const listed = helper.listApps();
  await helper.stop();
  found({ path: buildAnsweringHelper(dir, { ok: true, data: { apps: [] } }) });
  assert.equal(await listed, null);
  assert.equal(helper["child"], null);
  const next = helper.listApps();
  found({ path: path.join(dir, "stand-in-helper") });
  assert.deepEqual(await next, { apps: [] }, "the next request starts it");
});

test("a refused tab switch says why, while other refused requests fall back", { skip: process.platform !== "darwin" }, async (t) => {
  const dir = makeTempDir("unswitch-p3-tab-");
  const binary = buildAnsweringHelper(dir, { ok: false, data: { ok: false, selected: false, errorCode: "PHYSICAL_INPUT_REQUIRED" } });
  const helper = new BrokerDesktopInputHelper(dir, async () => ({ path: binary }));
  t.after(async () => {
    await helper.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual(
    await helper.selectBrowserTab({ pid: 5510, windowId: "w-4201", title: "Quarterly Notes", allowPhysical: false }),
    { ok: false, selected: false, errorCode: "PHYSICAL_INPUT_REQUIRED" },
  );
  assert.equal(await helper.verifyWindow("w-4201"), null);
  assert.equal(await helper.inspectTarget({ pid: 5510, windowId: "w-4201" }), null);
});

if (process.platform === "darwin") {
  test("Phase 3 (macOS): unswitch-input compiles, enforces sealed digest & packaged-app fail-closed check, and runs confined under Seatbelt", async () => {
    const dir = makeTempDir("unswitch-p3-run-");
    const appPathVar = envName("APP_PATH");
    const prevAppPath = process.env[appPathVar];
    try {
      const built = await buildRealHelper();
      assert.ok(built.path, built.error ?? "unswitch-input must compile cleanly");
      const binHashFile = `${built.path}.bin.sha256`;
      assert.equal(verifyDigestFile(built.path, binHashFile), true);

      // Tampering the sealed digest must fail verification immediately.
      const fakeDigest = path.join(dir, "tampered.sha256");
      fs.writeFileSync(fakeDigest, "0".repeat(64) + "\n", { mode: 0o600 });
      assert.equal(verifyDigestFile(built.path, fakeDigest), false);

      // Packaged-build fail-closed check: pointing UNSWITCH_APP_PATH at an unsigned/tampered bundle refuses to compile or run.
      const fakeBundle = path.join(dir, "Fake.app");
      fs.mkdirSync(path.join(fakeBundle, "Contents", "Resources", "runtime"), { recursive: true });
      fs.copyFileSync(built.path, path.join(fakeBundle, "Contents", "Resources", "runtime", "unswitch-input"));
      fs.writeFileSync(path.join(fakeBundle, "Contents", "Resources", "input-helper.sha256"), "0".repeat(64) + "\n");
      process.env[appPathVar] = fakeBundle;
      const bundledFail = await inputHelperBinary.resolve(path.join(dir, "unused"));
      assert.equal(bundledFail.path, null, "Tampered packaged bundle must fail closed");
      if (prevAppPath === undefined) delete process.env[appPathVar];
      else process.env[appPathVar] = prevAppPath;

      // Run `--ping` and `--release-inputs` inside the real macOS Seatbelt profile.
      const pingWrapped = wrapDesktopInputCommand(built.path, ["--ping"], { PATH: "/usr/bin:/bin", LANG: "C" }, { dataDir: dir });
      const pingRun = spawnSync(pingWrapped.command, pingWrapped.args, { env: pingWrapped.env, encoding: "utf8", timeout: 8_000 });
      assert.equal(pingRun.status, 0, pingRun.stderr);
      const pingJson = JSON.parse(pingRun.stdout.trim()) as { ok: boolean; tag: number };
      assert.equal(pingJson.ok, true);
      assert.equal(pingJson.tag, 0x554e_5357);

      const relWrapped = wrapDesktopInputCommand(built.path, ["--release-inputs"], { PATH: "/usr/bin:/bin", LANG: "C" }, { dataDir: dir });
      const relRun = spawnSync(relWrapped.command, relWrapped.args, { env: relWrapped.env, encoding: "utf8", timeout: 8_000 });
      assert.equal(relRun.status, 0, relRun.stderr);
      assert.equal(JSON.parse(relRun.stdout.trim()).released, true);

      // Start the persistent broker helper under Seatbelt and verify canonical `w-<id>` window IDs.
      const liveHelper = new BrokerDesktopInputHelper(dir, async () => ({ path: built.path }));
      try {
        const listed = await liveHelper.listWindows({});
        if (listed && Array.isArray(listed.windows)) {
          for (const win of listed.windows as Array<{ id?: unknown }>) {
            assert.match(String(win.id ?? ""), /^w-\d+$/, `list_windows must emit canonical macOS w-<id>, got ${String(win.id)}`);
          }
        }
      } finally {
        await liveHelper.stop();
      }

      // Verify the Seatbelt profile actually denies network, file writes, and broker vault reads at the kernel level.
      const vault = path.join(dir, "broker-private");
      fs.mkdirSync(vault, { recursive: true });
      const canary = path.join(vault, "canary");
      fs.writeFileSync(canary, "secret");
      const listener = net.createServer((s) => s.destroy());
      await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
      try {
        const port = (listener.address() as net.AddressInfo).port;
        const probeProfile = buildDesktopInputMacProfile({ dataDir: dir, binaryPath: process.execPath });
        const script = `const fs=require("node:fs"), net=require("node:net");
          const [canary, outPath, port] = process.argv.slice(1);
          function denied(fn){ try { fn(); return false } catch(e){ return e.code==="EPERM"||e.code==="EACCES" } }
          if (!denied(()=>fs.readFileSync(canary))) process.exit(2);
          if (!denied(()=>fs.writeFileSync(outPath, "x"))) process.exit(3);
          const s = net.connect(Number(port), "127.0.0.1");
          s.once("connect", ()=>process.exit(4));
          s.once("error", e=>process.exit(e.code==="EPERM"||e.code==="EACCES" ? 0 : 5));
        `;
        const probe = spawnSync(
          "/usr/bin/sandbox-exec",
          ["-p", probeProfile, process.execPath, "--disable-sigusr1", "-e", script, canary, path.join(os.tmpdir(), `p3-denied-${process.pid}`), String(port)],
          { encoding: "utf8", timeout: 8_000 },
        );
        assert.equal(probe.status, 0, `desktop-input Seatbelt must deny vault read, file write, and TCP connect: ${probe.stderr}`);
      } finally {
        listener.close();
      }
    } finally {
      if (prevAppPath === undefined) delete process.env[appPathVar];
      else process.env[appPathVar] = prevAppPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a stop also ends input that still waits behind a slower request", { skip: process.platform !== "darwin", timeout: 180_000 }, async (t) => {
  const dir = makeTempDir("unswitch-p3-queue-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const built = await buildRealHelper();
  assert.ok(built.path, built.error);
  const wrapped = wrapDesktopInputCommand(built.path, [], { PATH: "/usr/bin:/bin", LANG: "C" }, { dataDir: dir });
  const child = spawn(wrapped.command, wrapped.args, { env: wrapped.env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  // None of these requests names a real key, point, window or tab, so nothing reaches the desktop even if one runs.
  const input = [
    { op: "press", key: "no-such-key" }, { op: "mouse_click" }, { op: "hover" }, { op: "drag" }, { op: "mouse_wheel" },
    { op: "focus_window", pid: 0 }, { op: "select_browser_tab", pid: 0 },
  ];
  const requests = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `slow${i}`, op: "list_apps" })),
    ...input.map((request) => ({ id: request.op, ...request })),
    { id: "release", op: "release_inputs", forceAll: false },
    { id: "stop", op: "cancel" },
    { id: "later", op: "press", key: "no-such-key" },
  ];
  const replies = new Map<unknown, Record<string, unknown>>();
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => reject(new Error("The helper ended early.")));
    attachJsonLineReader(child.stdout, (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.event === "ready") child.stdin.write(requests.map((request) => JSON.stringify(request) + "\n").join(""));
      else replies.set(message.reply, message);
      if (replies.size === requests.length) resolve();
    });
  });
  assert.deepEqual(input.map(({ op }) => replies.get(op)?.error), input.map(() => "CANCELLED"));
  assert.equal(replies.get("slow19")?.ok, true, "reading goes on");
  assert.deepEqual(replies.get("release")?.data, { released: true }, "held buttons are always let go");
  assert.deepEqual(replies.get("later")?.data, { dispatched: false }, "input requested after the stop is looked at again");
});

test("Phase 3: windowId matching normalizes optional w- prefix and reports same-app window mismatch clearly", async () => {
  assert.equal(verifySnapshotIdentity({ app: "Microsoft Excel", window: { id: "w-4201" } }, "4201", "Microsoft Excel"), true);
  assert.equal(verifySnapshotIdentity({ app: "Microsoft Excel", window: { id: "4201" } }, "w-4201", "Microsoft Excel"), true);
  assert.equal(verifySnapshotIdentity({ app: "Microsoft Excel", window: { id: "w-9999" } }, "w-4201", "Microsoft Excel"), false);

  const confirmed = confirmResultTarget(
    { app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", window: { id: "w-4201", title: "Book1.xlsx" } },
    { app: "Microsoft Excel", bundleId: "com.microsoft.Excel", windowId: "4201", windowTitle: "Book1.xlsx" },
    { extraBlocked: [], ownPorts: [8787] },
  );
  assert.equal(confirmed.windowId, "w-4201");

  const sessions = new DesktopSessionManager({ locateBinary: () => "/fake/agent-desktop" });
  sessions.grantFullControlConsent("chat_win_norm");
  const settings = { ...DEFAULT_FASTFORWARD_SETTINGS, computerUseEnabled: true, computerUseAccess: "full-control" as const };
  const okShot = await captureRedactedWindow(
    sessions,
    {
      nativeCaptureReady: () => true,
      captureRedacted: async () => ({
        jpegBase64: Buffer.from("fake").toString("base64"),
        app: "Microsoft Excel",
        bundleId: "com.microsoft.Excel",
        windowTitle: "Book1.xlsx",
        windowId: "w-4201",
      }),
    },
    "chat_win_norm",
    settings,
    { app: "Microsoft Excel", bundleId: "com.microsoft.Excel", windowId: "4201", windowTitle: "Book1.xlsx" },
  );
  assert.equal(okShot.windowId, "w-4201");

  await assert.rejects(
    () =>
      captureRedactedWindow(
        sessions,
        {
          nativeCaptureReady: () => true,
          captureRedacted: async () => ({
            jpegBase64: Buffer.from("fake").toString("base64"),
            app: "Microsoft Excel",
            bundleId: "com.microsoft.Excel",
            windowTitle: "Other.xlsx",
            windowId: "w-9999",
          }),
        },
        "chat_win_norm",
        settings,
        { app: "Microsoft Excel", bundleId: "com.microsoft.Excel", windowId: "w-4201", windowTitle: "Book1.xlsx" },
      ),
    /A different Microsoft Excel window was captured instead of the requested window/,
  );
});
