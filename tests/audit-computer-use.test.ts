import assert from "node:assert/strict";
import { it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { desktopTools } from "../plugins/fastforward/desktop-tools.ts";
import { desktopChatKey, desktopEraseFilter, desktopScope, eraseDesktopScopes } from "../server/broker/desktop-state.ts";
import { pluginContextFor } from "../server/core/plugins.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { resolveOuraDatetimeRange } from "../plugins/oura/api.ts";
import { setHostCapabilities } from "../plugins/fastforward/settings.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("focuses and freshly verifies a recorded window before keyboard input", async () => {
  const broker = startTestBroker({ simulateDesktopEscape: true });
  await broker.client.call("permissions.capabilities", { desktop: { enabled: true, readOnly: false, physical: true } });
  setHostCapabilities({
    desktop: { enabled: true, readOnly: false, physical: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
    paused: false,
  });
  const ctx = { userId: LOCAL_USER, chatId: "desktop-fixture", chatTitle: "", projectId: null, memoryAllowed: false };
  const commands: string[][] = [];
  let focused = false, showOwn = false, canFocus = true;
  const sessions = new DesktopSessionManager({
    locateBinary: () => "fixture",
    runCommand: async (_binary, args) => {
      commands.push(args);
      if (args[0] === "focus-window") {
        return {
          ok: false,
          errorCode: "POLICY_DENIED",
          error: { code: "POLICY_DENIED", message: "focus-window requires --headed" },
          retrySafe: true,
          needsFreshSnapshot: false,
          rawStdout: "",
        };
      }
      if (args[0] === "--headed" && args[1] === "focus-window") focused = canFocus;
      const windows = [{ id: "w1", app: "Fixture", bundle_id: "test.fixture", title: "Meeting", focused },
        ...(showOwn ? [{ id: "w2", app: "Fixture", bundle_id: "test.fixture", title: "Unswitch — Preferences", focused: false }] : [])];
      return { ok: true, data: args[0] === "list-windows" ? { windows } : { session_id: "fixture" }, retrySafe: false, needsFreshSnapshot: false, rawStdout: "" };
    },
  });
  const plugin = pluginContextFor(LOCAL_USER, "fastforward");
    (await import("../plugins/fastforward/settings.ts")).updateSettings(plugin, { computerUseEnabled: true });
    const tools = desktopTools(plugin, sessions);
  const press = tools.find(t => t.name === "desktop_press")!, wait = tools.find(t => t.name === "desktop_wait")!;
  const list = () => sessions.listWindows(ctx.chatId, { policy: { extraBlocked: [], ownPorts: [] }, record: true });
  const args = { window_id: "w1", keys: "tab" };
  const hostPlatform = process.env.UNSWITCH_HOST_PLATFORM;
  try {
    // On a Mac, a window of the same app that shows Unswitch blocks key presses.
    process.env.UNSWITCH_HOST_PLATFORM = "darwin";
    await list();
    await press.run(args, ctx);
    const keyOps = commands
      .filter(c => c[0] === "press" || c[0] === "list-windows" || (c[0] === "--headed" && c[1] === "focus-window"))
      .map(c => (c[0] === "--headed" ? `${c[0]} ${c[1]}` : c[0]));
    assert.deepEqual(keyOps.slice(-3), ["--headed focus-window", "list-windows", "press"]);
    canFocus = false;
    await assert.rejects(async () => press.run(args, ctx), /focus/);
    showOwn = true;
    await assert.rejects(async () => press.run(args, ctx), /Unswitch/);
    await list();
    assert.equal(press.review!(args, ctx).outcome, "refuse");
    assert.equal(wait.review!({ wait_for_window: "Preferences" }, ctx).outcome, "refuse");
    assert.equal(commands.filter(c => c[0] === "press").length, 1);
    assert.equal(sessions.resolveTarget(ctx.chatId, { app: "Ｔｅｒｍｉｎａｌ" }, { extraBlocked: [], ownPorts: [] }).ok, false);
    assert.equal(sessions.resolveTarget(ctx.chatId, { app: "/Applications/-Fixture.app" }, { extraBlocked: [], ownPorts: [] }).ok, false);
    for (const tool of tools.filter(t => t.name === "desktop_snapshot" || t.name === "desktop_find")) {
      assert.equal(tool.review!({ window_id: "w1", surface: "dock" }, ctx).outcome, "refuse");
      assert.equal(tool.review!({ window_id: "w1", surface: "menu-bar-extras" }, ctx).outcome, "refuse");
    }
  } finally {
    if (hostPlatform === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = hostPlatform;
    await sessions.endRun(ctx.chatId);
    setHostCapabilities({
      desktop: { enabled: false, readOnly: false, physical: false, blocked: [] },
      observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
      paused: false,
    });
    broker.close();
  }
});

it("erases only the intended session, chat, or all desktop sessions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-desktop-fixture-"));
  try {
    const scopes = [desktopScope("one"), desktopScope("one"), desktopScope("two")];
    for (const id of scopes) fs.mkdirSync(path.join(root, "ad-" + id));
    fs.mkdirSync(path.join(root, "other"));
    eraseDesktopScopes(root, desktopEraseFilter(scopes[0], undefined));
    assert.equal(fs.existsSync(path.join(root, "ad-" + scopes[1])), true);
    eraseDesktopScopes(root, desktopEraseFilter(undefined, desktopChatKey("one")));
    assert.deepEqual(fs.readdirSync(root).sort(), ["ad-" + scopes[2], "other"]);
    eraseDesktopScopes(root, desktopEraseFilter(undefined, undefined));
    assert.deepEqual(fs.readdirSync(root), ["other"]);
    assert.throws(() => desktopEraseFilter("not-a-session", undefined));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("accepts explicit ISO offsets and rejects invalid Oura timestamp formats", () => {
  const startDatetime = "2025-04-28T15:30:00-07:00", endDatetime = "2025-04-29T10:30:00Z";
  assert.deepEqual(resolveOuraDatetimeRange({ startDatetime, endDatetime }), { startDatetime, endDatetime });
  for (const value of ["April 28 2025", "2025-04-31T00:00:00Z", "2025-04-28T25:00:00Z"]) {
    assert.throws(() => resolveOuraDatetimeRange({ startDatetime: value, endDatetime }));
  }
});
