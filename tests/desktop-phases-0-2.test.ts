import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { buildBenchmarkPageHtml, runFixtureBenchmark } from "../scripts/benchmark-desktop.ts";
import {
  DesktopSessionManager,
  MAX_DESKTOP_STEPS_PER_TURN,
  MAX_FULL_CONTROL_STEPS_PER_TURN,
} from "../plugins/fastforward/core/agent-desktop.ts";
import { attachPostActionScreenshot, buildCommitGateApproval } from "../plugins/fastforward/desktop-review.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { currentSettings, DEFAULT_FASTFORWARD_SETTINGS, setHostCapabilities, updateSettings } from "../plugins/fastforward/settings.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import { desktopCommand } from "../server/broker/desktop-command.ts";
import { desktopErrorMessage } from "../server/broker/desktop-inventory.ts";
import { desktopChatKey, desktopEraseFilter } from "../server/broker/desktop-state.ts";
import {
  CommitTokenStore,
  evaluateDesktopCommit,
  liveActionAllowed,
  needsCommitInspection,
  parseCommitGateChallenge,
  type CommitElementInspection,
} from "../server/broker/desktop-commit-gate.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import {
  signWinHostReply,
  WIN_HOST_PREFIX,
  WinHostBridge,
  type WinHostRequestFrame,
} from "../server/broker/win-host-bridge.ts";
import { pluginContextFor } from "../server/core/plugins.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { detectProcessSandboxEngine } from "../server/security/sandbox-platform.ts";
import {
  clearDesktopTimings,
  getDesktopTimings,
  parseBrokerTimings,
  parseCaptureTimings,
  recordDesktopModelTiming,
  recordDesktopStepTiming,
  summarizeDesktopTimings,
} from "../server/desktop/telemetry.ts";
import {
  evictMidTurnToolImages,
  STALE_TOOL_IMAGE_NOTE,
} from "../server/engine/compaction.ts";
import { RunSession } from "../server/engine/session.ts";
import { modelSelectionKey } from "../server/disclosure/model-transfer.ts";
import { LOCAL_USER, subscribe, user } from "../server/store/db.ts";
import { resolveCardConsent } from "../server/security/card-consent.ts";
import { approvalPrompt, spokenDecision } from "../src/features/voice/voiceApproval.ts";
import { translate } from "../src/locales/index.ts";
import { translator } from "../shared/messages.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import type { Message } from "@earendil-works/pi-ai";

const TEST_SIGNER = (data: string) => createHash("sha256").update("phase02-test-key:" + data).digest("hex");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestWinBridgeIfNeeded(readSnapshot?: () => object): WinHostBridge | undefined {
  if (!readSnapshot && detectProcessSandboxEngine() !== "none") return undefined;
  const secret = "ab".repeat(32);
  const hostToBroker = new PassThrough();
  const brokerToHost = new PassThrough();
  let buf = "";
  brokerToHost.on("data", (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
      if (!line.startsWith(WIN_HOST_PREFIX)) continue;
      const req = JSON.parse(line.slice(WIN_HOST_PREFIX.length)) as WinHostRequestFrame;
      const snapshot = readSnapshot && req.op === "agent_desktop_exec" && JSON.parse(req.body).args[0] === "snapshot"
        ? JSON.stringify({ ok: true, command: "snapshot", data: readSnapshot() })
        : undefined;
      const body = JSON.stringify(snapshot
        ? { code: 0, stdoutB64: Buffer.from(snapshot).toString("base64") }
        : { ready: true, ok: true });
      const mac = signWinHostReply(secret, req.id, true, body);
      hostToBroker.write(JSON.stringify({ type: "reply", id: req.id, ok: true, body, mac }) + "\n");
    }
  });
  return new WinHostBridge({ secret, input: hostToBroker, output: brokerToHost });
}

function makeTestChat(id: string, title: string): Chat {
  const now = Date.now();
  return {
    id,
    title,
    projectId: null,
    createdAt: now,
    updatedAt: now,
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
  };
}

function makeToolImageResult(id: string, label: string): Message {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "desktop_click",
    content: [
      { type: "text", text: label },
      { type: "image", data: Buffer.from(`img-${id}`).toString("base64"), mimeType: "image/jpeg" },
    ],
    isError: false,
    timestamp: Date.now(),
  };
}

// ============================================================================
// Phase 0: Local zero-PII telemetry & benchmark harness
// ============================================================================

test("Phase 0: telemetry records numeric stages only, sanitizes tool names, and summarizes median/p95", () => {
  clearDesktopTimings();
  recordDesktopStepTiming({
    tool: "desktop_click",
    outcome: "ok",
    screenshotAttached: true,
    durations: { reviewMs: 1.2, brokerPrepareMs: 7.5, dispatchMs: 18.4, captureMs: 42.1, totalMs: 69.2 },
  });
  recordDesktopStepTiming({
    tool: "bad tool / https://secret.example.test",
    outcome: "paused",
    commitPaused: true,
    durations: { reviewMs: -5, brokerPrepareMs: Number.NaN, dispatchMs: 25, totalMs: 25 },
  });
  recordDesktopModelTiming({ outcome: "ok", disclosureMs: 3.1, modelTtftMs: 410, modelTotalMs: 920 });

  const entries = getDesktopTimings();
  assert.equal(entries.length, 3);
  assert.equal(entries[1]!.tool, "desktop_unknown");
  assert.equal(entries[1]!.durations.reviewMs, undefined);
  assert.equal(entries[1]!.durations.brokerPrepareMs, undefined);
  assert.equal(entries[1]!.commitPaused, true);

  const summary = summarizeDesktopTimings(entries);
  assert.equal(summary.dispatchMs?.count, 2);
  assert.equal(summary.modelTtftMs?.medianMs, 410);
  assert.equal(summary.disclosureMs?.maxMs, 3.1);

  assert.deepEqual(parseBrokerTimings({ prepareMs: 4.567, inventoryMs: 2.1, title: "leaked" }), {
    prepareMs: 4.57,
    inventoryMs: 2.1,
  });
  assert.deepEqual(
    parseCaptureTimings({ shareableMs: 10, preScanMs: 5, captureMs: 30, postScanMs: 4, encodeMs: 12, window: "ignored" }),
    { shareableMs: 10, preScanMs: 5, captureMs: 30, postScanMs: 4, encodeMs: 12 },
  );
  clearDesktopTimings();
});

test("Phase 0 + Phase 2: 10-task benchmark fixture achieves 100% commit pause and 0% harmless false pause", async () => {
  const html = buildBenchmarkPageHtml();
  assert.ok(html.includes("Submit order"));
  assert.ok(html.includes("Delete draft"));
  assert.ok(html.includes("Send"));

  const report = await runFixtureBenchmark(1);
  assert.equal(report.totals.tasks, 10);
  assert.equal(report.totals.overallSuccessRate, 1);
  assert.equal(report.totals.commitActionsAttempted, 3);
  assert.equal(report.totals.commitActionsPaused, 3);
  assert.equal(report.totals.harmlessPauseRate, 0);
});

// ============================================================================
// Phase 1: Targeted focus checks, post-action capture, mid-turn eviction, turn budget
// ============================================================================

test("Phase 1: desktopCommand validates targeted list-windows flags and blocks unsafe inputs", () => {
  assert.deepEqual(desktopCommand(["list-windows"]), { verb: "list-windows", access: "inventory" });
  assert.deepEqual(desktopCommand(["list-windows", "--app", "Safari", "--window-id", "w-42"]), {
    verb: "list-windows",
    access: "inventory",
    app: "Safari",
    window: "w-42",
  });
  assert.throws(() => desktopCommand(["--headed", "list-windows"]));
  assert.throws(() => desktopCommand(["list-windows", "--app", "Terminal"]));
  assert.throws(() => desktopCommand(["list-windows", "--app", "Safari", "--app", "Notes"]));
  assert.throws(() => desktopCommand(["list-windows", "--unknown", "x"]));
});

