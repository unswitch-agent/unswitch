// Exercise the actual Voice Mode buttons, captures, playback and event stream. No real devices or network.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

async function setup(t, { delayPermission = false, engineReady } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const restore = [];
  function replace(obj, key, value) {
    const original = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { configurable: true, value });
    restore.push(() => original ? Object.defineProperty(obj, key, original) : delete obj[key]);
  }
  for (const k of ["window", "document", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "HTMLMediaElement",
    "Event", "CustomEvent", "KeyboardEvent", "localStorage", "Node", "NodeFilter", "MutationObserver", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame"]) replace(globalThis, k, window[k]);
  replace(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { applyServerEvent } = await import("../src/lib/events.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const chatId = "chat_handoff";
  const state = { chatId, sessionId: "glive_handoff", mediaGeneration: 1, phase: "live", selectedApps: ["Notes"], paused: false };
  const tracks = [], transcriptions = [], starts = [], playback = [], unexpected = [], inventory = [];
  const permission = Promise.withResolvers(), transcript = Promise.withResolvers();
  const gates = { apps: null, failStart: false, heartbeats: [], controls: [] };
  const open = () => tracks.filter(track => !track.stopped);
  const node = () => ({ connect() {}, disconnect() {} });
  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16_000;
    currentTime = 1;
    outputLatency = 0;
    async resume() {}
    async close() { this.state = "closed"; }
    async decodeAudioData() { return { duration: 1 }; }
    createMediaStreamSource(stream) { this.track = stream.getTracks()[0]; return node(); }
    createGain() { return { ...node(), gain: {} }; }
    createScriptProcessor() { return this.track.processor = node(); }
    createBufferSource() {
      return { ...node(), start() { playback.push(this); }, stop() { this.stopped = true; this.onended?.(); } };
    }
  };
  replace(globalThis, "AudioContext", window.AudioContext);
  replace(navigator, "mediaDevices", {
    async getUserMedia() {
      if (delayPermission) { delayPermission = false; await permission.promise; }
      const track = { enabled: true, stop() { this.stopped = true; this.enabled = false; } };
      tracks.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/voice/status") {
      if (engineReady) await engineReady;
      return Response.json({ ready: true, stage: "ready", provider: "kokoro", voices: [{ id: "test", locale: "en" }] });
    }
    if (url.startsWith("/api/voice/transcribe")) {
      transcriptions.push(options.signal);
      await transcript.promise; // A late result may reach us after abort.
      return Response.json({ text: "Discard this old voice turn" });
    }
    if (url === "/api/voice/speak") return new Response(new Uint8Array([1, 2]));
    const route = url.split("/").at(-1);
    if (route === "status") return Response.json({ available: true });
    if (route === "apps") {
      inventory.push(open().length);
      if (gates.apps) await gates.apps.promise;
      return Response.json({ apps: [{ app: "Notes", windowCount: 1, windows: [{ id: "w-101", title: "Sample" }] }] });
    }
    if (route === "start") {
      starts.push(JSON.parse(options.body));
      if (gates.failStart) return Response.json({ error: "Fixture permission issue" }, { status: 409 });
      return Response.json({ ok: true, state });
    }
    if (route === "heartbeat") {
      gates.heartbeats.push(options.signal);
      if (gates.heartbeat) await gates.heartbeat.promise;
      return Response.json({ ok: true });
    }
    if (route === "pause" || route === "stop" || route === "resume") {
      gates.controls.push({ route, signal: options.signal, ...JSON.parse(options.body) });
      // Simulate a delayed response even if the transport ignores cancellation.
      if (gates[route]) await gates[route].promise;
      if (route === "pause") return Response.json({ ok: true, state: { ...state, phase: "paused", paused: true, mediaGeneration: 2, ...gates.pauseState } });
      if (route === "resume") return Response.json({ ok: true, state: { ...state, mediaGeneration: 3 } });
      return Response.json({ ok: true, stopped: true, state: { ...state, phase: "idle", sessionId: null } });
    }
    unexpected.push(url);
    throw new Error("Unexpected request " + url);
  });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    useApp.getState().set({ voiceFor: null });
    applyServerEvent({ type: "hello" });
    window.close();
    restore.reverse().forEach(fn => fn());
    assert.deepEqual(unexpected, []);
    assert.deepEqual(open(), []);
  });
  const chat = (running, messages = []) => useApp.getState().set({
    voiceFor: chatId, chats: [{ id: chatId, running }], messages: { [chatId]: messages },
  });
  chat(false);
  applyServerEvent({ type: "hello", liveOwner: "owner_handoff" });
  await act(async () => root.render(el(Tooltip.Provider, {}, el(MemoryRouter, {}, el(VoiceMode)))));
  const publish = (extra = {}) => applyServerEvent({ type: "live.desktop", event: {
    kind: "state", state: { ...state, ...extra },
  } });
  const pause = () => publish({ phase: "paused", paused: true, inactivityPaused: true, mediaGeneration: 2 });
  return { open, tracks, transcriptions, starts, playback, inventory, permission, transcript, gates, pause, chat, publish };
}

