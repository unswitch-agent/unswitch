import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DesktopSessionManager } from "../plugins/fastforward/core/agent-desktop.ts";
import { createFastForwardLiveDesktopHooks } from "../plugins/fastforward/live-desktop-hooks.ts";
import { LiveDesktopIndicator } from "../plugins/fastforward/live-desktop-indicator.ts";
import { setHostCapabilities } from "../plugins/fastforward/settings.ts";

const chat = "chat_indicator_fixture";

function fixture() {
  const calls: string[] = [];
  const lost: string[] = [];
  const host = { visible: async () => true };
  const indicator = new LiveDesktopIndicator({
    locale: () => "en",
    show: async (cue) => {
      assert.equal(cue.active, true);
      assert.equal(cue.liveDesktop, true);
      assert.equal(cue.escHint, "Esc to stop");
      calls.push(cue.label);
      return host.visible();
    },
    restore: () => calls.push("restore"),
    lost: (id) => lost.push(id),
  });
  const sessions = new DesktopSessionManager({ keepaliveMs: 0, brokerVerifiesTargets: false });
  const hooks = createFastForwardLiveDesktopHooks({
    indicator, sessions, pluginEnabled: () => true,
    localContext: () => ({
      userId: "fixture", locale: "en", getSetting: () => undefined,
      setSetting: () => undefined, notifyCatalogChanged: () => undefined,
    }),
  });
  return { hooks, indicator, host, calls, lost, sessions };
}

it("shows the native sharing warning before connecting, even without a desktop action or a visible tab", async (t) => {
  setHostCapabilities({
    paused: false,
    desktop: { enabled: true, readOnly: false, fullControl: true, commitGate: true, physical: true, liveStreaming: true, blocked: [] },
    observer: { prompt: false, typed: false, ghost: false, endpoint: "" },
  });
  t.after(() => setHostCapabilities());
  const { hooks, indicator, calls, lost, sessions } = fixture();
  const signal = new AbortController().signal;
  await hooks.beforeConnect?.(chat, signal);
  assert.deepEqual(calls, ["Sharing screen with Google Gemini"]);
  await hooks.onSessionStarted?.(chat, ["Notes"], "glive_fixture", signal);
  assert.equal(sessions.activeState.active, false);
  assert.equal(indicator.active, true);
  hooks.onSharingState?.(chat, "sharing");
  hooks.onSharingState?.(chat, "paused");
  hooks.onSharingState?.(chat, "paused");
  hooks.onSharingState?.(chat, "reconnecting");
  hooks.onSharingState?.(chat, "sharing");
  await hooks.onSessionEnded?.("other_chat");
  assert.equal(indicator.active, true);
  await hooks.onSessionEnded?.(chat);
  assert.equal(indicator.active, false);
  hooks.onSharingState?.(chat, "paused");
  assert.deepEqual(lost, []);
  assert.deepEqual(calls, [
    "Sharing screen with Google Gemini", "Google Gemini · Screen sharing paused",
    "Google Gemini · Reconnecting screen sharing", "Sharing screen with Google Gemini", "restore",
  ]);
});

it("fails closed when the native warning cannot be shown or the owner cancels during startup", async () => {
  const { host, indicator, calls } = fixture();
  const abort = new AbortController();
  host.visible = async () => false;
  await assert.rejects(indicator.start(chat, abort.signal), /screen sharing indicator/);
  assert.equal(indicator.active, false);
  host.visible = async () => { abort.abort(); return true; };
  await assert.rejects(indicator.start(chat, abort.signal), { name: "AbortError" });
  assert.equal(indicator.active, false);
  assert.deepEqual(calls, [
    "Sharing screen with Google Gemini", "restore", "Sharing screen with Google Gemini", "restore",
  ]);
});

it("requests shutdown on native failure but ignores a late failure from a previous session", async () => {
  const { host, indicator, lost } = fixture();
  const signal = new AbortController().signal;
  await indicator.start(chat, signal);
  host.visible = async () => false;
  indicator.update(chat, "paused");
  await setImmediate();
  assert.deepEqual(lost, [chat]);
  indicator.update(chat, "sharing");
  indicator.end(chat);
  host.visible = async () => true;
  await indicator.start(chat, signal);
  await setImmediate();
  assert.deepEqual(lost, [chat]);
  assert.equal(indicator.active, true);
  indicator.end(chat);
});