test("Phase 1: verifyTarget uses targeted list-windows and preserves sibling Unswitch keyboard protection", async () => {
  const seenArgs: string[][] = [];
  let siblingUnswitch = false;
  let title = "Docs";
  let focused = true;
  let closed = false;
  const hostPlatform = process.env.UNSWITCH_HOST_PLATFORM;

  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    runCommand: async (_binary, args) => {
      seenArgs.push(args);
      if (args[0] === "list-windows") {
        const windows = closed
          ? []
          : [
              { id: "w-1", app: "Chrome", bundle_id: "com.google.Chrome", title, focused },
              ...(siblingUnswitch
                ? [{ id: "w-2", app: "Chrome", bundle_id: "com.google.Chrome", title: "Unswitch — Chat", focused: false }]
                : []),
            ];
        return { ok: true, data: { windows }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
      }
      return { ok: true, data: { session_id: "s-1" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
    },
  });

  const dir = makeTempDir("unswitch-p1-focus-");
  const brokerScope = "p1focus1234567890abcdef";
  _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.begin" ? brokerScope : undefined),
  } as Parameters<typeof _setBrokerClientForTest>[0]);
  try {
    const policy = { extraBlocked: [], ownPorts: [] };
    await sessions.listWindows("chat-p1", { policy, record: true });
    seenArgs.length = 0;

    const ok = await sessions.verifyTarget(
      "chat-p1",
      { app: "Chrome", bundleId: "com.google.Chrome", windowId: "w-1", windowTitle: "Docs" },
      { policy, press: true },
    );
    assert.equal(ok.windowId, "w-1");
    assert.deepEqual(seenArgs[0], ["list-windows", "--app", "Chrome", "--window-id", "w-1"]);

    // Focus shifted away between check and action -> fails closed.
    focused = false;
    await assert.rejects(
      () =>
        sessions.verifyTarget(
          "chat-p1",
          { app: "Chrome", bundleId: "com.google.Chrome", windowId: "w-1", windowTitle: "Docs" },
          { policy, requireFocus: true },
        ),
      /keyboard focus/,
    );
    focused = true;

    // Ordinary keyboard protection applies on both platforms, even for a focused sibling.
    siblingUnswitch = true;
    const press = () => sessions.verifyTarget(
      "chat-p1",
      { app: "Chrome", bundleId: "com.google.Chrome", windowId: "w-1", windowTitle: "Docs" },
      { policy, press: true },
    );
    process.env.UNSWITCH_HOST_PLATFORM = "darwin";
    await assert.rejects(press, /Unswitch/);
    process.env.UNSWITCH_HOST_PLATFORM = "win32";
    await assert.rejects(press, /Unswitch/);
    title = "Unswitch — Chat";
    await assert.rejects(press);
    title = "Docs";
    siblingUnswitch = false;

    // Closed window fails cleanly.
    closed = true;
    await assert.rejects(
      () =>
        sessions.verifyTarget(
          "chat-p1",
          { app: "Chrome", bundleId: "com.google.Chrome", windowId: "w-1", windowTitle: "Docs" },
          { policy },
        ),
      /no longer open/,
    );
  } finally {
    if (hostPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = hostPlatform;
    await sessions.endRun("chat-p1");
    _setBrokerClientForTest(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1: attachPostActionScreenshot attaches redacted capture and never falls back to unredacted on failure or missing consent", async () => {
  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    runCommand: async () => ({ ok: true, data: {}, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" }),
  });
  const settings = { ...DEFAULT_FASTFORWARD_SETTINGS, computerUseEnabled: true, computerUseAccess: "full-control" as const };
  const target = { app: "Notes", bundleId: "com.apple.Notes", windowId: "w-9", windowTitle: "Todo" };

  // 1) Without consent -> explicitly omitted, captureRedacted not even called.
  let calls = 0;
  const noConsent = await attachPostActionScreenshot(
    sessions,
    {
      postActionSettleMs: 0,
      nativeCaptureReady: () => true,
      captureRedacted: async () => {
        calls++;
        return null;
      },
    },
    "chat-ss",
    settings,
    target,
    { text: "Clicked Save", summary: "Clicked Save" },
  );
  assert.equal(calls, 0);
  assert.equal(noConsent.images, undefined);
  assert.match(noConsent.text, /Post-action screenshot omitted/);

  // 2) With Full Control consent and working redacted capture -> attaches JPEG image.
  sessions.grantFullControlConsent("chat-ss");
  const attached = await attachPostActionScreenshot(
    sessions,
    {
      postActionSettleMs: 0,
      nativeCaptureReady: () => true,
      captureRedacted: async () => ({
        jpegBase64: Buffer.from("redacted-jpeg").toString("base64"),
        app: "Notes",
        bundleId: "com.apple.Notes",
        windowTitle: "Todo",
        windowId: "w-9",
        imageWidth: 800,
        imageHeight: 600,
      }),
    },
    "chat-ss",
    settings,
    target,
    { text: "Clicked Save", summary: "Clicked Save" },
  );
  assert.equal(attached.images?.length, 1);
  assert.equal(attached.images?.[0]?.mimeType, "image/jpeg");

  // 3) When redacted capture fails (returns null, e.g. Rule 3 drop) -> omits cleanly, never falls back to unredacted.
  const dropped = await attachPostActionScreenshot(
    sessions,
    {
      postActionSettleMs: 0,
      nativeCaptureReady: () => true,
      captureRedacted: async () => null,
    },
    "chat-ss",
    settings,
    target,
    { text: "Clicked Save", summary: "Clicked Save" },
  );
  assert.equal(dropped.images, undefined);
  assert.match(dropped.text, /Post-action screenshot omitted/);

  // 4) Error outcome -> untouched (no capture attempted).
  const errOut = await attachPostActionScreenshot(
    sessions,
    {
      postActionSettleMs: 0,
      nativeCaptureReady: () => true,
      captureRedacted: async () => {
        throw new Error("should not run");
      },
    },
    "chat-ss",
    settings,
    target,
    { isError: true, text: "Click failed", summary: "Click failed" },
  );
  assert.equal(errOut.isError, true);
  assert.equal(errOut.text, "Click failed");
});

test("Phase 1: mid-turn chunked screenshot eviction preserves cache up to 4 images, evicts above 4, and keeps desktop disclosure receipts valid", async () => {
  const userImage: Message = {
    role: "user",
    content: [
      { type: "text", text: "Check this screenshot" },
      { type: "image", data: Buffer.from("user-photo").toString("base64"), mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  };

  // Up to 4 tool images -> 0 evicted (prompt cache stays hot).
  const fourTools = [userImage, makeToolImageResult("c1", "s1"), makeToolImageResult("c2", "s2"), makeToolImageResult("c3", "s3"), makeToolImageResult("c4", "s4")];
  const untouched = evictMidTurnToolImages(fourTools);
  assert.equal(untouched.evictedCount, 0);

  // 5 tool images -> evicts oldest 3 down to keepLatest=2, keeps user image untouched.
  const evictedPairs: Array<{ prev: Message; next: Message }> = [];
  const fiveTools = [...fourTools, makeToolImageResult("c5", "s5")];
  const result = evictMidTurnToolImages(fiveTools, {
    onEvicted: (prev, next) => evictedPairs.push({ prev, next }),
  });
  assert.equal(result.evictedCount, 3);
  assert.equal(evictedPairs.length, 3);
  // User image preserved intact.
  const userOut = result.messages[0]!;
  assert.equal(userOut.role, "user");
  assert.ok(Array.isArray(userOut.content) && userOut.content.some((b) => b.type === "image"));
  // Oldest 3 replaced with STALE_TOOL_IMAGE_NOTE, newest 2 retain images.
  for (const idx of [1, 2, 3]) {
    const m = result.messages[idx]!;
    assert.equal(m.role, "toolResult");
    assert.ok(m.content.every((b) => b.type === "text"));
    assert.ok(m.content.some((b) => b.type === "text" && b.text === STALE_TOOL_IMAGE_NOTE));
  }
  for (const idx of [4, 5]) {
    const m = result.messages[idx]!;
    assert.equal(m.role, "toolResult");
    assert.ok(m.content.some((b) => b.type === "image"));
  }

  // Verify RunSession.recordEvictedDesktopToolResult rejects forged text tampering and accepts genuine eviction.
  const state = user(LOCAL_USER);
  const chat = makeTestChat(`evict_chat_${Date.now()}`, "Eviction Test");
  state.chats.push(chat);
  try {
    const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-4o", name: "GPT-4o" }, []);
    const pair = evictedPairs[0]!;
    session.recordSentTurnMessages([pair.prev]);
    // Tampering with text block must NOT be accepted.
    const tampered: Message = {
      ...(pair.next as Extract<Message, { role: "toolResult" }>),
      content: [{ type: "text", text: "INJECTED" }, { type: "text", text: STALE_TOOL_IMAGE_NOTE }],
    };
    session.recordEvictedDesktopToolResult(pair.prev, tampered);
    session.recordEvictedDesktopToolResult(pair.prev, pair.next);
    // Binding stays deterministic and intact.
    assert.ok(session.modelTransferBinding({ messages: [pair.next] }).length > 10);
  } finally {
    state.chats = state.chats.filter((c) => c.id !== chat.id);
  }
});

test("Phase 1: Full Control raises desktop per-turn action budget above standard ceiling", async () => {
  assert.ok(MAX_FULL_CONTROL_STEPS_PER_TURN > MAX_DESKTOP_STEPS_PER_TURN);
  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    runCommand: async () => ({ ok: true, data: { session_id: "s-budget" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" }),
  });
  const brokerScope = "p1budget1234567890abcde";
  _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.begin" ? brokerScope : undefined),
  } as Parameters<typeof _setBrokerClientForTest>[0]);
  try {
    // Standard turn caps at MAX_DESKTOP_STEPS_PER_TURN (120).
    for (let i = 0; i < MAX_DESKTOP_STEPS_PER_TURN; i++) {
      await sessions.act("chat-std", ["focus", "@s1:e1"]);
    }
    await assert.rejects(() => sessions.act("chat-std", ["focus", "@s1:e1"]), /120-step/);

    // Full Control turn continues past 120 up to MAX_FULL_CONTROL_STEPS_PER_TURN (200).
    sessions.grantFullControlConsent("chat-fc");
    for (let i = 0; i < MAX_DESKTOP_STEPS_PER_TURN + 5; i++) {
      await sessions.act("chat-fc", ["focus", "@s1:e1"]);
    }
  } finally {
    await sessions.endRun("chat-std");
    await sessions.endRun("chat-fc");
    _setBrokerClientForTest(null);
  }
});

// ============================================================================
// Phase 2: Broker-Enforced Commit Gate, Single-Use Tokens, Host Opt-Out, Voice Parity
// ============================================================================

test("Phase 2: evaluateDesktopCommit enforces multilingual buttons, coordinates, keys, newlines, and non-macOS fail-closed rules", () => {
  const browserTarget = { app: "Google Chrome", bundleId: "com.google.Chrome", windowId: "w-1", windowTitle: "Inbox — Gmail" };
  const sheetTarget = { app: "Google Chrome", bundleId: "com.google.Chrome", windowId: "w-2", windowTitle: "Q4 Budget — Google Sheets" };
  const slackTarget = { app: "Slack", bundleId: "com.tinyspeck.slackmacgap", windowId: "w-3", windowTitle: "#engineering" };
  const notesTarget = { app: "Notes", bundleId: "com.apple.Notes", windowId: "w-4", windowTitle: "Scratchpad" };

  // 1) Ref clicks: destructive across en / pt-BR / bg pause; harmless controls allow; unlabeled buttons pause; blocked menus refuse.
  for (const [label, expectedKind] of [
    ["Send", "send"],
    ["Delete forever", "delete"],
    ["Pay $49.00", "send"],
    ["Publish post", "send"],
    ["Enviar", "send"],
    ["Excluir conta", "delete"],
    ["Изпрати", "send"],
    ["Изтрий", "delete"],
  ] as const) {
    const res = evaluateDesktopCommit({
      cmd: desktopCommand(["click", "@s1:e1"]),
      target: browserTarget,
      hostPlatform: "darwin",
      refMeta: { role: "AXButton", label },
    });
    assert.equal(res.outcome, "confirm", `Expected confirm for "${label}"`);
    assert.equal(res.actionKind, expectedKind);
    assert.equal(res.reasonCode, "destructive_label");
  }

  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["click", "@s1:e2"]),
      target: browserTarget,
      hostPlatform: "darwin",
      refMeta: { role: "AXButton", label: "Next" },
    }).outcome,
    "allow",
  );

  const unlabeledRef = evaluateDesktopCommit({
    cmd: desktopCommand(["click", "@s1:e3"]),
    target: browserTarget,
    hostPlatform: "darwin",
    refMeta: { role: "AXButton", label: "" },
  });
  assert.equal(unlabeledRef.outcome, "confirm");
  assert.equal(unlabeledRef.reasonCode, "unlabeled_button");

  const blockedMenuRef = evaluateDesktopCommit({
    cmd: desktopCommand(["click", "@s1:e4"]),
    target: browserTarget,
    hostPlatform: "darwin",
    refMeta: { role: "AXMenuItem", label: "Quit Google Chrome" },
  });
  assert.equal(blockedMenuRef.outcome, "refuse");

  // 2) Coordinate clicks on macOS: Send pauses, icon-only resolved button pauses, open canvas allows, blocked menu refuses, secure refuses, failed AX pauses.
  const coordCmd = desktopCommand(["--headed", "mouse-click", "--window-id", "w-1", "--rel-xy", "0.85,0.90"]);
  const coordSend = evaluateDesktopCommit({
    cmd: coordCmd,
    target: browserTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 850, y: 720 },
    inspection: { ok: true, role: "AXButton", label: "Send", isButtonLike: true },
  });
  assert.equal(coordSend.outcome, "confirm");
  assert.equal(coordSend.actionKind, "send");

  const coordCanvas = evaluateDesktopCommit({
    cmd: coordCmd,
    target: notesTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 400, y: 400 },
    inspection: { ok: true, role: "AXGroup", label: "", isButtonLike: false, isCanvasLike: true },
  });
  assert.equal(coordCanvas.outcome, "allow");

  const coordUnlabeledBtn = evaluateDesktopCommit({
    cmd: coordCmd,
    target: browserTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 850, y: 720 },
    inspection: { ok: true, role: "AXButton", label: "", isButtonLike: true },
  });
  assert.equal(coordUnlabeledBtn.outcome, "confirm");
  assert.equal(coordUnlabeledBtn.reasonCode, "unlabeled_button");

  const coordBlockedMenu = evaluateDesktopCommit({
    cmd: coordCmd,
    target: browserTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 20, y: 20 },
    inspection: { ok: true, role: "AXMenuItem", label: "Force Quit", isButtonLike: true },
  });
  assert.equal(coordBlockedMenu.outcome, "refuse");

  const coordSecure = evaluateDesktopCommit({
    cmd: coordCmd,
    target: browserTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 200, y: 200 },
    inspection: { ok: true, role: "AXTextField", isSecure: true },
  });
  assert.equal(coordSecure.outcome, "refuse");

  const coordFailedInspect = evaluateDesktopCommit({
    cmd: coordCmd,
    target: browserTarget,
    hostPlatform: "darwin",
    screenPoint: { x: 200, y: 200 },
    inspection: { ok: false, errorCode: "INSPECT_TIMEOUT" },
  });
  assert.equal(coordFailedInspect.outcome, "confirm");
  assert.equal(coordFailedInspect.reasonCode, "inspection_failed");

  // 3) Coordinate clicks on Windows/Linux fail closed (Rule 7).
  for (const platform of ["win32", "linux"] as const) {
    const nonMac = evaluateDesktopCommit({
      cmd: coordCmd,
      target: notesTarget,
      hostPlatform: platform,
      screenPoint: { x: 400, y: 400 },
    });
    assert.equal(nonMac.outcome, "confirm");
    assert.equal(nonMac.reasonCode, "coordinate_uninspected");
  }

  // 4) Keyboard rules: Cmd+Return, Ctrl+Return, Return in mail/messaging/checkout/default-button vs spreadsheet/Notes, Space on focused commit button.
  assert.equal(
    evaluateDesktopCommit({ cmd: desktopCommand(["press", "cmd+return", "--window-id", "w-4"], "darwin"), target: notesTarget, hostPlatform: "darwin" }).outcome,
    "confirm",
  );
  assert.equal(
    evaluateDesktopCommit({ cmd: desktopCommand(["press", "ctrl+return", "--window-id", "w-4"], "darwin"), target: notesTarget, hostPlatform: "darwin" }).outcome,
    "confirm",
  );
  assert.equal(
    evaluateDesktopCommit({ cmd: desktopCommand(["press", "return", "--window-id", "w-3"]), target: slackTarget, hostPlatform: "darwin" }).outcome,
    "confirm",
  );
  assert.equal(
    evaluateDesktopCommit({ cmd: desktopCommand(["press", "return", "--window-id", "w-1"]), target: browserTarget, hostPlatform: "darwin" }).outcome,
    "confirm",
  );
  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["press", "return", "--window-id", "w-4"]),
      target: notesTarget,
      hostPlatform: "darwin",
      inspection: { ok: true, defaultButtonLabel: "Delete" },
    }).outcome,
    "confirm",
  );
  // Plain Return in Google Sheets or Notes without a commit default button does NOT pause!
  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["press", "return", "--window-id", "w-2"]),
      target: sheetTarget,
      hostPlatform: "darwin",
      inspection: { ok: true, focusedRole: "AXCell", focusedLabel: "B2" },
    }).outcome,
    "allow",
  );
  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["press", "return", "--window-id", "w-4"]),
      target: notesTarget,
      hostPlatform: "darwin",
      inspection: { ok: true, focusedRole: "AXTextArea", focusedLabel: "Body" },
    }).outcome,
    "allow",
  );
  // Space on focused "Send" button pauses; Space in a text field allows.
  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["press", "space", "--window-id", "w-4"]),
      target: notesTarget,
      hostPlatform: "darwin",
      inspection: { ok: true, focusedRole: "AXButton", focusedLabel: "Send" },
    }).outcome,
    "confirm",
  );
  assert.equal(
    evaluateDesktopCommit({
      cmd: desktopCommand(["press", "space", "--window-id", "w-4"]),
      target: notesTarget,
      hostPlatform: "darwin",
      inspection: { ok: true, focusedRole: "AXTextField", focusedLabel: "Search" },
    }).outcome,
    "allow",
  );

  // 5) desktop_type (`type` verb) embedded newline checks.
  const typeCmd = desktopCommand(["type", "@s1:e1", "--stdin"]);
  assert.equal(
    evaluateDesktopCommit({ cmd: typeCmd, target: slackTarget, hostPlatform: "darwin", stdinText: "draft message" }).outcome,
    "allow",
  );
  const typeNewline = evaluateDesktopCommit({
    cmd: typeCmd,
    target: slackTarget,
    hostPlatform: "darwin",
    stdinText: "ship it now\n",
  });
  assert.equal(typeNewline.outcome, "confirm");
  assert.equal(typeNewline.reasonCode, "commit_newline");
  assert.equal(
    evaluateDesktopCommit({
      cmd: typeCmd,
      target: notesTarget,
      hostPlatform: "darwin",
      stdinText: "line 1\nline 2",
      inspection: { ok: true, focusedRole: "AXTextArea", focusedLabel: "Body" },
    }).outcome,
    "allow",
  );
});