function button(name) {
  const match = [...document.querySelectorAll("button")].find(btn => btn.textContent.trim() === name || btn.ariaLabel === name);
  assert.ok(match && !match.disabled, "Expected enabled button " + name);
  return match;
}
const click = name => act(async () => button(name).click());
const selectApp = async () => {
  const boxes = () => [...document.querySelectorAll('input[type="checkbox"]')];
  await act(async () => boxes()[0].click());
  await act(async () => boxes().at(-1).click());
};

async function startWithControlTimers(t) {
  const fixture = await setup(t);
  const ticks = new Map();
  const deadlines = new Map();
  for (const [type, timers, duration] of [["Interval", ticks, 3_000], ["Timeout", deadlines, 4_000]]) {
    const schedule = window["set" + type].bind(window);
    const clear = window["clear" + type].bind(window);
    t.mock.method(window, "set" + type, (callback, ms, ...args) => {
      if (ms !== duration) return schedule(callback, ms, ...args);
      const id = Symbol(type);
      timers.set(id, callback);
      return id;
    });
    t.mock.method(window, "clear" + type, (id) => {
      if (!timers.delete(id)) clear(id);
    });
  }
  await click("Live Desktop");
  await selectApp();
  await click("Start live stream");
  assert.equal(ticks.size, 1);
  const fire = timers => act(async () => { for (const callback of timers.values()) callback(); });
  return { ...fixture, tick: () => fire(ticks), expire: () => fire(deadlines) };
}

for (const action of ["Pause", "Stop"]) {
  test(action + " immediately suspends renewals and retires Live if acknowledgement never arrives", async t => {
    const { open, gates, publish, tick, expire } = await startWithControlTimers(t);
    const [live] = open();
    const delayed = Promise.withResolvers();
    gates[action.toLowerCase()] = delayed;
    gates.heartbeat = Promise.withResolvers();
    await tick();
    assert.equal(gates.heartbeats.length, 1);
    await act(async () => {
      button(action).click();
      assert.ok(live.stopped);
      assert.ok(gates.heartbeats[0].aborted, "cancel the renewal already in flight on this click");
      gates.heartbeat.resolve();
    });
    await act(async () => publish());
    await tick();
    assert.deepEqual(open(), []);
    assert.equal(gates.heartbeats.length, 1);
    await expire();
    assert.ok(gates.controls[0].signal.aborted);
    assert.equal(gates.controls.at(-1).route, "stop");
    assert.equal(gates.controls.at(-1).sessionId, "glive_handoff");
    assert.match(document.body.textContent, /Press Esc/);
    const after = open();
    await act(async () => { delayed.resolve(); publish(); });
    await tick();
    assert.equal(gates.heartbeats.length, 1, "late response and SSE cannot renew a retired lease");
    assert.deepEqual(open(), after);
    assert.ok(button("Live Desktop"));
  });
}

test("only a matching pause response renews a paused session until explicit resume or stop", async t => {
  const { open, gates, publish, tick, expire } = await startWithControlTimers(t);
  gates.pause = Promise.withResolvers();
  await click("Pause");
  await act(async () => publish({ paused: true, phase: "paused", mediaGeneration: 2 }));
  await tick();
  assert.equal(gates.heartbeats.length, 0);
  await act(async () => gates.pause.resolve());
  await expire();
  await act(async () => publish());
  await tick();
  assert.deepEqual(open(), []);
  assert.equal(gates.heartbeats.length, 1);
  await click("Resume");
  assert.equal(open().length, 1);
  await tick();
  assert.equal(gates.heartbeats.length, 2);
  await click("Stop");
  await act(async () => publish());
  await tick();
  assert.equal(gates.heartbeats.length, 2);
  assert.ok(button("Live Desktop"));
});

test("a pause response for a different session cannot authorize another heartbeat", async t => {
  const { gates, tick } = await startWithControlTimers(t);
  gates.pauseState = { sessionId: "glive_other" };
  await click("Pause");
  await tick();
  assert.equal(gates.heartbeats.length, 0);
  assert.equal(gates.controls.at(-1).route, "stop");
  assert.equal(gates.controls.at(-1).sessionId, "glive_handoff");
  assert.ok(button("Live Desktop"));
});

