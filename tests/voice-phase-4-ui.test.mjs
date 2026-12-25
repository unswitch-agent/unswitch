// End-to-end UI & Rule 5 security verification for Phase 4 interruptible local voice barge-in.
// Mounts the real `VoiceMode` React dialog + `useVoiceSession` + `MicCapture` + `SpeechPlayer`.
// Tests:
// 1. Speech during running desktop actions holds actions immediately and routes stop ("stop"/"parar"/"спри") or redirect.
// 2. Background/video audio saying "yes" or "send" during barge-in or across a commit-card open boundary NEVER approves.
// 3. Noise transcripts release the hold without stopping or redirecting.
// 4. Mute barge-in button disables barge-in listening during desktop runs.
// 5. After a commit card opens and its prompt finishes playing, ONLY fresh decision-mode speech for that card can approve.

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

function voiceSine(durationMs, amp = 0.14, freqHz = 350, sampleRate = 16_000) {
  const n = Math.round((sampleRate * durationMs) / 1000);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  return out;
}

function silence(durationMs, sampleRate = 16_000) {
  return new Float32Array(Math.round((sampleRate * durationMs) / 1000));
}

function concatAudio(...parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

test("Phase 4 UI: barge-in holds/stops/redirects, video saying yes/send across card boundary NEVER approves, and mute toggle works", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const domKeys = [
    "window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter",
    "MutationObserver", "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame",
    "cancelAnimationFrame", "localStorage",
  ];
  const saved = domKeys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const k of domKeys) Object.defineProperty(globalThis, k, { configurable: true, value: window[k] });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  let capture;
  let nextTranscript = "";
  let transcribeGate = null;
  const holdCalls = [];
  const redirectCalls = [];
  const stopCalls = [];
  const decisionCalls = [];
  const spoken = [];

  t.mock.method(MicCapture.prototype, "start", async function () {
    capture = this;
  });

  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16_000;
    currentTime = 0;
    outputLatency = 0;
    async resume() {}
    async close() {}
    async decodeAudioData(data) {
      return { duration: 0.02, text: new TextDecoder().decode(data) };
    }
    createBufferSource() {
      return {
        connect() {},
        stop() {},
        start() {
          setTimeout(() => this.onended?.(), 25);
        },
      };
    }
  };
  globalThis.AudioContext = window.AudioContext;

  const chatId = "voice-bargein-chat";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.startsWith("/api/voice/status")) {
      return Response.json({
        ready: true,
        stage: "ready",
        provider: "kokoro",
        voice: "af_heart",
        voices: [{ id: "af_heart", name: "Heart", locale: "en" }],
      });
    }
    if (url === "/api/voice/speak") {
      const body = JSON.parse(options.body);
      spoken.push(body.text);
      return new Response(new TextEncoder().encode(body.text));
    }
    if (url.startsWith("/api/voice/transcribe")) {
      const text = nextTranscript;
      if (transcribeGate) await transcribeGate;
      return Response.json({ text });
    }
    if (url === `/api/chats/${chatId}/voice-hold`) {
      const body = JSON.parse(options.body);
      holdCalls.push(body);
      return Response.json({ ok: true, held: body.held });
    }
    if (url === `/api/chats/${chatId}/voice-redirect`) {
      const body = JSON.parse(options.body);
      redirectCalls.push(body);
      return Response.json({ ok: true, mode: "steered", completedSteps: [] }, { status: 202 });
    }
    if (url === `/api/chats/${chatId}/stop`) {
      stopCalls.push(chatId);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  t.mock.method(api, "decide", async (id, body) => {
    decisionCalls.push({ id, ...body });
  });
  t.mock.method(api, "stop", async (id) => {
    stopCalls.push(id);
    return { ok: true };
  });

  const desktopActivity = {
    type: "activity",
    id: "act-1",
    tool: "desktop_act_batch",
    app: "desktop",
    label: "Running 3 desktop actions",
    status: "running",
  };

  const setDesktopRunning = (extraParts = []) => {
    useApp.getState().set({
      voiceFor: chatId,
      chats: [{ id: chatId, running: true }],
      messages: {
        [chatId]: [
          {
            id: "asst-1",
            chatId,
            role: "assistant",
            status: "streaming",
            parts: [desktopActivity, ...extraParts],
          },
        ],
      },
    });
  };

  const commitCard = {
    type: "approval",
    id: "commit-1",
    kind: "send",
    status: "pending",
    app: "desktop",
    title: 'Click "Send" in Mail?',
    fields: [
      { label: "App", value: "Mail" },
      { label: "Target", value: "Send (AXButton)" },
    ],
    desktopSession: { app: "Mail", scope: "commit-gate" },
  };

  setDesktopRunning();
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().set({ voiceFor: null });
    dom.window.close();
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
  });

  await act(async () => {
    root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode))));
  });
  await delay(50);
  assert.ok(capture, "MicCapture must initialize");

  // 1) Noise transcript during desktop actions: speech onset immediately holds, then noise releases hold without stop/redirect!
  nextTranscript = "[BLANK_AUDIO]";
  await act(async () => {
    capture.inject(concatAudio(voiceSine(220), silence(560)));
  });
  await delay(40);
  assert.equal(holdCalls.some((c) => c.held === true), true, "Speech onset in barge-in mode must immediately hold actions");
  assert.equal(holdCalls.at(-1)?.held, false, "Noise transcript must release the desktop hold");
  assert.equal(stopCalls.length, 0);
  assert.equal(redirectCalls.length, 0);

  // 2) CRITICAL RULE 5: Video/speaker audio saying "yes" or "send" while desktop actions run -> NEVER approves,
  //    and when a commit card opens WHILE barge-in transcription of "yes" is in-flight, the transcript is DROPPED!
  let releaseTranscribe;
  transcribeGate = new Promise((resolve) => {
    releaseTranscribe = resolve;
  });
  nextTranscript = "yes";
  await act(async () => {
    capture.inject(concatAudio(voiceSine(220), silence(560)));
  });
  await delay(20);
  // Commit card opens mid-transcription!
  await act(async () => {
    setDesktopRunning([commitCard]);
  });
  releaseTranscribe();
  transcribeGate = null;
  await delay(60);
  assert.equal(decisionCalls.length, 0, "In-flight barge-in 'yes' straddling card-open boundary MUST NEVER approve");

  // Also verify speech straddling card-open BEFORE silence ends is discarded by setListening(false)!
  await act(async () => {
    setDesktopRunning();
  });
  await delay(40);
  nextTranscript = "send";
  await act(async () => {
    // Start speech in barge-in mode (no closing silence yet)
    capture.inject(voiceSine(240));
  });
  await act(async () => {
    // Card opens mid-utterance -> capture switches to mic OFF and discards partial clip
    setDesktopRunning([commitCard]);
  });
  await act(async () => {
    // Closing silence arrives while card prompt is speaking -> ignored!
    capture.inject(silence(600));
  });
  await delay(40);
  assert.equal(decisionCalls.length, 0, "Partial barge-in 'send' clip across card boundary MUST NEVER approve");

  // Wait for spoken approval prompt + echo tail to finish -> ONLY fresh decision-mode speech approves!
  await delay(220);
  nextTranscript = "yes";
  await act(async () => {
    capture.inject(concatAudio(voiceSine(200), silence(650)));
  });
  await delay(60);
  assert.equal(decisionCalls.length, 1, "Fresh spoken 'yes' AFTER prompt playback in decision mode approves the card");
  assert.equal(decisionCalls[0].decision, "approve");
  assert.equal(decisionCalls[0].via, "voice");

  // 3) Return to running desktop actions -> spoken localized "Parar" stops the turn!
  await act(async () => {
    setDesktopRunning();
  });
  await delay(50);
  holdCalls.length = 0;
  stopCalls.length = 0;
  nextTranscript = "Parar";
  await act(async () => {
    capture.inject(concatAudio(voiceSine(220), silence(560)));
  });
  await delay(50);
  assert.ok(stopCalls.length >= 1, "Localized spoken 'Parar' must cancel the running turn");
  assert.equal(holdCalls.some((c) => c.held === false && c.cancelActive === true), true, "Stop must release hold with cancelActive");

  // 4) Spoken correction/redirection routes to POST /api/chats/:id/voice-redirect!
  redirectCalls.length = 0;
  nextTranscript = "Actually click column B instead";
  await act(async () => {
    capture.inject(concatAudio(voiceSine(240), silence(560)));
  });
  await delay(50);
  assert.equal(redirectCalls.length, 1, "Substantive barge-in utterance must call voice-redirect");
  assert.equal(redirectCalls[0].text, "Actually click column B instead");
  assert.equal(decisionCalls.length, 1, "Redirection must never trigger an approval decision");

  // 5) Quick Mute barge-in toggle button disables barge-in listening cleanly
  const muteBtn = Array.from(document.querySelectorAll("button")).find((b) =>
    /Mute voice interrupt/i.test(b.textContent ?? ""),
  );
  assert.ok(muteBtn, "Mute voice interrupt button must be rendered while desktop actions run");
  holdCalls.length = 0;
  await act(async () => {
    muteBtn.click();
  });
  await delay(30);
  nextTranscript = "Stop";
  stopCalls.length = 0;
  await act(async () => {
    capture.inject(concatAudio(voiceSine(240), silence(560)));
  });
  await delay(40);
  assert.equal(holdCalls.some((c) => c.held === true), false, "Muted barge-in must not hold actions");
  assert.equal(stopCalls.length, 0, "Muted barge-in must not trigger stop");
});