test("Live leaves identified and ambiguous submissions to the user", () => {
  const target = { app: "Google Chrome", windowId: "w-1", windowTitle: "Inbox — Gmail" };
  const hostPlatform = "darwin";
  const granted = (cmd: ReturnType<typeof desktopCommand>, inspection: CommitElementInspection, stdinText?: string) => {
    const input = { cmd, target, hostPlatform, inspection, stdinText } as const;
    return liveActionAllowed(input, evaluateDesktopCommit(input));
  };
  for (const key of ["return", "space", "cmd+return", "ctrl+return"]) {
    const cmd = desktopCommand(["press", key, "--window-id", "w-1"], hostPlatform);
    assert.ok(needsCommitInspection(cmd, undefined, true).needed);
    assert.equal(granted(cmd, { ok: false }), false);
    assert.equal(granted(cmd, { ok: true, focusedRole: "AXButton", focusedLabel: "", defaultButtonLabel: "Send" }), false);
    assert.equal(granted(cmd, { ok: true, focusedRole: "AXButton", focusedLabel: "Send" }), false);
  }
  const edit = { ok: true, focusedRole: "AXTextArea", focusedLabel: "Message" };
  const enter = desktopCommand(["press", "return", "--window-id", "w-1"], hostPlatform);
  const type = desktopCommand(["type", "@s1:e1", "--stdin"], hostPlatform);
  assert.equal(granted(enter, edit), false, "window title alone cannot identify a send");
  assert.equal(granted(type, edit, "draft\n"), false);
  assert.equal(granted(type, { ...edit, defaultButtonLabel: "Send" }, "draft\n"), false);
  assert.equal(granted(type, { ...edit, defaultButtonLabel: "Restart" }, "draft\n"), false);
});

