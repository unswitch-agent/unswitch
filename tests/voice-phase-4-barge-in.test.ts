// Phase 4 unit & integration tests: barge-in VAD latency/speech-band guard, localized stop/redirect
// classification across en/pt-BR/bg, broker desktop voice hold & bounded release, mid-drag cancellation,
// and standard-vs-Claude-Code redirection with invalidated `@snap:eN` ref stripping.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DesktopAuthority } from "../server/broker/desktop-authority.ts";
import type { DesktopInputHelperClient } from "../server/broker/desktop-input-helper.ts";
import { HostPermissions } from "../server/broker/host-permissions.ts";
import { clearLocalVoiceHolds, isLocalVoiceHeld, setVoiceDesktopHold } from "../server/desktop/voice-hold.ts";
import { redirectRun } from "../server/engine/run.ts";
import type { RunSession } from "../server/engine/session.ts";
import { registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { findChat, LOCAL_USER, user } from "../server/store/db.ts";
import {
  buildVoiceRedirectPrompt,
  isNoiseTranscript,
  isVoiceStopCommand,
  stripInvalidDesktopRefs,
  summarizeCompletedDesktopSteps,
} from "../shared/voice-barge-in.ts";
import { Vad } from "../src/features/voice/vad.ts";
import { MicCapture, type ListenMode } from "../src/features/voice/capture.ts";

process.env.NODE_ENV = "test";

function sineWave(freqHz: number, durationMs: number, amp: number, sampleRate = 16_000): Float32Array {
  const n = Math.round((sampleRate * durationMs) / 1000);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

function silence(durationMs: number, sampleRate = 16_000): Float32Array {
  return new Float32Array(Math.round((sampleRate * durationMs) / 1000));
}

function concatAudio(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

test("Phase 4: barge-in VAD detects speech start within 80 ms, discards brief noise, and rejects out-of-band rumble/chimes", () => {
  const bargeVad = new Vad({
    startMs: 80,
    minSpeechMs: 160,
    endMs: 500,
    minThreshold: 0.022,
    ratio: 3.6,
    padPreRoll: true,
    speechBandGuard: true,
  });

  // 1) Low-frequency fan rumble (30 Hz, ZCR ~0.0037) should NOT trigger barge-in hold!
  const rumbleEvents = bargeVad.push(sineWave(30, 300, 0.08));
  assert.equal(rumbleEvents.some((e) => e.type === "start"), false, "Low-frequency rumble must not trigger barge-in");

  // 2) High-frequency digital chime (5,500 Hz, ZCR ~0.68) should NOT trigger barge-in hold!
  const chimeEvents = bargeVad.push(sineWave(5_500, 300, 0.08));
  assert.equal(chimeEvents.some((e) => e.type === "start"), false, "High-frequency chime must not trigger barge-in");

  // 3) Human voice fundamental (~350 Hz, ZCR ~0.044) triggers start right at 80 ms (4 frames of 20 ms)!
  bargeVad.reset();
  let startAtMs = -1;
  const voice = sineWave(350, 200, 0.12);
  for (let offset = 0; offset + 320 <= voice.length; offset += 320) {
    const evs = bargeVad.push(voice.subarray(offset, offset + 320));
    if (evs.some((e) => e.type === "start")) {
      startAtMs = ((offset + 320) / 16_000) * 1000;
      break;
    }
  }
  assert.ok(startAtMs > 0 && startAtMs <= 100, `Barge-in start should fire in 80-100 ms, got ${startAtMs} ms`);

  // 4) Short burst (100 ms voiced < 160 ms minSpeechMs) followed by 520 ms silence emits discard (releasing hold!)
  bargeVad.reset();
  const shortBurst = concatAudio(sineWave(350, 100, 0.12), silence(560));
  const burstEvents = bargeVad.push(shortBurst);
  assert.equal(burstEvents.some((e) => e.type === "start"), true);
  assert.equal(burstEvents.some((e) => e.type === "discard"), true, "Short noise burst must emit discard to release hold");
  assert.equal(burstEvents.some((e) => e.type === "end"), false);

  // 5) Ordinary conversation VAD still keeps 150 ms start and 800 ms silence tail
  const convVad = new Vad();
  assert.equal(convVad.push(sineWave(350, 100, 0.12)).some((e) => e.type === "start"), false);
  const convClip = concatAudio(sineWave(350, 400, 0.12), silence(600));
  assert.equal(convVad.push(convClip).some((e) => e.type === "end"), false, "Ordinary conversation waits 800 ms, not 500 ms");
});

test("Phase 4: MicCapture tags utterances, speech starts, and discards with exact ListenMode", () => {
  const startedModes: ListenMode[] = [];
  const discardedModes: ListenMode[] = [];
  const endedModes: ListenMode[] = [];
  const fakeCtx = { sampleRate: 16_000 } as AudioContext;
  const cap = new MicCapture(fakeCtx, {
    onLevel: () => undefined,
    onSpeechStart: (mode) => startedModes.push(mode),
    onSpeechDiscard: (mode) => discardedModes.push(mode),
    onUtterance: (_audio, mode) => endedModes.push(mode),
  });

  cap.setListening(true, "barge-in");
  // Short noise burst -> start + discard
  cap.inject(concatAudio(sineWave(350, 100, 0.12), silence(560)));
  assert.deepEqual(startedModes, ["barge-in"]);
  assert.deepEqual(discardedModes, ["barge-in"]);
  assert.deepEqual(endedModes, []);

  // Substantive speech (260 ms voiced + 560 ms quiet) -> start + end("barge-in")
  cap.inject(concatAudio(sineWave(350, 260, 0.12), silence(560)));
  assert.deepEqual(endedModes, ["barge-in"]);

  // Switching to mic off mid-speech discards partial clip and never emits end
  cap.inject(sineWave(350, 200, 0.12));
  cap.setListening(false);
  cap.inject(silence(600));
  assert.deepEqual(endedModes, ["barge-in"]);
});

test("Phase 4: localized stop commands, noise filter, and Claude Code ref-stripping redirection", () => {
  // All 3 locales match standalone stop/cancel
  for (const phrase of [
    "Stop", "stop!", "Cancel.", "Abort", "Please stop",
    "Parar", "Pare!", "Para.", "Cancelar", "Chega",
    "Спри", "Стоп!", "Откажи.", "Прекрати",
  ]) {
    assert.equal(isVoiceStopCommand(phrase), true, `"${phrase}" must match stop command`);
  }

  // Redirections containing "stop" or ordinary corrections do NOT match standalone stop
  for (const redirect of [
    "Stop clicking A1 and select column B instead",
    "Actually click the blue button",
    "Yes",
    "Send",
    "Sim",
    "Да",
    "Pare de clicar aí e clique no botão azul",
    "Спри да кликаш там и избери колона Б",
  ]) {
    assert.equal(isVoiceStopCommand(redirect), false, `"${redirect}" must route as redirection, not pure stop`);
  }

  // Whisper noise markers
  for (const noise of ["", "   ", "[BLANK_AUDIO]", "(music)", "[applause]", "...", "♪"]) {
    assert.equal(isNoiseTranscript(noise), true, `"${noise}" must be treated as noise`);
  }
  assert.equal(isNoiseTranscript("Move it to column C"), false);

  // Completed-step summary & invalidated `@snap:eN` ref stripping for Claude Code restarts
  const steps = summarizeCompletedDesktopSteps([
    { type: "activity", id: "a1", tool: "desktop_list_windows", app: "desktop", label: "Checking open desktop windows", status: "done", summary: "Listed 4 windows" },
    { type: "activity", id: "a2", tool: "desktop_click", app: "desktop", label: "Clicking @s8f3k2p9:e5", status: "done", summary: "Clicked @s8f3k2p9:e5" },
    { type: "activity", id: "a3", tool: "desktop_click", app: "desktop", label: "Clicking @s8f3k2p9:e9", status: "running" },
    { type: "activity", id: "a4", tool: "web_search", app: "web", label: "Searching web", status: "done", summary: "Found 3 results" },
  ]);
  assert.equal(steps.length, 2, "Only completed desktop activities are included");
  assert.ok(steps[1]?.includes("@s8f3k2p9:e5"));

  const strippedPrompt = buildVoiceRedirectPrompt("Click column C instead", steps, { stripRefs: true });
  assert.equal(/@[A-Za-z0-9]+:[A-Za-z0-9_-]+/.test(strippedPrompt), false, "Claude Code restart prompt must strip invalidated @snap:eN refs");
  assert.match(strippedPrompt, /Click column C instead/);
  assert.equal(stripInvalidDesktopRefs("Clicked @s8f3k2p9:e12 and @ab12:e3"), "Clicked element and element");
});

test("Phase 4: broker DesktopAuthority voice hold immediately pauses new batch actions, resumes on noise release, auto-releases on TTL, and cancels mid-drag", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-p4-hold-"));
  const brokerPriv = path.join(dir, "broker-private");
  fs.mkdirSync(brokerPriv, { recursive: true });
  let clicks = 0;
  let cancelCalls = 0;
  let onClickOne: (() => void) | undefined;

  const helper: DesktopInputHelperClient = {
    available: true,
    listApps: async () => null,
    listWindows: async () => null,
    verifyWindow: async (windowId) => ({
      ok: true,
      windowId,
      pid: 5510,
      app: "Microsoft Excel",
      bundleId: "com.microsoft.Excel",
      title: "Budget.xlsx",
      focused: true,
      secureInput: false,
      dialogCount: 0,
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    }),
    inspectTarget: async (req) => ({
      ok: true,
      role: "AXCell",
      label: "Cell",
      isButtonLike: false,
      isCanvasLike: true,
      isSecure: false,
      windowTitle: "Budget.xlsx",
      pid: req.pid,
    }),
    mouseClick: async () => {
      clicks++;
      if (clicks === 1) onClickOne?.();
      return true;
    },
    hover: async () => true,
    drag: async (_req, sig) =>
      await new Promise<boolean>((resolve) => {
        sig?.addEventListener("abort", () => resolve(false), { once: true });
      }),
    mouseWheel: async () => true,
    press: async () => true,
    focusWindow: async () => true,
    cancelAndRelease: async () => {
      cancelCalls++;
    },
    stop: async () => undefined,
  };

  try {
    const signMac = (data: string) => createHmac("sha256", "p4-test-key").update(data).digest("hex");
    const host = new HostPermissions(brokerPriv, () => {}, async () => {}, async () => {}, signMac);
    await host.setCapabilities(
      { enabled: true, physical: true, readOnly: false, fullControl: true, commitGate: true, blocked: [] },
      undefined,
      false,
    );
    const authority = new DesktopAuthority(
      host,
      dir,
      undefined,
      undefined,
      undefined,
      () => undefined,
      undefined,
      () => true,
      undefined,
      { inputHelper: helper, hostPlatform: "darwin" },
    );
    const scope = await authority.begin("chat_p4_hold", new AbortController().signal, false);

    // 1) Hold fires right after click #1 -> click #2 MUST NOT run while held; releasing hold (noise) lets click #2 finish!
    onClickOne = () => {
      authority.setVoiceHold("chat_p4_hold", true, { ttlMs: 3_000 });
    };
    const batchPromise = authority.runBatch(
      {
        scope,
        windowId: "4201",
        actions: [
          { action: "click", x: 0.2, y: 0.2 },
          { action: "click", x: 0.4, y: 0.2 },
        ],
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(clicks, 1, "Second action must stay held while voice hold is active");
    authority.setVoiceHold("chat_p4_hold", false);
    const batchRes = await batchPromise;
    assert.equal(batchRes.ok, true);
    assert.equal(clicks, 2, "Releasing hold on noise allows batch to finish");

    // 2) Mid-drag correction (`setVoiceHold(..., false, { cancelActive: true })`) immediately aborts drag & releases inputs!
    const dragPromise = authority.runBatch(
      {
        scope,
        windowId: "4201",
        actions: [{ action: "drag", x: 0.1, y: 0.1, to_x: 0.8, to_y: 0.8 }],
      },
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 40));
    authority.setVoiceHold("chat_p4_hold", false, { cancelActive: true });
    const dragRes = await dragPromise;
    assert.equal(dragRes.ok, false);
    assert.equal(dragRes.stoppedReason, "aborted");
    assert.ok(cancelCalls >= 1, "Cancelling mid-drag must call cancelAndRelease()");

    // 3) Bounded hold TTL auto-releases even without explicit client release
    await setVoiceDesktopHold("chat_p4_ttl", true, { ttlMs: 500 });
    assert.equal(isLocalVoiceHeld("chat_p4_ttl"), true);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(isLocalVoiceHeld("chat_p4_ttl"), false, "Bounded voice hold must auto-release after TTL");
    clearLocalVoiceHolds();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 4: redirectRun steers standard chats with completed steps and stops+restarts non-steerable Claude Code chats with @snap:eN refs stripped", async () => {
  const state = user(LOCAL_USER);
  const steeredPayloads: string[] = [];
  const restartedPrompts: string[] = [];
  let releaseSteerable!: () => void;
  let releaseClaudeFirst!: () => void;

  const makeStubProvider = (
    id: string,
    displayName: string,
    modelId: string,
    runTurn: ModelProviderAdapter["runTurn"],
  ): ModelProviderAdapter => {
    const info = { id: modelId, name: displayName, provider: id };
    return {
      id,
      displayName,
      order: 99,
      listInfo: async () => ({
        id,
        name: displayName,
        product: displayName,
        tagline: "Test provider",
        routes: [],
        status: "ready",
        models: [info],
      }),
      allModels: () => [info],
      modelInfo: () => info,
      verify: async () => ({ ok: true }),
      removeKey: async () => undefined,
      completeOnce: async () => "",
      runTurn,
    };
  };

  registerModelProvider(
    makeStubProvider("p4-steerable", "P4 Steerable", "m-steer", async (ctx) => {
      const session = ctx.session as RunSession;
      (session.current.parts ??= []).push({
        type: "activity",
        id: "act_steer_1",
        tool: "desktop_click",
        app: "desktop",
        label: "Clicking @s8f3k2p9:e5",
        status: "done",
        summary: "Clicked @s8f3k2p9:e5",
      });
      ctx.setSteer(async (content) => {
        steeredPayloads.push(content);
        releaseSteerable();
        return true;
      });
      await new Promise<void>((resolve) => {
        releaseSteerable = resolve;
        session.onStop(resolve);
      });
      return { failure: null };
    }),
  );

  let claudeTurnCount = 0;
  registerModelProvider(
    makeStubProvider("p4-claude-like", "P4 Claude-Like", "m-claude", async (ctx, mode) => {
      const session = ctx.session as RunSession;
      claudeTurnCount++;
      if (claudeTurnCount === 1) {
        // Non-steerable provider (never calls ctx.setSteer, just like Claude Code CLI)
        (session.current.parts ??= []).push({
          type: "activity",
          id: "act_cl_1",
          tool: "desktop_click",
          app: "desktop",
          label: "Clicked cell @s9a1b2c3:e7",
          status: "done",
          summary: "Clicked @s9a1b2c3:e7 in Excel",
        });
        await new Promise<void>((resolve) => {
          releaseClaudeFirst = resolve;
          session.onStop(resolve);
        });
        return { failure: null };
      }
      restartedPrompts.push(mode.content);
      return { failure: null };
    }),
  );

  const makeChat = (id: string, provider: string, modelId: string) => {
    const existing = findChat(state, id);
    if (!existing) {
      state.chats.unshift({
        id,
        privateSources: [],
        title: "Voice redirect test",
        projectId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: { provider, id: modelId },
        thinkingEffort: null,
        pinned: false,
        memoryPaused: true,
        running: false,
        waiting: null,
        preview: "",
      });
      state.messages[id] = [];
      state.transcripts[id] = [];
    }
  };

  const { sendMessage } = await import("../server/engine/run.ts");

  // 1) Standard steerable chat
  makeChat("chat_p4_steer", "p4-steerable", "m-steer");
  const start1 = sendMessage(LOCAL_USER, "chat_p4_steer", { text: "Select column A", viaVoice: true });
  assert.equal(start1.ok, true);
  await new Promise((r) => setTimeout(r, 40));
  const redir1 = await redirectRun(LOCAL_USER, "chat_p4_steer", "Actually select column B", { viaVoice: true });
  assert.equal(redir1.ok, true);
  if (redir1.ok) assert.equal(redir1.mode, "steered");
  assert.equal(steeredPayloads.length, 1);
  assert.match(steeredPayloads[0]!, /Actually select column B/);
  assert.match(steeredPayloads[0]!, /Clicked @s8f3k2p9:e5/);

  // 2) Non-steerable Claude Code-like chat: stops turn #1, waits for cleanup, starts turn #2 with @snap:eN refs stripped!
  makeChat("chat_p4_claude", "p4-claude-like", "m-claude");
  const start2 = sendMessage(LOCAL_USER, "chat_p4_claude", { text: "Click column A", viaVoice: true });
  assert.equal(start2.ok, true);
  await new Promise((r) => setTimeout(r, 40));
  const redir2 = await redirectRun(LOCAL_USER, "chat_p4_claude", "No, click column C", { viaVoice: true });
  assert.equal(redir2.ok, true);
  if (redir2.ok) assert.equal(redir2.mode, "restarted");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(restartedPrompts.length, 1);
  assert.match(restartedPrompts[0]!, /No, click column C/);
  assert.equal(/@[A-Za-z0-9]+:[A-Za-z0-9_-]+/.test(restartedPrompts[0]!), false, "Invalidated @snap:eN refs must be stripped for fresh Claude Code turn");
  releaseClaudeFirst?.();
});