test("Live click closes ordinary capture and cancels transcription before listing apps, including late responses", async t => {
  const { open, transcriptions, inventory, transcript, gates } = await setup(t);
  const [old] = open();
  assert.ok(old.enabled);
  const speak = old.processor.onaudioprocess;
  const clip = Float32Array.from({ length: 24_000 }, (_, i) => i < 8_000 ? 0.2 * Math.sin(i / 7) : 0);
  await act(async () => speak({ inputBuffer: { getChannelData: () => clip } }));
  assert.equal(transcriptions.length, 1);
  gates.apps = Promise.withResolvers();
  await act(async () => {
    button("Live Desktop").click();
    assert.equal(old.stopped, true, "close before the first async boundary");
    assert.equal(transcriptions[0].aborted, true);
  });
  assert.deepEqual(inventory, [0]);
  assert.deepEqual(open(), []);
  await click("Cancel");
  assert.equal(open().length, 1);
  assert.ok(open()[0].enabled);
  await act(async () => { transcript.resolve(); gates.apps.resolve(); speak({ inputBuffer: { getChannelData: () => clip } }); });
  assert.equal(transcriptions.length, 1);
  assert.ok(open()[0].enabled);
});

test("pending device permission, failed Live start, inactivity pause, resume and stop never duplicate the microphone", async t => {
  const { open, tracks, starts, permission, gates, pause } = await setup(t, { delayPermission: true });
  await click("Live Desktop");
  await act(async () => permission.resolve());
  assert.equal(tracks[0].stopped, true);
  await selectApp();
  assert.deepEqual(open(), []);
  gates.failStart = true;
  await click("Start live stream");
  assert.match(document.body.textContent, /Fixture permission issue/);
  assert.deepEqual(open(), []);
  gates.failStart = false;
  await click("Start live stream");
  assert.equal(starts.at(-1).allowCommits, false);
  assert.equal(starts.at(-1).windowIds, undefined);
  assert.equal(open().length, 1);
  const [live] = open();
  assert.ok(live.enabled);
  await act(async () => pause());
  assert.ok(live.stopped);
  assert.deepEqual(open(), []);
  await click("Resume");
  assert.equal(open().length, 1);
  const [resumed] = open();
  assert.ok(resumed.enabled);
  await click("Stop");
  assert.ok(resumed.stopped);
  assert.equal(open().length, 1);
  assert.ok(open()[0].enabled);
});

test("a late ordinary engine stays silent through consent, and only the confirmed window and options reach Live", async t => {
  const ready = Promise.withResolvers();
  const { open, tracks, starts } = await setup(t, { engineReady: ready.promise });
  await click("Live Desktop");
  await act(async () => ready.resolve());
  await click("Choose windows instead");
  const boxes = () => [...document.querySelectorAll('input[type="checkbox"]')];
  await act(async () => boxes()[0].click());
  await act(async () => boxes()[1].click());
  await act(async () => boxes().at(-1).click());
  assert.equal(tracks.length, 0);
  assert.equal(starts.length, 0);
  await click("Start live stream");
  assert.equal(open().length, 1);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].selectedApps, ["Notes"]);
  assert.deepEqual(starts[0].windowIds, ["w-101"]);
  assert.equal(starts[0].allowCommits, true);
  assert.equal(starts[0].allowDelegation, false);
  assert.equal(starts[0].shareResults, false);
  await click("Mute microphone");
  assert.deepEqual(open(), []);
  await click("Turn microphone on");
  assert.equal(open().length, 1);
  assert.ok(open()[0].enabled);
});

test("Live click interrupts ordinary playback and preserves mute on cancel", async t => {
  const { open, playback, chat } = await setup(t);
  await click("Mute microphone");
  const reply = { id: "reply", role: "assistant", parts: [{ type: "text", text: "This is a sample reply." }] };
  await act(async () => chat(true, [{ ...reply, status: "streaming" }]));
  await act(async () => chat(false, [{ ...reply, status: "done" }]));
  assert.equal(playback.length, 1);
  await act(async () => {
    button("Live Desktop").click();
    assert.ok(playback[0].stopped);
  });
  assert.deepEqual(open(), []);
  await act(async () => chat(false));
  await click("Cancel");
  assert.equal(open().length, 1);
  assert.equal(open()[0].enabled, false);
  await click("Turn microphone on");
  assert.ok(open()[0].enabled);
});