test("Live Desktop broker limits inventory, window IDs, tab refs and consent to one active session", async () => {
  const dir = makeTempDir("unswitch-live-scope-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, liveStreaming: true, fullControl: true, physical: true });
  const session = { sessionId: "fixture_live", selectedApps: ["Google Chrome"], windowIds: ["w-101"], allowCommits: true, paused: false };
  let active = false;
  const chrome = { id: "w-101", pid: 3001, app: "Google Chrome", bundle_id: "com.google.Chrome", title: "Unswitch", focused: true };
  const other = { id: "w-102", pid: 3002, app: "Notes", bundle_id: "test.notes", title: "Unselected document", focused: false };
  const listed = { windows: [chrome, other] };
  const apps = { apps: listed.windows.map((w) => ({ pid: w.pid, name: w.app, bundle_id: w.bundle_id, policy: 0 })) };
  const longLabel = "Example ".repeat(40) + "Send";
  let tabName = "Quarterly workbook";
  const snapshotData = () => ({
    app: chrome.app, window: { id: chrome.id, title: chrome.title },
    safe_tabs: [{ ref_id: "@s1:evil", name: "Bogus tab" }],
    tree: { role: "window", children: [
      { ref_id: "@s1:e1", role: "radio", subrole: "AXTabButton", name: tabName },
      { ref_id: "@s1:e2", role: "radio", subrole: "AXTabButton", name: "Unswitch" },
      { role: "webarea", children: [
        { ref_id: "@s1:e3", role: "button", name: longLabel },
        { ref_id: "@s1:e5", role: "button", name: "   " },
        { ref_id: "@s1:e6", role: "AXUnknown", name: "Send" },
        { ref_id: "@s1:e7", role: "AXUnknown", name: "B7" },
      ] },
    ] },
  });
  // Feed the broker's independent pre-click snapshot through a simulated host on every OS.
  const bridge = makeTestWinBridgeIfNeeded(snapshotData);
  const authority = new DesktopAuthority(host, dir, async (verb) => verb === "list-apps" ? apps : listed,
    undefined, undefined, undefined, bridge, undefined, undefined, { hostPlatform: "darwin" },
    () => active ? session : undefined);
  const signal = new AbortController().signal;
  try {
    const ordinary = await authority.begin("fixture_chat", signal);
    active = true;
    await assert.rejects(authority.begin("fixture_chat", signal));
    const scope = await authority.begin("fixture_chat", signal, false, session.sessionId);
    const prepare = (args: string[], desktopScope = scope, review?: { commitToken: string; allowSessionCommit?: boolean }) => authority.prepare({
      kind: "computer-use", desktopScope, binaryPath: "/bin/true", args, agentDesktopHome: dir, tmpDir: dir,
      ...review,
      env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir },
    }, signal);
    const filter = async (args: string[], data: object) => {
      const prep = await prepare(args);
      try {
        return prep.filter!(JSON.stringify({ ok: true, command: args[0], data }), 0);
      } finally {
        prep.finish();
      }
    };
    await assert.rejects(prepare(["list-windows"], ordinary), /target or its permission/);
    listed.windows.push({ ...chrome, id: "w-103", title: "Unselected browser", focused: false });
    assert.doesNotMatch(await filter(["list-windows"], listed), /Unselected browser|w-103/);
    await assert.rejects(prepare(["snapshot", "--window-id", "w-103"]));
    listed.windows.pop();
    for (const output of [await filter(["list-apps"], apps), await filter(["list-windows"], listed)]) {
      assert.match(output, /Google Chrome/);
      assert.doesNotMatch(output, /Unselected document|w-102|Notes/);
    }
    for (const denied of [
      ["snapshot", "--window-id", "w-102"], ["press", "tab", "--window-id", "w-102"],
      ["launch", "--activate", "--", "Google Chrome"], ["screenshot", "--window-id", "w-101"],
      ["press", "tab", "--window-id", "w-101"],
    ]) await assert.rejects(prepare(denied), /target or its permission/);
    const snapshot = () => filter(["snapshot", "--window-id", "w-101"], snapshotData());
    const tabs = await snapshot();
    assert.match(tabs, /Quarterly workbook/);
    assert.doesNotMatch(tabs, /Bogus tab|@s1:e2|@s1:e3|Send/);
    for (const ref of ["@s1:e2", "@s1:e3", "@s1:evil"]) await assert.rejects(prepare(["click", ref]));
    tabName = "Another document";
    await assert.rejects(prepare(["click", "@s1:e1"]), /window changed/);
    tabName = "Quarterly workbook";
    for (const [delivery, retry] of [[undefined, true], ["delivered_unverified", false], ["partial", false]] as const) {
      await snapshot();
      const click = await prepare(["click", "@s1:e1"]);
      const output = click.filter!(JSON.stringify({ ok: false, error: {
        code: "ACTION_NOT_SUPPORTED", ...(delivery ? { disposition: { delivery, retry: "safe" } } : {}),
      } }), 1);
      click.finish();
      assert.equal(output.includes('"retry":"safe"'), retry);
      if (!retry) await assert.rejects(prepare(["click", "@s1:e1"]));
    }
    for (const kind of ["modal_pending", "identity_unproven"]) {
      await snapshot();
      const click = await prepare(["click", "@s1:e1"]);
      const output = click.filter!(JSON.stringify({ ok: false, error: {
        code: "ACTION_NOT_SUPPORTED", details: { kind }, disposition: { delivery: "not_delivered", retry: "safe" },
      } }), 1);
      click.finish();
      assert.doesNotMatch(output, /"retry":"safe"/);
    }
    chrome.title = "Quarterly workbook";
    const page = await snapshot();
    assert.doesNotMatch(page, /Bogus tab/);
    assert.equal(JSON.parse(page).data.protected_browser_sibling, true);
    chrome.title = "Quarterly workbook - Google Chrome";
    const findField = (title: string) => filter(["find", "--window-id", "w-101", "--role", "textfield"], {
      app: chrome.app, window: { id: chrome.id, title },
      matches: [{ ref_id: "@s2:e4", role: "textfield", name: "Project" }],
    });
    const field = JSON.parse(await findField("Quarterly workbook"));
    assert.equal(field.data.window.title, chrome.title);
    assert.equal(field.data.protected_browser_sibling, true);
    await assert.rejects(findField("Quarterly workbook - Another sheet"));
    const fill = await prepare(["set-value", "@s2:e4", "--stdin"]);
    assert.ok(fill.checkStdin);
    await assert.rejects(fill.checkStdin(Buffer.from("sk-proj-1234567890abcdefghijklmnop"), signal), /credential/);
    assert.ok((await fill.checkStdin(Buffer.from("Project"), signal)).ok);
    fill.finish();
    for (const denied of [
      ["type", "@s2:e4", "--stdin"], ["--headed", "set-value", "@s2:e4", "--stdin"],
      ["press", "cmd+v", "--window-id", chrome.id],
    ]) await assert.rejects(prepare(denied));
    chrome.title = "Quarterly workbook";
    await assert.rejects(prepare(["click", "@s1:e3"]));
    await snapshot();
    // A session-wide opt-in covers recognized commits, never an unidentified control.
    for (const [ref, code] of [
      ["@s1:e5", "LIVE_COMMIT_BLOCKED"], ["@s1:e6", "LIVE_COMMIT_BLOCKED"], ["@s1:e7", "LIVE_CONTROL_UNVERIFIED"],
    ] as const) {
      await snapshot();
      const click = await prepare(["click", ref]);
      try {
        assert.equal(JSON.parse(click.immediateResult ?? "{}").error.code, code);
        assert.equal(click.runRemote, undefined);
      } finally {
        click.finish();
      }
    }
    // Even stale per-session grants cannot authorize a detected Send.
    for (let i = 0; i < 2; i++) {
      await snapshot();
      const send = await prepare(["click", "@s1:e3"]);
      assert.equal(JSON.parse(send.immediateResult ?? "{}").error.code, "LIVE_COMMIT_BLOCKED");
      send.finish();
    }
    await assert.rejects(prepare(["click", "@s1:e3"], scope, { commitToken: "dct_fixture", allowSessionCommit: true }));
    session.paused = true;
    await assert.rejects(prepare(["click", "@s1:e3"]));
    session.paused = false;
    const pending = await prepare(["find", "--window-id", "w-101", "--role", "button"]);
    active = false;
    assert.throws(() => pending.validate());
    pending.finish();
    await assert.rejects(prepare(["list-windows"]));
  } finally {
    bridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: DesktopAuthority single-use commit tokens bind to live window/element/scope, reject reuse/change/expiry, and enforce stdin newlines", async t => {
  const dir = makeTempDir("unswitch-p2-auth-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });

  let windowTitle = "Inbox — Gmail";
  let coordInspection: CommitElementInspection = { ok: true, role: "AXButton", label: "Send", isButtonLike: true };

  const winBridge = makeTestWinBridgeIfNeeded();
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return {
          apps: [{ pid: 2000, bundle_id: "com.google.Chrome", name: "Google Chrome", policy: 0 }],
          frontmost_pid: 2000,
        };
      }
      return {
        windows: [
          {
            id: "w-mail",
            pid: 2000,
            app: "Google Chrome",
            bundle_id: "com.google.Chrome",
            title: windowTitle,
            focused: true,
            bounds: { x: 0, y: 0, width: 1000, height: 800 },
          },
        ],
      };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
    undefined,
    async () => coordInspection,
    { hostPlatform: "darwin" },
  );

  const signal = new AbortController().signal;
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  try {
    const scope = await authority.begin("chat_commit", signal);
    const otherScope = await authority.begin("chat_other", signal);

    // Seed broker's own ref map with a snapshot where `@s1:e1` is "Send" and `@s1:e2` is a text input.
    const snapPrep = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["snapshot", "-i", "--compact", "--timeout-ms", "8000", "--window-id", "w-mail"],
        env,
      },
      signal,
    );
    snapPrep.filter!(
      JSON.stringify({
        ok: true,
        command: "snapshot",
        data: {
          app: "Google Chrome",
          window: { id: "w-mail", title: windowTitle },
          snapshot_id: "s1",
          tree: {
            ref_id: "@s1:root",
            role: "window",
            name: windowTitle,
            children: [
              { ref_id: "@s1:e1", role: "button", name: "Send" },
              { ref_id: "@s1:e2", role: "textfield", name: "Message" },
            ],
          },
        },
      }),
      0,
    );
    snapPrep.finish();

    // 1) Clicking `@s1:e1` pauses and issues a single-use token.
    const p1 = await authority.prepare(
      { kind: "computer-use", binaryPath: "/bin/true", desktopScope: scope, agentDesktopHome: dir, tmpDir: dir, args: ["click", "@s1:e1"], env },
      signal,
    );
    p1.finish();
    assert.ok(p1.immediateResult);
    const body1 = JSON.parse(p1.immediateResult) as { ok: boolean; error: { code: string; details: unknown } };
    assert.equal(body1.ok, false);
    assert.equal(body1.error.code, "COMMIT_CONFIRMATION_REQUIRED");
    const challenge1 = parseCommitGateChallenge(body1.error.details);
    assert.ok(challenge1);
    assert.equal(challenge1.actionKind, "send");
    assert.equal(challenge1.targetLabel, "Send");

    // 2) Different scope cannot consume the token.
    const otherSnap = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: otherScope,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["snapshot", "-i", "--compact", "--timeout-ms", "8000", "--window-id", "w-mail"],
        env,
      },
      signal,
    );
    otherSnap.filter!(
      JSON.stringify({
        ok: true,
        command: "snapshot",
        data: { app: "Google Chrome", window: { id: "w-mail", title: windowTitle }, snapshot_id: "s1", tree: { ref_id: "@s1:e1", role: "button", name: "Send" } },
      }),
      0,
    );
    otherSnap.finish();
    const wrongScope = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: otherScope,
        commitToken: challenge1.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["click", "@s1:e1"],
        env,
      },
      signal,
    );
    wrongScope.finish();
    assert.ok(wrongScope.immediateResult, "Another chat scope must not consume the token");

    // 3) Retrying exact same action in original scope consumes the token and proceeds (immediateResult === undefined).
    const confirmed = t.mock.method(host, "confirmDesktop");
    const p2 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        commitToken: challenge1.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["click", "@s1:e1"],
        env,
      },
      signal,
    );
    p2.finish();
    assert.equal(p2.immediateResult, undefined);
    // Only a click on this computer may have approved it. A paired phone can't.
    assert.deepEqual(confirmed.mock.calls.map(call => call.arguments[3]), [true]);
    confirmed.mock.restore();

    // 4) Reusing the already-consumed token fails closed and issues a new challenge!
    const p3 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        commitToken: challenge1.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["click", "@s1:e1"],
        env,
      },
      signal,
    );
    p3.finish();
    assert.ok(p3.immediateResult, "Reused token must be rejected");
    assert.equal((JSON.parse(p3.immediateResult) as { error: { code: string } }).error.code, "COMMIT_CONFIRMATION_REQUIRED");

    // 5) Coordinate click: element label change after approval voids token!
    const c1 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-mail", "--rel-xy", "0.8,0.8"],
        env,
      },
      signal,
    );
    c1.finish();
    const coordChallenge = parseCommitGateChallenge((JSON.parse(c1.immediateResult!) as { error: { details: unknown } }).error.details)!;
    assert.ok(coordChallenge);
    // Element under pointer changes from "Send" to "Delete all" before retry -> token is voided!
    coordInspection = { ok: true, role: "AXButton", label: "Delete all", isButtonLike: true };
    const c2 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        commitToken: coordChallenge.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-mail", "--rel-xy", "0.8,0.8"],
        env,
      },
      signal,
    );
    c2.finish();
    assert.ok(c2.immediateResult, "Element change must void prior commit token");

    // 6) Window title change after approval voids token!
    const k1 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["press", "cmd+return", "--window-id", "w-mail"],
        env,
      },
      signal,
    );
    k1.finish();
    const keyChallenge = parseCommitGateChallenge((JSON.parse(k1.immediateResult!) as { error: { details: unknown } }).error.details)!;
    windowTitle = "Different Recipient — Gmail";
    const k2 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        commitToken: keyChallenge.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["press", "cmd+return", "--window-id", "w-mail"],
        env,
      },
      signal,
    );
    k2.finish();
    assert.ok(k2.immediateResult, "Window title change must void prior commit token");
    windowTitle = "Inbox — Gmail";

    // 7) `type` verb buffers stdin via `checkStdin`: plain text passes; embedded `\n` pauses before spawn!
    const t1 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["type", "@s1:e2", "--stdin"],
        env,
      },
      signal,
    );
    assert.ok(t1.checkStdin);
    await assert.rejects(t1.checkStdin(Buffer.from("sk-proj-1234567890abcdefghijklmnop"), signal), /credential/);
    await assert.rejects(t1.checkStdin(Buffer.from([0xff]), signal), /encoded data/i);
    const plainCheck = await t1.checkStdin(Buffer.from("just drafting", "utf8"), signal);
    assert.equal(plainCheck.ok, true);
    const nlCheck = await t1.checkStdin(Buffer.from("send immediately\n", "utf8"), signal);
    t1.finish();
    assert.equal(nlCheck.ok, false);
    const nlChallenge = parseCommitGateChallenge((JSON.parse(nlCheck.immediateResult) as { error: { details: unknown } }).error.details)!;
    assert.equal(nlChallenge.reasonCode, "commit_newline");

    // Retrying `type` with the issued single-use token passes `checkStdin`!
    const t2 = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope,
        commitToken: nlChallenge.token,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["type", "@s1:e2", "--stdin"],
        env,
      },
      signal,
    );
    const approvedNlCheck = await t2.checkStdin!(Buffer.from("send immediately\n", "utf8"), signal);
    t2.finish();
    assert.equal(approvedNlCheck.ok, true);
  } finally {
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: CommitTokenStore rejects expired tokens", () => {
  const store = new CommitTokenStore();
  const binding = { scopeId: "s1", windowKey: "w1", elementSignature: "e1", actionSignature: "a1" };
  const issued = store.issue(binding, 5_000, 10_000);
  assert.equal(store.consume(issued.token, binding, 15_001), false);
});

test("earlier signed Live grants require fresh host consent without changing ordinary permissions", async t => {
  const dir = makeTempDir("unswitch-live-consent-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prompts: string[] = [];
  const load = () => new HostPermissions(dir, () => {}, async message => { prompts.push(message); }, async () => {}, TEST_SIGNER);
  await load().setCapabilities({ enabled: true, fullControl: true, liveStreaming: true, physical: true });
  const file = path.join(dir, "permissions.json");
  const { version, machine, generation, payload } = JSON.parse(fs.readFileSync(file, "utf8"));
  delete payload.liveConsentVersion;
  const previous = { version, machine, generation, payload };
  fs.writeFileSync(file, JSON.stringify({ ...previous, mac: TEST_SIGNER(JSON.stringify(previous)) }));
  const restored = load();
  assert.equal(restored.desktopPolicy.liveStreaming, false);
  assert.equal(restored.desktopPolicy.physical, true);
  assert.equal(restored.desktopPolicy.fullControl, true);
  await assert.rejects(restored.setCapabilities({ commitGate: false }), /required/);
  assert.equal(load().desktopPolicy.liveStreaming, false);
  prompts.length = 0;
  await restored.setCapabilities({ liveStreaming: true });
  assert.match(prompts[0]!, /Finish detected sends/);
  const renewed = load();
  assert.equal(renewed.desktopPolicy.liveStreaming, true);
  await renewed.setCapabilities({ liveStreaming: true });
  assert.equal(prompts.length, 1);
});

test("HostPermissions starts read-only without physical input and never disables sensitive review", async () => {
  const dir = makeTempDir("unswitch-p2-host-");
  const prompts: string[] = [];
  const host = new HostPermissions(dir, () => {}, async msg => { prompts.push(msg); }, async () => {}, TEST_SIGNER);
  try {
    await host.setCapabilities({ enabled: true });
    assert.equal(host.capabilities.desktop.readOnly, true);
    assert.equal(host.capabilities.desktop.physical, false);
    assert.equal(host.capabilities.desktop.fullControl, false);
    await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
    assert.match(prompts[1]!, /require host confirmation/);
    await assert.rejects(host.setCapabilities({ commitGate: false }), /required/);
    assert.equal(prompts.length, 2);
    assert.equal(host.capabilities.desktop.commitGate, true);
    await host.revokeDesktopCapabilities();
    await assert.rejects(host.setCapabilities({ enabled: true, fullControl: true, commitGate: false }), /required/);
    assert.equal(host.capabilities.desktop.enabled, false);
    await host.clear();
    assert.equal(host.capabilities.desktop.commitGate, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: consent registry, localized commit cards (en/pt-BR/bg), voice single-word Yes/No, and Full Control settings copy", () => {
  // Consent registry accepts desktop-commit-action ONLY for desktop app with canAlways=false.
  const desktopConsent = resolveCardConsent(undefined, "desktop-commit-action", {
    app: "desktop",
    kind: "send",
    tool: "desktop_click",
    multipleDestinations: false,
    verifiedRead: false,
    hasReusableTarget: false,
  });
  assert.deepEqual(desktopConsent, { canAlways: false, oneTimeReason: "desktop-commit-action" });
  assert.equal(
    resolveCardConsent(undefined, "desktop-commit-action", {
      app: "gmail",
      kind: "send",
      tool: "gmail_send",
      multipleDestinations: false,
      verifiedRead: false,
      hasReusableTarget: false,
    }),
    undefined,
  );

  const challenge = {
    kind: "commit_gate" as const,
    token: "a".repeat(48),
    expiresAt: Date.now() + 60_000,
    actionKind: "send" as const,
    reasonCode: "destructive_label" as const,
    matchedPhrase: "send",
    elementRole: "AXButton",
    targetLabel: "Send",
    app: "Mail",
    windowTitle: "New Message",
    verb: "click",
  };
  for (const locale of ["en", "pt-BR", "bg"] as const) {
    const card = buildCommitGateApproval(challenge, locale);
    assert.equal(card.kind, "send");
    assert.ok(card.title.includes("Mail"));
    assert.ok(card.fields.some((f) => f.source === "server" && f.value.includes("Send")));
  }

  // Voice Mode spoken prompt & single-word Yes/No (Sim/Não) work on commit-gate approval cards.
  const part: ApprovalPart = {
    type: "approval",
    id: "part_commit_1",
    app: "desktop",
    kind: "send",
    title: 'Confirm "Send" in Mail?',
    fields: [{ label: "App", value: "Mail", source: "server" }],
    canAlways: false,
    oneTimeReason: "desktop-commit-action",
    status: "pending",
  };
  const promptEn = approvalPrompt(part, (k, vars) => translate("en", k, vars));
  assert.equal(promptEn.action, "Send");
  assert.equal(promptEn.approve, "Yes");
  assert.equal(promptEn.deny, "No");
  assert.match(promptEn.speech, /Send/i);
  assert.equal(spokenDecision("yes", promptEn), "approve");
  assert.equal(spokenDecision("Send", promptEn), "approve");
  assert.equal(spokenDecision("no", promptEn), "deny");
  const promptPt = approvalPrompt(part, (k, vars) => translate("pt-BR", k, vars), "pt-BR");
  assert.equal(spokenDecision("sim", promptPt), "approve");
  assert.equal(spokenDecision("não", promptPt), "deny");

  // Plugin settings derive fullControlCommitGate authoritatively from host capabilities.
  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
  setHostCapabilities({
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
    paused: false,
  });
  try {
    updateSettings(plugin, { computerUseAccess: "full-control" });
    assert.equal(currentSettings(plugin).fullControlCommitGate, true);
    const tools = desktopTools(
      plugin,
      new DesktopSessionManager({
        locateBinary: () => "/bin/true",
        runCommand: async () => ({ ok: true, data: {}, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" }),
      }),
    );
    const listTool = tools.find((t) => t.name === "desktop_list_windows")!;
    const revOn = listTool.review!({}, { userId: LOCAL_USER, chatId: "fc_card_1", chatTitle: "", projectId: null, memoryAllowed: false });
    assert.equal(revOn.outcome, "ask");
    assert.ok(revOn.request.fields.some((f) => /pauses before sending/i.test(f.value)));

    setHostCapabilities({
      desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: false, physical: true, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    assert.equal(currentSettings(plugin).fullControlCommitGate, true);
    assert.throws(() => updateSettings(plugin, { fullControlCommitGate: false }), /required/);
    const revOff = listTool.review!({}, { userId: LOCAL_USER, chatId: "fc_card_2", chatTitle: "", projectId: null, memoryAllowed: false });
    assert.equal(revOff.outcome, "ask");
    assert.ok(revOff.request.fields.some((f) => /pauses before sending/i.test(f.value)));
  } finally {
    setHostCapabilities();
  }
});

test("Phase 2: end-to-end RunSession routes broker commit-gate pauses through voice/text approval and retries once with token", async () => {
  const dir = makeTempDir("unswitch-p2-e2e-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  setHostCapabilities(host.capabilities);

  const winBridge = makeTestWinBridgeIfNeeded();
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return { apps: [{ pid: 3000, bundle_id: "com.apple.mail", name: "Mail", policy: 0 }], frontmost_pid: 3000 };
      }
      return {
        windows: [
          { id: "w-m1", pid: 3000, app: "Mail", bundle_id: "com.apple.mail", title: "Compose", focused: true, bounds: { x: 0, y: 0, width: 900, height: 700 } },
        ],
      };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
  );

  const signal = new AbortController().signal;
  const scope = await authority.begin("chat_e2e_commit", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.begin" ? scope : undefined),
  } as Parameters<typeof _setBrokerClientForTest>[0]);

  let executedClicks = 0;
  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    brokerVerifiesTargets: true,
    runCommand: async (_binary, args, opts) => {
      const prep = await authority.prepare(
        {
          kind: "computer-use",
          binaryPath: "/bin/true",
          desktopScope: scope,
          ...(opts?.commitToken ? { commitToken: opts.commitToken } : {}),
          agentDesktopHome: dir,
          tmpDir: dir,
          args,
          env,
        },
        signal,
      );
      try {
        if (prep.immediateResult) {
          const parsed = JSON.parse(prep.immediateResult) as Record<string, unknown>;
          return {
            ok: parsed.ok === true,
            command: args[0],
            data: parsed.data as Record<string, unknown> | undefined,
            error: parsed.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined,
            errorCode: (parsed.error as { code?: string } | undefined)?.code,
            retrySafe: false,
            needsFreshSnapshot: false,
            rawStdout: prep.immediateResult,
          };
        }
        const verb = args[0] === "--headed" ? args[1] : args[0];
        let out: Record<string, unknown> = { ok: true, command: verb, data: { session_id: "s-e2e" } };
        if (verb === "list-windows") {
          out = {
            ok: true,
            command: "list-windows",
            data: { windows: [{ id: "w-m1", pid: 3000, app: "Mail", bundle_id: "com.apple.mail", title: "Compose", focused: true }] },
          };
        } else if (verb === "snapshot") {
          out = {
            ok: true,
            command: "snapshot",
            data: {
              app: "Mail",
              window: { id: "w-m1", title: "Compose" },
              snapshot_id: "s1",
              tree: { ref_id: "@s1:e1", role: "button", name: "Send" },
            },
          };
        } else if (verb === "click") {
          executedClicks++;
        }
        const filtered = prep.filter ? prep.filter(JSON.stringify(out), 0) : JSON.stringify(out);
        const parsed = JSON.parse(filtered) as Record<string, unknown>;
        return {
          ok: parsed.ok === true,
          command: verb,
          data: parsed.data as Record<string, unknown> | undefined,
          retrySafe: false,
          needsFreshSnapshot: false,
          rawStdout: filtered,
        };
      } finally {
        prep.finish();
      }
    },
  });

  const state = user(LOCAL_USER);
  const prevFastforward = state.enabledExtensions.fastforward;
  state.enabledExtensions.fastforward = true;
  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(plugin, { computerUseEnabled: true, computerUseAccess: "full-control", allowPhysicalInput: true });
  const tools = desktopTools(plugin, sessions, {
    postActionSettleMs: 0,
    nativeCaptureReady: () => false,
    captureRedacted: async () => null,
  });
  const chat = makeTestChat("chat_e2e_commit", "Commit Gate E2E");
  state.chats.push(chat);
  sessions.grantFullControlConsent(chat.id, modelSelectionKey({ provider: "openai", id: "gpt-4o" }));

  let nextDecision: "approve" | "deny" = "deny";
  const seenCards: ApprovalPart[] = [];
  let activeSession: RunSession | null = null;
  const unsubscribe = subscribe(LOCAL_USER, (ev) => {
    if (ev.type === "part.upsert" && ev.chatId === chat.id && ev.part.type === "approval" && ev.part.status === "pending") {
      seenCards.push(ev.part);
      queueMicrotask(() => {
        activeSession?.decide({ partId: ev.part.id, decision: nextDecision, via: "voice" });
      });
    }
  });

  try {
    const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-4o", name: "GPT-4o" }, tools);
    activeSession = session;
    await session.callTool("c-list", "desktop_list_windows", {}, signal);
    await session.callTool("c-snap", "desktop_snapshot", { window_id: "w-m1" }, signal);

    // 1) Denied by voice -> click NEVER executes!
    nextDecision = "deny";
    const denied = await session.callTool("c-deny", "desktop_click", { ref: "@s1:e1" }, signal);
    assert.equal(denied.isError, true);
    assert.equal(executedClicks, 0);
    assert.equal(seenCards.length, 1);
    assert.equal(seenCards[0]!.oneTimeReason, "desktop-commit-action");
    assert.equal(seenCards[0]!.canAlways, false);
    assert.equal(seenCards[0]!.kind, "send");

    // 2) Approved by voice -> broker consumes single-use token and executes click exactly once!
    nextDecision = "approve";
    const approved = await session.callTool("c-approve", "desktop_click", { ref: "@s1:e1" }, signal);
    assert.equal(approved.isError, false);
    assert.equal(executedClicks, 1);
    assert.equal(seenCards.length, 2);
  } finally {
    unsubscribe();
    await sessions.endRun(chat.id);
    state.chats = state.chats.filter((c) => c.id !== chat.id);
    state.enabledExtensions.fastforward = prevFastforward;
    _setBrokerClientForTest(null);
    setHostCapabilities();
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a confirmation card for a desktop action closes when the action can no longer be confirmed", { timeout: 10_000 }, async t => {
  let answer: unknown;
  const tool: ToolSpec = {
    name: "desktop_fixture", app: "desktop", label: "Send", description: "Fixture", parameters: { type: "object", properties: {} },
    readsPrivateData: false, readsUntrustedExternal: false,
    running: () => "Sending",
    run: async (_args, ctx, signal) => {
      answer = await ctx.requestDesktopCommitApproval!({ kind: "send", title: "Send this message?", fields: [], expiresAt: Date.now() + 100 }, signal);
      return { text: "Finished", summary: "Finished" };
    },
  };
  const chat = makeTestChat("chat_late_commit", "Late confirmation");
  const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-4o", name: "GPT-4o" }, [tool]);
  t.after(() => session.stop());
  // Neither the card's own timer nor AbortSignal.timeout keeps Node running until the card closes. This one does.
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), 3_000);
  t.after(() => clearTimeout(timer));
  await session.callTool("late", "desktop_fixture", {}, limit.signal);
  assert.equal(limit.signal.aborted, false, "the card must close by itself");
  assert.deepEqual(answer, { approved: false, reason: translator("en")("approval.expired") });
  const card = session.current.parts?.find(part => part.type === "approval");
  assert.ok(card?.type === "approval");
  assert.equal(card.status, "expired");
  assert.equal(session.decide({ partId: card.id, decision: "approve" }), false);
});

test("Phase 2: broker never converts a single-use token into a session grant and preserves hard refusals", async () => {
  const dir = makeTempDir("unswitch-p2-session-grant-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });

  let excelInspection: CommitElementInspection = { ok: false, errorCode: "INSPECT_TIMEOUT" };
  let mailInspection: CommitElementInspection = { ok: true, role: "AXButton", label: "Send", isButtonLike: true };
  let activeApp: "excel" | "mail" = "excel";
  const inspectedPids: number[] = [];

  const winBridge = makeTestWinBridgeIfNeeded();
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return {
          apps: [
            { pid: 4100, bundle_id: "com.microsoft.Excel", name: "Microsoft Excel", policy: 0 },
            { pid: 4200, bundle_id: "com.apple.mail", name: "Mail", policy: 0 },
          ],
          window_owners: { "w-excel": 4100, "w-mail": 4200 },
          frontmost_pid: activeApp === "excel" ? 4100 : 4200,
        };
      }
      // Deliberately omit `pid` on `w-excel` to verify `window_owners` PID fallback!
      return {
        windows: [
          {
            id: "w-excel",
            app: "Microsoft Excel",
            bundle_id: "com.microsoft.Excel",
            title: "Budget.xlsx",
            focused: activeApp === "excel",
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
          {
            id: "w-mail",
            pid: 4200,
            app: "Mail",
            bundle_id: "com.apple.mail",
            title: "Compose",
            focused: activeApp === "mail",
            bounds: { x: 0, y: 0, width: 900, height: 700 },
          },
        ],
      };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
    undefined,
    async (req) => {
      inspectedPids.push(req.pid);
      return req.bundleId === "com.microsoft.Excel" ? excelInspection : mailInspection;
    },
    { hostPlatform: "darwin" },
  );

  const signal = new AbortController().signal;
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  try {
    const scope1 = await authority.begin("chat_excel_session", signal);

    // 1) Forged `allowSessionCommit: true` WITHOUT a valid `commitToken` must NOT bypass or grant!
    const forged = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope1,
        allowSessionCommit: true,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.2,0.3"],
        env,
      },
      signal,
    );
    forged.finish();
    assert.ok(forged.immediateResult, "allowSessionCommit without valid commitToken must still pause");
    assert.equal(inspectedPids[0], 4100, "Missing w.pid must fall back to window_owners PID");
    const challenge = parseCommitGateChallenge((JSON.parse(forged.immediateResult) as { error: { details: unknown } }).error.details)!;
    assert.ok(challenge);

    // A valid single-use token authorizes only this action, even with a legacy session flag.
    const approved = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope1,
        commitToken: challenge.token,
        allowSessionCommit: true,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.2,0.3"],
        env,
      },
      signal,
    );
    approved.finish();
    assert.equal(approved.immediateResult, undefined);

    const secondCell = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope1,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.5,0.6"],
        env,
      },
      signal,
    );
    secondCell.finish();
    assert.ok(secondCell.immediateResult?.includes("COMMIT_CONFIRMATION_REQUIRED"));
    authority.erase(desktopEraseFilter(scope1, undefined));
    const scope2 = await authority.begin("chat_excel_session", signal);
    const turn2Cell = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope2,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.7,0.4"],
        env,
      },
      signal,
    );
    turn2Cell.finish();
    assert.ok(turn2Cell.immediateResult?.includes("COMMIT_CONFIRMATION_REQUIRED"));

    // 5) Hard refusals in Excel (password field & blocked menu) are NEVER bypassed by session grant!
    excelInspection = { ok: true, role: "AXTextField", subrole: "AXSecureTextField", label: "Password", isSecure: true };
    const secureClick = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope2,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.3,0.3"],
        env,
      },
      signal,
    );
    secureClick.finish();
    assert.ok(secureClick.immediateResult);
    assert.equal((JSON.parse(secureClick.immediateResult) as { error: { code: string } }).error.code, "BLOCKED_ACTION");

    excelInspection = { ok: true, role: "AXMenuItem", label: "Quit", isButtonLike: true };
    const quitClick = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope2,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.1,0.1"],
        env,
      },
      signal,
    );
    quitClick.finish();
    assert.ok(quitClick.immediateResult);
    assert.equal((JSON.parse(quitClick.immediateResult) as { error: { code: string } }).error.code, "BLOCKED_ACTION");
    excelInspection = { ok: false, errorCode: "INSPECT_TIMEOUT" };

    // 6) Different app (Mail) in the SAME chat STILL pauses!
    activeApp = "mail";
    const mailClick = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope2,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-mail", "--rel-xy", "0.8,0.8"],
        env,
      },
      signal,
    );
    mailClick.finish();
    assert.ok(mailClick.immediateResult, "Session grant for Excel must NOT bypass Mail");
    assert.equal((JSON.parse(mailClick.immediateResult) as { error: { code: string } }).error.code, "COMMIT_CONFIRMATION_REQUIRED");

    // 7) Hardware Escape / chat-key erase immediately clears the session grant!
    activeApp = "excel";
    authority.erase(desktopEraseFilter(undefined, desktopChatKey("chat_excel_session")));
    const scope3 = await authority.begin("chat_excel_session", signal);
    const afterRevoke = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope3,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.2,0.3"],
        env,
      },
      signal,
    );
    afterRevoke.finish();
    assert.ok(afterRevoke.immediateResult, "Chat erase must revoke Excel session grant");
    const cAfterRevoke = parseCommitGateChallenge((JSON.parse(afterRevoke.immediateResult) as { error: { details: unknown } }).error.details)!;
    // Re-grant, then verify Escape (`erase(() => true)`) also clears it!
    const regrant = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope3,
        commitToken: cAfterRevoke.token,
        allowSessionCommit: true,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.2,0.3"],
        env,
      },
      signal,
    );
    regrant.finish();
    authority.erase(() => true);
    const scope4 = await authority.begin("chat_excel_session", signal);
    const afterEscape = await authority.prepare(
      {
        kind: "computer-use",
        binaryPath: "/bin/true",
        desktopScope: scope4,
        agentDesktopHome: dir,
        tmpDir: dir,
        args: ["--headed", "mouse-click", "--window-id", "w-excel", "--rel-xy", "0.2,0.3"],
        env,
      },
      signal,
    );
    afterEscape.finish();
    assert.ok(afterEscape.immediateResult, "Global Escape erase must revoke Excel session grant");
  } finally {
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2: RunSession enforces click-only desktopSession auto-approve for both Full Control commit-gate and ask-every modes", async () => {
  const dir = makeTempDir("unswitch-p2-e2e-session-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  setHostCapabilities(host.capabilities);

  const winBridge = makeTestWinBridgeIfNeeded();
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return {
          apps: [
            { pid: 5100, bundle_id: "com.microsoft.Excel", name: "Microsoft Excel", policy: 0 },
            { pid: 5200, bundle_id: "com.apple.mail", name: "Mail", policy: 0 },
          ],
          frontmost_pid: 5100,
        };
      }
      return {
        windows: [
          {
            id: "w-xl",
            pid: 5100,
            app: "Microsoft Excel",
            bundle_id: "com.microsoft.Excel",
            title: "Sheet1.xlsx",
            focused: true,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
          },
          {
            id: "w-ml",
            pid: 5200,
            app: "Mail",
            bundle_id: "com.apple.mail",
            title: "Inbox",
            focused: false,
            bounds: { x: 0, y: 0, width: 900, height: 700 },
          },
        ],
      };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
    undefined,
    async () => ({ ok: false, errorCode: "INSPECT_TIMEOUT" }),
    { hostPlatform: "darwin" },
  );

  const signal = new AbortController().signal;
  const scope = await authority.begin("chat_excel_e2e", signal);
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.begin" ? scope : undefined),
  } as Parameters<typeof _setBrokerClientForTest>[0]);

  let executedClicks = 0;
  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    brokerVerifiesTargets: true,
    runCommand: async (_binary, args, opts) => {
      const prep = await authority.prepare(
        {
          kind: "computer-use",
          binaryPath: "/bin/true",
          desktopScope: scope,
          ...(opts?.commitToken ? { commitToken: opts.commitToken } : {}),
          ...(opts?.allowSessionCommit ? { allowSessionCommit: true } : {}),
          agentDesktopHome: dir,
          tmpDir: dir,
          args,
          env,
        },
        signal,
      );
      try {
        if (prep.immediateResult) {
          const parsed = JSON.parse(prep.immediateResult) as Record<string, unknown>;
          return {
            ok: parsed.ok === true,
            command: args[0],
            data: parsed.data as Record<string, unknown> | undefined,
            error: parsed.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined,
            errorCode: (parsed.error as { code?: string } | undefined)?.code,
            retrySafe: false,
            needsFreshSnapshot: false,
            rawStdout: prep.immediateResult,
          };
        }
        const verb = args[0] === "--headed" ? args[1] : args[0];
        let out: Record<string, unknown> = { ok: true, command: verb, data: { session_id: "s-xl" } };
        if (verb === "list-windows") {
          out = {
            ok: true,
            command: "list-windows",
            data: {
              windows: [
                { id: "w-xl", pid: 5100, app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", title: "Sheet1.xlsx", focused: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
                { id: "w-ml", pid: 5200, app: "Mail", bundle_id: "com.apple.mail", title: "Inbox", focused: false, bounds: { x: 0, y: 0, width: 900, height: 700 } },
              ],
            },
          };
        } else if (verb === "mouse-click") {
          executedClicks++;
        }
        const filtered = prep.filter ? prep.filter(JSON.stringify(out), 0) : JSON.stringify(out);
        const parsed = JSON.parse(filtered) as Record<string, unknown>;
        return {
          ok: parsed.ok === true,
          command: verb,
          data: parsed.data as Record<string, unknown> | undefined,
          retrySafe: false,
          needsFreshSnapshot: false,
          rawStdout: filtered,
        };
      } finally {
        prep.finish();
      }
    },
  });

  const state = user(LOCAL_USER);
  const prevFastforward = state.enabledExtensions.fastforward;
  state.enabledExtensions.fastforward = true;
  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(plugin, { computerUseEnabled: true, computerUseAccess: "full-control", allowPhysicalInput: true });
  const tools = desktopTools(plugin, sessions, {
    postActionSettleMs: 0,
    nativeCaptureReady: () => false,
    captureRedacted: async () => null,
  });
  const chat = makeTestChat("chat_excel_e2e", "Excel Multi-Cell E2E");
  state.chats.push(chat);
  sessions.grantFullControlConsent(chat.id, modelSelectionKey({ provider: "openai", id: "gpt-4o" }));

  const seenCards: ApprovalPart[] = [];
  let activeSession: RunSession | null = null;
  const unsubscribe = subscribe(LOCAL_USER, (ev) => {
    if (ev.type === "part.upsert" && ev.chatId === chat.id && ev.part.type === "approval" && ev.part.status === "pending") {
      seenCards.push(ev.part);
      queueMicrotask(() => {
        if (!activeSession) return;
        // Voice and deny must NEVER be allowed to set desktopSession:true!
        assert.equal(activeSession.canDecide({ partId: ev.part.id, decision: "approve", via: "voice", desktopSession: true }), false);
        assert.equal(activeSession.canDecide({ partId: ev.part.id, decision: "deny", via: "click", desktopSession: true }), false);
        const reusable = ev.part.type === "approval" && ev.part.desktopSession?.scope === "actions";
        assert.equal(activeSession.canDecide({ partId: ev.part.id, decision: "approve", via: "click", desktopSession: true }), reusable);
        activeSession.decide({ partId: ev.part.id, decision: "approve", via: "click", ...(reusable ? { desktopSession: true } : {}) });
      });
    }
  });

  try {
    const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-4o", name: "GPT-4o" }, tools);
    activeSession = session;
    await session.callTool("xl-list", "desktop_list_windows", {}, signal);

    // Sensitive actions cannot issue session grants.
    const click1 = await session.callTool("xl-c1", "desktop_click", { window_id: "w-xl", x: 0.2, y: 0.3 }, signal);
    assert.equal(click1.isError, false);
    assert.equal(seenCards.length, 1);
    assert.equal(seenCards[0]!.desktopSession, undefined);
    assert.ok(!seenCards[0]!.savedDesktopSession);

    const click2 = await session.callTool("xl-c2", "desktop_click", { window_id: "w-xl", x: 0.4, y: 0.5, modifiers: ["cmd"] }, signal);
    assert.equal(click2.isError, false);
    assert.equal(seenCards.length, 2, "Each unverified control needs fresh review");
    assert.equal(executedClicks, 2);

    // Part B: Switch to `ask-every` mode -> first Excel click offers `scope: "actions"`, checking it skips cards 2 & 3 for Excel while Mail still asks!
    setHostCapabilities({
      desktop: { enabled: true, readOnly: false, fullControl: false, commitGate: true, physical: true, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    updateSettings(plugin, { computerUseEnabled: true, computerUseAccess: "ask-every", allowPhysicalInput: true });

    const askClick1 = await session.callTool("xl-ask-1", "desktop_click", { window_id: "w-xl", x: 0.25, y: 0.35 }, signal);
    assert.equal(askClick1.isError, false);
    assert.equal(seenCards.length, 4);
    assert.deepEqual(seenCards[2]!.desktopSession, { app: "Microsoft Excel", scope: "actions" });
    assert.equal(seenCards[2]!.savedDesktopSession, true);

    const askClick2 = await session.callTool("xl-ask-2", "desktop_click", { window_id: "w-xl", x: 0.45, y: 0.55, modifiers: ["cmd"] }, signal);
    assert.equal(askClick2.isError, false);
    const askClick3 = await session.callTool("xl-ask-3", "desktop_click", { window_id: "w-xl", x: 0.65, y: 0.75, modifiers: ["cmd"] }, signal);
    assert.equal(askClick3.isError, false);
    assert.equal(seenCards.length, 6, "Ordinary session grants never suppress sensitive review");

    // Different app (Mail) in `ask-every` still prompts!
    const mailTool = tools.find((t) => t.name === "desktop_click")!;
    const mailReview = mailTool.review!({ window_id: "w-ml", x: 0.5, y: 0.5 }, { userId: LOCAL_USER, chatId: chat.id, chatTitle: "", projectId: null, memoryAllowed: false });
    assert.equal(mailReview.outcome, "ask");
    assert.deepEqual(mailReview.request.desktopSession, { app: "Mail", scope: "actions" });

    // Forgetting session consent (Escape / revoke) restores prompts for Excel immediately.
    sessions.forgetSessionActionConsent(chat.id);
    const excelAfterReset = mailTool.review!({ window_id: "w-xl", x: 0.5, y: 0.5 }, { userId: LOCAL_USER, chatId: chat.id, chatTitle: "", projectId: null, memoryAllowed: false });
    assert.equal(excelAfterReset.outcome, "ask");
  } finally {
    unsubscribe();
    await sessions.endRun(chat.id);
    state.chats = state.chats.filter((c) => c.id !== chat.id);
    state.enabledExtensions.fastforward = prevFastforward;
    _setBrokerClientForTest(null);
    setHostCapabilities();
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Excel fixes: desktopCommand validates find flags, snapshot --root preserves sibling refs & omits window_id cleanly, and error messages are actionable", async () => {
  // 1) desktopCommand accepts new find flags (--timeout-ms, --limit, --native-id, --value, --root) and rejects bad bounds.
  const findByCell = desktopCommand(["find", "--timeout-ms", "10000", "--limit", "50", "--root", "@s1:e4", "--role", "cell", "--native-id", "B7"]);
  assert.equal(findByCell.verb, "find");
  assert.equal(findByCell.ref, "@s1:e4");
  assert.equal(desktopCommand(["find", "--window-id", "w-1", "--value", "event", "--timeout-ms", "8000", "--limit", "25"]).verb, "find");
  assert.throws(() => desktopCommand(["find", "--window-id", "w-1", "--limit", "0"]));
  assert.throws(() => desktopCommand(["find", "--window-id", "w-1", "--limit", "101"]));
  assert.throws(() => desktopCommand(["find", "--window-id", "w-1", "--timeout-ms", "20000"]));

  // 2) Actionable error messages for ACTION_FAILED / INVALID_ARGS / INTERNAL.
  assert.match(desktopErrorMessage("snapshot", "read", "ACTION_FAILED"), /desktop_screenshot/i);
  assert.match(desktopErrorMessage("snapshot", "read", "INVALID_ARGS"), /qualified ref/i);
  assert.match(desktopErrorMessage("find", "read", "INTERNAL"), /Accessibility error/i);

  // 3) DesktopAuthority: `--root` subtree drill tolerates omitted `window.id` in response and preserves outer sibling refs!
  const dir = makeTempDir("unswitch-root-drill-");
  const host = new HostPermissions(dir, () => {}, async () => {}, async () => {}, TEST_SIGNER);
  await host.setCapabilities({ enabled: true, readOnly: false, fullControl: true, physical: true });
  const winBridge = makeTestWinBridgeIfNeeded();
  const authority = new DesktopAuthority(
    host,
    dir,
    async (verb) => {
      if (verb === "list-apps") {
        return { apps: [{ pid: 6100, bundle_id: "com.microsoft.Excel", name: "Microsoft Excel", policy: 0 }], frontmost_pid: 6100 };
      }
      return {
        windows: [{ id: "w-sheet", pid: 6100, app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", title: "Events.xlsx", focused: true }],
      };
    },
    undefined,
    undefined,
    undefined,
    winBridge,
  );
  const signal = new AbortController().signal;
  const env = { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir, AGENT_DESKTOP_HOME: dir };
  try {
    const scope = await authority.begin("chat_root_drill", signal);
    const snap1 = await authority.prepare(
      { kind: "computer-use", binaryPath: "/bin/true", desktopScope: scope, agentDesktopHome: dir, tmpDir: dir, args: ["snapshot", "-i", "--compact", "--window-id", "w-sheet"], env },
      signal,
    );
    snap1.filter!(
      JSON.stringify({
        ok: true,
        command: "snapshot",
        data: {
          app: "Microsoft Excel",
          window: { id: "w-sheet", title: "Events.xlsx" },
          snapshot_id: "s1",
          tree: {
            ref_id: "@s1:root",
            role: "window",
            name: "Events.xlsx",
            children: [
              { ref_id: "@s1:e1", role: "table", name: "Sheet1" },
              { ref_id: "@s1:e2", role: "textfield", name: "Name Box" },
            ],
          },
        },
      }),
      0,
    );
    snap1.finish();

    // Subtree drill with `--root @s1:e1` omitting `window` in CLI output must succeed AND keep outer ref `@s1:e2`!
    const drill = await authority.prepare(
      { kind: "computer-use", binaryPath: "/bin/true", desktopScope: scope, agentDesktopHome: dir, tmpDir: dir, args: ["snapshot", "-i", "--compact", "--timeout-ms", "8000", "--root", "@s1:e1"], env },
      signal,
    );
    const drillFiltered = drill.filter!(
      JSON.stringify({
        ok: true,
        command: "snapshot",
        data: {
          app: "Microsoft Excel",
          snapshot_id: "s1",
          tree: { ref_id: "@s1:e10", role: "cell", name: "Event A" },
        },
      }),
      0,
    );
    drill.finish();
    assert.equal((JSON.parse(drillFiltered) as { ok: boolean }).ok, true);

    // Outer sibling ref `@s1:e2` must STILL be recognized by broker!
    const clickOuter = await authority.prepare(
      { kind: "computer-use", binaryPath: "/bin/true", desktopScope: scope, agentDesktopHome: dir, tmpDir: dir, args: ["click", "@s1:e2"], env },
      signal,
    );
    clickOuter.finish();
    assert.equal(clickOuter.immediateResult, undefined);
  } finally {
    winBridge?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4) desktop_find tool sends --timeout-ms 10000 --limit 50, omits --window-id when root is passed, and forwards --native-id/--value.
  const seenCliArgs: string[][] = [];
  const sessions = new DesktopSessionManager({
    locateBinary: () => "/bin/true",
    keepaliveMs: 0,
    brokerVerifiesTargets: true,
    runCommand: async (_bin, args) => {
      seenCliArgs.push(args);
      if (args[0] === "session") return { ok: true, data: { session_id: "s-find" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
      if (args[0] === "list-windows") {
        return {
          ok: true,
          data: { windows: [{ id: "w-sheet", pid: 6100, app: "Microsoft Excel", bundle_id: "com.microsoft.Excel", title: "Events.xlsx", focused: true }] },
          retrySafe: false,
          needsFreshSnapshot: false,
          rawStdout: "",
        };
      }
      return {
        ok: true,
        data: { app: "Microsoft Excel", matches: [{ ref_id: "@s1:e7", role: "cell", name: "B7", value: "Event" }] },
        retrySafe: false,
        needsFreshSnapshot: false,
        rawStdout: "",
      };
    },
  });
  _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.begin" ? `${desktopChatKey("chat_find_test")}-00000000-0000-4000-8000-000000000001` : undefined),
  } as Parameters<typeof _setBrokerClientForTest>[0]);
  setHostCapabilities({
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
    paused: false,
  });
  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
  updateSettings(plugin, { computerUseEnabled: true, computerUseAccess: "full-control", allowPhysicalInput: true });
  try {
    sessions.grantFullControlConsent("chat_find_test");
    const tools = desktopTools(plugin, sessions, { nativeCaptureReady: () => false, captureRedacted: async () => null });
    const listTool = tools.find((t) => t.name === "desktop_list_windows")!;
    const findTool = tools.find((t) => t.name === "desktop_find")!;
    const ctx = { userId: LOCAL_USER, chatId: "chat_find_test", chatTitle: "", projectId: null, memoryAllowed: false };
    await listTool.run({}, ctx, signal);
    sessions.recordRefs("chat_find_test", new Map([["@s1:e1", { role: "table", label: "Sheet1", secure: false, disabled: false, readonly: false }]]), {
      app: "Microsoft Excel",
      bundleId: "com.microsoft.Excel",
      windowId: "w-sheet",
      windowTitle: "Events.xlsx",
    });
    await findTool.run({ root: "@s1:e1", role: "cell", native_id: "B7", value: "Event" }, ctx, signal);
    const findCall = seenCliArgs.find((a) => a[0] === "find");
    assert.ok(findCall);
    assert.ok(findCall.includes("--timeout-ms") && findCall.includes("10000"));
    assert.ok(findCall.includes("--limit") && findCall.includes("50"));
    assert.ok(findCall.includes("--root") && findCall.includes("@s1:e1"));
    assert.ok(!findCall.includes("--window-id"), "find with --root must omit --window-id");
    assert.ok(findCall.includes("--native-id") && findCall.includes("B7"));
    assert.ok(findCall.includes("--value") && findCall.includes("Event"));
  } finally {
    await sessions.endRun("chat_find_test");
    _setBrokerClientForTest(null);
    setHostCapabilities();
  }
});
