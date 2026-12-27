import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { LiveDesktopAudio } from "../src/features/voice/liveDesktopAudio.ts";
import { LivePlaybackGuard } from "../src/features/voice/livePlaybackGuard.ts";
import { encodePcm16Base64 } from "../shared/pcm16.ts";

const silence = new Float32Array(320);
const speech = Float32Array.from(silence, (_, i) => 0.25 * Math.sin(i * 2 * Math.PI * 350 / 16_000));
const speaker = Float32Array.from(silence, (_, i) => 0.22 * Math.sin(i * 2 * Math.PI * 650 / 16_000));

test("the local detector rejects a missing reference, delayed speaker audio, noise and residual echo", () => {
  const guard = new LivePlaybackGuard();
  for (let i = 0; i < 10; i++) assert.equal(guard.detect(speech, silence), null);
  const speechLikeOutput = [...Array(16)].map((_, block) =>
    Float32Array.from(speaker, (v, i) => v + 0.1 * Math.sin(i * 2 * Math.PI * (300 + block * 50) / 16_000)));
  for (let i = 0; i < speechLikeOutput.length; i++) {
    const delayed = i < 3 ? silence : speechLikeOutput[i - 3].map((v) => -0.45 * v);
    assert.equal(guard.detect(delayed, speechLikeOutput[i]), null);
  }
  assert.deepEqual(guard.filterTail(speechLikeOutput[12]), silence);
  assert.deepEqual(guard.filterTail(speech), speech);
  guard.clearCandidate();
  for (let i = 0; i < 3; i++) assert.equal(guard.detect(speech, speaker), null);
  assert.equal(guard.detect(silence, speaker), null);
  for (let i = 0; i < 4; i++) assert.equal(guard.detect(speech, speaker), null);
  const confirmed = guard.detect(speech, speaker);
  assert.equal(confirmed?.length, 1600);
  assert.deepEqual(confirmed.subarray(0, 320), speech);
});

test("signed Live audio drains on completion, coalesces in order, survives background-tab latency, and never has two requests in flight", async () => {
  for (const latency of [20, 90, 130, 800, 2000]) {
    let now = 0, next, first;
    const sent = [], input = [];
    const stream = new LiveDesktopAudio({
      send(data) {
        assert.equal(next, undefined);
        first ??= now;
        const pcm = Buffer.from(data, "base64");
        assert.ok(pcm.length <= 48_000 * 2);
        sent.push(pcm);
        return new Promise((resolve) => { next = { at: now + latency, resolve }; });
      },
      hold() { assert.fail("Quiet input should not hold desktop actions"); },
      stalled() { assert.fail("Should keep up with this transport"); },
    });
    for (now = 10; now <= 5000; now += 10) {
      if (now === next?.at) {
        next.resolve({ accepted: true });
        next = undefined;
        await Promise.resolve();
      }
      if (now % 20 === 0) {
        const samples = new Float32Array(320).fill(now / 1_000_000);
        input.push(Buffer.from(encodePcm16Base64(samples), "base64"));
        stream.push(samples);
      }
    }
    const original = Buffer.concat(input);
    const delivered = Buffer.concat(sent);
    assert.equal(first, 40);
    assert.deepEqual(delivered, original.subarray(0, delivered.length));
    assert.ok((original.length - delivered.length) / 32 <= Math.max(40, latency));
    stream.reset();
  }
});

test("idle silence coalesces to 200 ms to cut HTTP churn and immediately returns to 40 ms on speech", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const packetSamples = [];
  const stream = new LiveDesktopAudio({
    send: async (data) => {
      packetSamples.push(Buffer.from(data, "base64").length / 2);
      return { accepted: true };
    },
    hold() {},
    stalled() { assert.fail("No stall expected"); },
  });
  // Push 2 seconds of pure silence: after the initial 800 ms fast window, packets coalesce to 3,200 samples (200 ms).
  for (let i = 0; i < 100; i++) {
    now += 20;
    stream.push(silence);
    await Promise.resolve();
  }
  assert.ok(packetSamples.slice(-5).every((n) => n === 3200), `Expected 200 ms idle packets, got ${packetSamples.slice(-5)}`);
  const beforeSpeech = packetSamples.length;
  // The instant speech arrives, cadence drops immediately back to 40 ms (640 samples).
  for (let i = 0; i < 6; i++) {
    now += 20;
    stream.push(speech);
    await Promise.resolve();
  }
  const speechPackets = packetSamples.slice(beforeSpeech);
  assert.ok(speechPackets.length >= 2);
  assert.ok(speechPackets.every((n) => n <= 640), `Expected 40 ms speech packets, got ${speechPackets}`);
  stream.reset();
});

test("stale requests can't drain newer input, tab bursts and hung requests self-heal without splicing, and only sustained outages pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const requests = [];
  const holds = [];
  let stalled = 0;
  const stream = new LiveDesktopAudio({
    send: (data, signal) => new Promise((resolve, reject) => requests.push({ data, signal, resolve, reject })),
    hold(held) { holds.push(held); },
    stalled() { stalled++; },
  });
  stream.push(new Float32Array(640));
  stream.push(speech);
  stream.reset();
  assert.equal(requests[0].signal.aborted, true);
  stream.push(new Float32Array(640));
  stream.push(new Float32Array(640));
  requests[0].resolve({ accepted: true });
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].data, encodePcm16Base64(new Float32Array(640)));

  // Pure silence overflow during background throttling drops stale silence without pausing or aborting.
  for (let i = 0; i < 260; i++) stream.push(silence);
  assert.equal(stalled, 0);
  assert.equal(requests[1].signal.aborted, false);

  // A background-tab speech wake burst (> 5 s) aborts the stuck request, discards stale speech, releases hold,
  // skips the truncated tail until silence (never splicing broken halves), and stays live without pausing!
  for (let i = 0; i < 260; i++) stream.push(speech);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(stalled, 0);
  assert.equal(holds.at(-1), false);
  requests[1].resolve({ accepted: true });
  await Promise.resolve();
  assert.equal(requests.length, 2);
  // Continuing the interrupted utterance is dropped instead of spliced onto the first half.
  now += 500;
  for (let i = 0; i < 10; i++) stream.push(speech);
  assert.equal(requests.length, 2);
  // Once silence closes the interrupted utterance, a 300 ms digital-silence break is sent cleanly and fresh speech works.
  for (let i = 0; i < 14; i++) {
    now += 20;
    stream.push(silence);
  }
  assert.equal(requests.length, 3);
  assert.deepEqual(Buffer.from(requests[2].data, "base64"), Buffer.alloc(4800 * 2));
  requests[2].resolve({ accepted: true });
  await Promise.resolve();
  // Next fresh speech streams immediately with zero pause.
  now += 20;
  stream.push(speech);
  now += 20;
  stream.push(speech);
  assert.equal(requests.length, 4);
  assert.equal(stalled, 0);
  stream.reset();

  // A single hung HTTP request aborts at 4 s and recovers automatically on fresh audio without pausing.
  const hung = [];
  let hungStalls = 0;
  const timeoutStream = new LiveDesktopAudio({
    send: (data, signal) => new Promise((resolve, reject) => hung.push({ data, signal, resolve, reject })),
    hold() {},
    stalled() { hungStalls++; },
  });
  now = 10_000;
  timeoutStream.push(new Float32Array(640));
  assert.equal(hung.length, 1);
  now += 4_000;
  t.mock.timers.tick(4_000);
  assert.equal(hung[0].signal.aborted, true);
  assert.equal(hungStalls, 0);
  // During the 250 ms retry backoff, fresh audio doesn't spam retries.
  timeoutStream.push(new Float32Array(640));
  assert.equal(hung.length, 1);
  // After backoff expires, a healthy request succeeds and resets the failure streak.
  now += 300;
  timeoutStream.push(new Float32Array(640));
  assert.equal(hung.length, 2);
  hung[1].resolve({ accepted: true });
  await Promise.resolve();
  assert.equal(hungStalls, 0);
  timeoutStream.reset();

  // Transient HTTP failures recover with backoff without pausing; a genuine sustained outage pauses cleanly.
  let errStalls = 0;
  let stallReason;
  const attempts = [];
  const flaky = new LiveDesktopAudio({
    send: (data) => new Promise((resolve, reject) => attempts.push({ data, resolve, reject })),
    hold() {},
    stalled(reason) { errStalls++; stallReason = reason; },
  });
  now = 20_000;
  flaky.push(new Float32Array(640));
  attempts[0].reject(new Error("transient 1"));
  await Promise.resolve();
  assert.equal(errStalls, 0);
  now += 300;
  flaky.push(new Float32Array(640));
  attempts[1].resolve({ accepted: true });
  await Promise.resolve();
  assert.equal(errStalls, 0);
  for (let n = 0; n < 6 && errStalls === 0; n++) {
    now += 1_600;
    flaky.push(new Float32Array(3200));
    attempts.at(-1).reject(Object.assign(new Error("outage"), { status: 502 }));
    await Promise.resolve();
  }
  assert.equal(errStalls, 1);
  assert.equal(stallReason, "http_502");
  flaky.reset();

  // Three consecutive 4 s request timeouts spanning >= 10 s pause safely with reason "timeout".
  let timeoutStalls = 0;
  let timeoutReason;
  const dead = new LiveDesktopAudio({
    send: () => new Promise(() => {}),
    hold() {},
    stalled(reason) { timeoutStalls++; timeoutReason = reason; },
  });
  now = 40_000;
  for (let n = 0; n < 3; n++) {
    dead.push(new Float32Array(3200));
    now += 4_000;
    t.mock.timers.tick(4_000);
    now += 1_600;
  }
  assert.equal(timeoutStalls, 1);
  assert.equal(timeoutReason, "timeout");
  dead.reset();
});

test("fallback capture at 44.1 kHz carries partial samples and rejects late callbacks from playback", async (t) => {
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const track = { enabled: false, getSettings: () => ({ echoCancellation: true }), stop() { this.enabled = false; } };
  const old = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
  } });
  t.after(() => {
    if (old) Object.defineProperty(navigator, "mediaDevices", old);
    else delete navigator.mediaDevices;
  });
  let processor;
  const node = () => ({ connect() {}, disconnect() {} });
  const packets = [];
  const stream = new LiveDesktopAudio({
    send: async (data) => { packets.push(data); return { accepted: true }; },
    hold() {},
    stalled() { assert.fail("No stall expected"); },
  });
  const mic = new MicCapture({
    sampleRate: 44_100, createMediaStreamSource: node, createGain: () => ({ ...node(), gain: {} }),
    createScriptProcessor: (size) => {
      assert.equal(size, 1024);
      processor = node();
      return processor;
    },
  }, { onSamples: (samples) => stream.push(samples) });
  await mic.start();
  mic.setListening(true);
  const stale = processor.onaudioprocess;
  const block = { inputBuffer: { getChannelData: () => new Float32Array(1024) } };
  stale(block);
  mic.monitorPlayback(node());
  stream.reset();
  assert.equal(track.enabled, false);
  mic.setListening(true);
  stale(block);
  processor.onaudioprocess(block);
  assert.equal(packets.length, 0);
  processor.onaudioprocess(block);
  assert.equal(packets.length, 1);
  mic.stop();
  stream.reset();
});

test("local onset holds through long speech, discards noise, and has a bounded release if capture stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const holds = [];
  const stream = new LiveDesktopAudio({
    send: async () => ({ accepted: true }),
    hold: (held) => holds.push([now, held]),
    stalled() { assert.fail("No stall expected"); },
  });
  async function feed(samples, count) {
    for (let i = 0; i < count; i++) {
      now += 20;
      t.mock.timers.tick(20);
      stream.push(samples);
      await Promise.resolve();
    }
  }
  await feed(speech, 4);
  await feed(silence, 12);
  assert.deepEqual(holds, [[80, true], [320, false]]);
  await feed(speech, 170);
  assert.deepEqual(holds.slice(-2), [[400, true], [3400, true]]);
  t.mock.timers.tick(5500);
  assert.equal(holds.at(-1)[1], false);
  stream.reset();
});

// Real hook, shared worklet and SSE reducer, with simulated hardware and a disposable API.
test("Live speech to first action and playback, muted boundaries, replacement and stall recovery", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  function replace(obj, prop, value) {
    const previous = Object.getOwnPropertyDescriptor(obj, prop);
    Object.defineProperty(obj, prop, { configurable: true, value });
    return () => previous ? Object.defineProperty(obj, prop, previous) : delete obj[prop];
  }
  const restore = ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "HTMLMediaElement",
    "Event", "CustomEvent", "KeyboardEvent", "localStorage", "Node", "NodeFilter", "MutationObserver", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame"]
    .map((key) => replace(globalThis, key, window[key]));
  restore.push(replace(globalThis, "IS_REACT_ACT_ENVIRONMENT", true));

  const { createRoot } = await import("react-dom/client");
  const { useLiveDesktop } = await import("../src/features/voice/useLiveDesktop.ts");
  const { applyServerEvent } = await import("../src/lib/events.ts");
  const { LiveDesktopIndicatorBar } = await import("../src/features/voice/LiveDesktopBar.tsx");
  const { bindLocaleSource } = await import("../src/lib/i18n.ts");
  const { loadCatalog } = await import("../src/locales/index.ts");
  const root = createRoot(document.getElementById("root"));
  const tracks = [], output = [], requests = [];
  const audioNode = () => ({ connect() {}, disconnect() {} });
  const worklet = readFileSync(new URL("../public/voice-capture-worklet.js", import.meta.url), "utf8");
  let processor, tap, echoCancellation = false;
  class WorkletNode {
    constructor(_ctx, _name, options) {
      assert.equal(options.processorOptions.chunkSamples, 320);
      assert.equal(options.numberOfInputs, 2);
      runInNewContext(worklet, {
        AudioWorkletProcessor: class { port = { postMessage(data) { tap.port.onmessage({ data }); } }; },
        Float32Array,
        registerProcessor(_id, Worklet) { processor = new Worklet(options); },
      });
      tap = { ...audioNode(), port: { postMessage: (data) => processor.port.onmessage({ data }), close() {} } };
      return tap;
    }
  }
  class Context {
    state = "running";
    sampleRate = 16_000;
    currentTime = 1;
    outputLatency = 0.01;
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource = audioNode;
    createGain = () => ({ ...audioNode(), gain: {} });
    createBuffer(_n, size, rate) { return { duration: size / rate, copyToChannel() {} }; }
    createBufferSource() {
      return { ...audioNode(), start(at) { output.push({ at, source: this }); }, stop() { this.stopped = true; } };
    }
    async close() { this.state = "closed"; }
  }
  restore.push(replace(globalThis, "AudioContext", Context));
  restore.push(replace(globalThis, "AudioWorkletNode", WorkletNode));
  restore.push(replace(navigator, "mediaDevices", {
    getUserMedia: async (options) => {
      assert.equal(options.audio.echoCancellation, true);
      const track = { enabled: true, getSettings: () => ({ echoCancellation }), stop() { this.enabled = false; } };
      tracks.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  }));
  const chatId = "chat_fixture_live";
  let sessionId = "glive_fixture_01", delayedAudio, failAudio = false;
  const current = (extra = {}) => ({
    sessionId, chatId, mediaGeneration: 1, phase: "live", thinkingLevel: "minimal", selectedApps: ["Notes"], paused: false, approvalPaused: false,
    historyId: "message-" + sessionId,
    ...extra,
  });
  const emit = (event) => applyServerEvent({ type: "live.desktop", event: { chatId, sessionId, ...event } });
  const emitState = (extra) => emit({ kind: "state", state: current(extra) });
  const audio = { kind: "audio", data: encodePcm16Base64(speech), mimeType: "audio/pcm;rate=24000" };
  const durations = ["action", "audio"].map((kind) => "unswitch.live.speech-end-to-first-" + kind);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = url.split("/").at(-1);
    if (url === "/api/voice/status") return Response.json({ ready: false, stage: "unavailable", provider: "none" });
    if (route === "status") return Response.json({ available: true, session: current() });
    if (route === "heartbeat") return Response.json({ ok: true });
    requests.push({ route, ...JSON.parse(options.body), signal: options.signal });
    if (route === "audio") {
      if (delayedAudio) await delayedAudio.promise;
      if (failAudio) return Response.json({ error: "Runtime unavailable" }, { status: 502 });
      return Response.json({ accepted: true });
    }
    if (route === "pause") return Response.json({ ok: true, state: current({ phase: "paused", paused: true }) });
    if (route === "resume") return Response.json({ ok: true, state: current() });
    if (route === "stop") return Response.json({ ok: true, state: current({ phase: "idle", sessionId: null }) });
    if (route === "hold") return Response.json({ ok: true });
    if (route === "approve") return Response.json({ ok: true, resolved: true, approved: true });
    throw new Error("Unexpected route " + route);
  });
  let live;
  function Demo({ muted, approval }) {
    live = useLiveDesktop(chatId, { muted, hasStandardApproval: approval });
    return createElement(LiveDesktopIndicatorBar, {
      session: live.session, busy: live.busy, audioStalled: live.audioStalled,
      userTranscript: live.userTranscript, assistantTranscript: live.assistantTranscript, error: live.error,
      onPause: live.pauseLive, onResume: live.resumeLive, onStop: live.stopLive,
    });
  }
  const render = (muted = false, approval = false) => act(async () => root.render(createElement(Demo, { muted, approval })));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
    restore.reverse().forEach((fn) => fn());
    durations.forEach((name) => performance.clearMeasures(name));
  });
  const feed = (samples) => processor.process([[samples]]);
  await render();
  assert.equal(tracks.length, 0, "a status snapshot cannot enroll a second tab's microphone");
  applyServerEvent({ type: "hello", liveOwner: "owner_fixture_01" });
  await act(async () => emitState());
  assert.equal(tracks.at(-1).enabled, true);
  await act(async () => applyServerEvent({ type: "hello" }));
  assert.equal(tracks.at(-1).enabled, false, "losing event-stream ownership closes the microphone");
  await act(async () => emitState());
  assert.equal(tracks.at(-1).enabled, false);
  applyServerEvent({ type: "hello", liveOwner: "owner_fixture_02" });
  await act(async () => emitState());
  assert.equal(tracks.at(-1).enabled, true);
  await act(async () => {
    emit({ kind: "transcript", role: "user", text: "Switch" });
    emit({ kind: "transcript", role: "assistant", text: "Checking " });
    emit({ kind: "transcript", role: "user", text: " tabs", finished: true });
    emit({ kind: "transcript", role: "assistant", text: "Chrome.", finished: true });
    emit({ kind: "transcript", role: "user", text: "Wrong tab", sessionId: "glive_expired" });
  });
  assert.equal(live.userTranscript, "Switch tabs");
  assert.equal(live.assistantTranscript, "Checking Chrome.");
  assert.match(document.body.textContent, /Switch tabs/);
  assert.match(document.body.textContent, /Checking Chrome\./);
  await act(async () => emitState({ lastActivity: { at: 1, action: "selectCell", issue: "cellNotFound" } }));
  assert.match(document.querySelector('[role="alert"]').textContent, /accessible Excel cell.*Nothing was clicked.*address.*visible/);
  await act(async () => emitState({ lastActivity: { at: 1, action: "click", issue: "unverifiedControl" } }));
  assert.match(document.querySelector('[role="alert"]').textContent, /verify the target.*manually.*permissions unchanged/);
  await act(async () => emitState({ lastActivity: { at: 1, action: "tab", issue: "changed" } }));
  assert.match(document.querySelector('[role="alert"]').textContent, /window or tab changed/i);
  assert.doesNotMatch(document.querySelector('[role="alert"]').textContent, /permission/i);
  await act(async () => emitState({ lastActivity: { at: 2, action: "tab" } }));
  assert.equal(document.querySelector('[role="alert"]'), null);
  assert.match(document.body.textContent, /Tab selection sent/);
  for (let i = 0; i < 24; i++) await act(async () => feed(i < 10 ? speech : silence));
  const holds = requests.filter((req) => req.route === "hold");
  assert.deepEqual(holds.map((req) => req.held), [true, false]);
  assert.ok(holds[1].sequence > holds[0].sequence);
  assert.ok(requests.every((req) => req.sessionId === sessionId && req.mediaGeneration === 1));
  assert.ok(requests.every((req) => req.liveOwner === "owner_fixture_02"));
  assert.equal(requests.find((req) => req.route === "audio").dataBase64, encodePcm16Base64(new Float32Array([...speech, ...speech])));
  delayedAudio = Promise.withResolvers();
  await act(async () => { feed(silence); feed(silence); feed(speech); });
  const inflight = requests.at(-1);
  const stale = { generation: processor.generation, samples: speech };
  await act(async () => { emit({ kind: "action" }); emit(audio); emit({ kind: "action" }); emit(audio); });
  assert.deepEqual(durations.map((name) => performance.getEntriesByName(name).length), [1, 1]);
  assert.equal(output[0].at, 1.02);
  assert.equal(inflight.signal.aborted, true);
  assert.equal(tracks.at(-1).enabled, false);
  const before = requests.length;
  delayedAudio.resolve();
  delayedAudio = undefined;
  await act(async () => {
    feed(speech);
    output[0].source.onended();
    assert.equal(tracks.at(-1).enabled, false);
    output[1].source.onended();
    assert.equal(tracks.at(-1).enabled, true);
    tap.port.onmessage({ data: stale });
    feed(silence);
  });
  assert.equal(requests.length, before);
  await render(true);
  assert.equal(tracks.at(-1).enabled, false);
  await render(false, true);
  assert.equal(tracks.at(-1).enabled, false);
  await render();
  const oldTrack = tracks.at(-1);
  await act(async () => emitState({ approvalPaused: true }));
  assert.equal(oldTrack.enabled, false);
  await act(async () => emit(audio));
  assert.equal(output.length, 2);
  await act(async () => emitState());
  const resumedTrack = tracks.at(-1);
  await act(async () => { emitState({ phase: "paused", paused: true }); emitState(); });
  assert.equal(resumedTrack.enabled, false);
  assert.equal(tracks.at(-1).enabled, true);
  const previous = sessionId;
  sessionId = "glive_fixture_02";
  await act(async () => { emitState(); emit({ ...audio, sessionId: previous }); });
  assert.equal(output.length, 2);
  delayedAudio = Promise.withResolvers();
  // Brief silence or even a single 5+ s background-tab speech burst self-heals without pausing the mic.
  await act(async () => { for (let i = 0; i < 24; i++) feed(silence); });
  assert.equal(live.audioStalled, false);
  await act(async () => { for (let i = 0; i < 260; i++) feed(speech); });
  assert.equal(live.audioStalled, false);
  assert.equal(tracks.at(-1).enabled, true);
  delayedAudio.resolve();
  delayedAudio = undefined;
  // Close the interrupted utterance cleanly, then verify a genuine sustained outage pauses safely with localized recovery UI.
  let fakeNow = performance.now() + 2_500;
  const nowMock = t.mock.method(performance, "now", () => fakeNow);
  failAudio = true;
  for (let n = 0; n < 7 && !live.audioStalled; n++) {
    fakeNow += 2_000;
    await act(async () => { for (let i = 0; i < 16; i++) feed(silence); });
  }
  nowMock.mock.restore();
  failAudio = false;
  assert.equal(live.audioStalled, true);
  assert.equal(tracks.at(-1).enabled, false);
  assert.equal(requests.at(-1).route, "pause");
  assert.equal(requests.at(-1).sessionId, sessionId);
  for (const [width, height, locale, warning] of [[1280, 800, "en", /Microphone paused/], [320, 390, "pt-BR", /Microfone pausado/], [360, 460, "bg", /Микрофонът/]]) {
    window.innerWidth = width;
    window.innerHeight = height;
    await loadCatalog(locale);
    bindLocaleSource(() => locale, () => () => {});
    await render();
    assert.match(document.querySelector('[role="alert"]').textContent, warning);
    assert.equal(document.querySelectorAll("button:enabled").length, 2);
  }
  await act(async () => live.resumeLive());
  assert.equal(live.audioStalled, false);
  assert.equal(tracks.at(-1).enabled, true);

  // With verified echo cancellation the same hardware can feed a local-only detector.
  echoCancellation = true;
  const monitor = (samples) => processor.process([[samples], [speaker]]);
  const beforeDetection = requests.length;
  await act(async () => { emit(audio); emit(audio); });
  assert.equal(tracks.at(-1).enabled, true);
  const oldPlayback = output.slice(-2);
  const oldDetection = { generation: processor.generation, samples: speech, reference: speaker };
  await act(async () => {
    for (let i = 0; i < 10; i++) monitor(speaker.map((sample) => -0.45 * sample));
    for (let i = 0; i < 4; i++) monitor(speech);
  });
  assert.equal(requests.length, beforeDetection);
  assert.ok(oldPlayback.every(({ source }) => !source.stopped));
  await act(async () => monitor(speech));
  assert.ok(oldPlayback.every(({ source }) => source.stopped));
  const interruptedRequests = requests.slice(beforeDetection);
  assert.deepEqual(interruptedRequests.map((r) => r.route), ["hold", "audio"]);
  assert.equal(interruptedRequests[0].held, true);
  assert.equal(interruptedRequests[1].dataBase64, encodePcm16Base64(Float32Array.from({ length: 1600 }, (_, i) => speech[i % 320])));
  const stoppedAt = output.length;
  await act(async () => {
    emit(audio);
    oldPlayback[0].source.onended();
    tap.port.onmessage({ data: oldDetection });
    feed(speech);
  });
  assert.equal(output.length, stoppedAt);
  assert.equal(requests.length, beforeDetection + 2);
  await act(async () => { emit({ kind: "interrupted" }); feed(speech); });
  for (let i = 0; i < 12; i++) await act(async () => feed(silence));
  assert.equal(requests.filter((r) => r.route === "hold").at(-1).held, false);
  await act(async () => emit(audio));
  assert.equal(output.length, stoppedAt + 1);
  // If the provider already finished this turn, there won't be another interruption event.
  await act(async () => {
    emit({ kind: "turnComplete" });
    for (let i = 0; i < 5; i++) monitor(speech);
    emit(audio);
  });
  assert.equal(output.length, stoppedAt + 2);
  assert.equal(output.at(-2).source.stopped, true);
  await act(async () => { for (let i = 0; i < 4; i++) monitor(speech); });
  await act(async () => emitState({ approvalPaused: true }));
  assert.equal(tracks.at(-1).enabled, false);
  const duringApproval = requests.length;
  await act(async () => { for (let i = 0; i < 10; i++) monitor(speech); });
  assert.equal(requests.length, duringApproval);
  await act(async () => emitState({ thinkingLevel: "low" }));
  await act(async () => {
    emit(audio);
    for (let i = 0; i < 5; i++) monitor(speech);
    emit({ kind: "turnComplete" });
    emit(audio);
  });
  assert.equal(output.at(-1).source.stopped, true, "background reasoning only ends at IDLE");
  await act(async () => { emit({ kind: "interactionStatus", status: "IDLE" }); emit(audio); });
  assert.equal(output.at(-1).source.stopped, undefined);
  await render(true);
  const mutedCount = requests.length;
  await act(async () => { for (let i = 0; i < 8; i++) monitor(speech); });
  assert.equal(requests.length, mutedCount);
  await act(async () => live.interrupt());
  assert.equal(output.at(-1).source.stopped, true);
  assert.equal(requests.length, mutedCount);
  assert.equal(tracks.at(-1).enabled, false);
  await act(async () => live.stopLive());
  assert.equal(tracks.at(-1).enabled, false);
  assert.equal(requests.at(-1).route, "stop");
  assert.equal(requests.at(-1).sessionId, sessionId);

  // The actual dialog offers tap and keyboard fallback without echo cancellation or local TTS.
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { useApp } = await import("../src/lib/store.ts");
  bindLocaleSource(() => "en", () => () => {});
  echoCancellation = false;
  sessionId = "glive_fixture_03";
  useApp.getState().set({ voiceFor: chatId, chats: [{ id: chatId, running: false }], messages: { [chatId]: [] } });
  await act(async () => root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode)))));
  await act(async () => emitState());
  await act(async () => emit(audio));
  const dialog = document.querySelector('[role="dialog"]');
  await act(async () => emit({ kind: "error", message: "Fixture provider disconnected" }));
  assert.match(dialog.querySelector('[role="alert"]').textContent, /Fixture provider disconnected/);
  await act(async () => emitState({ lastActivity: { at: 3, action: "list" } }));
  assert.doesNotMatch(dialog.textContent, /Fixture provider disconnected/);
  const orb = dialog.querySelector('[aria-label="Stop speaking and listen"]');
  assert.ok(orb);
  assert.match(dialog.textContent, /Tap the circle or press Space/);
  assert.equal(tracks.at(-1).enabled, false);
  const beforeManual = requests.length;
  const space = (el, opts = {}) => el.dispatchEvent(new window.KeyboardEvent("keydown", {
    code: "Space", key: " ", bubbles: true, cancelable: true, ...opts,
  }));
  assert.equal(dialog.querySelector("select"), null, "Ordinary language and voice pickers do not control Gemini Live");
  // A focused control in a nested panel must still receive its own Space keystroke.
  const nestedSelect = dialog.appendChild(document.createElement("select"));
  assert.equal(space(nestedSelect), true);
  nestedSelect.remove();
  assert.equal(space(dialog.querySelector("button")), true);
  assert.equal(space(dialog, { altKey: true }), true);
  assert.equal(space(dialog, { repeat: true }), true);
  assert.equal(output.at(-1).source.stopped, undefined);
  await act(async () => orb.click());
  assert.equal(output.at(-1).source.stopped, true);
  assert.equal(tracks.at(-1).enabled, true);
  await act(async () => { emit({ kind: "turnComplete" }); emit(audio); });
  assert.equal(output.at(-1).source.stopped, undefined);
  await act(async () => { assert.equal(space(dialog), false); });
  assert.equal(output.at(-1).source.stopped, true);
  assert.equal(tracks.at(-1).enabled, true);
  assert.equal(requests.length, beforeManual, "manual interruption never approves, stops the chat or sends a voice hold");
  // A permission the vault asks for closes the microphone too, so no word is taken as a new request.
  const permission = { id: "permission_fixture_01", chatId, provider: "ElevenLabs", purpose: "Speech synthesis", category: "Text" };
  await act(async () => useApp.setState({ pendingPermission: permission }));
  assert.equal(tracks.at(-1).enabled, false);
  await act(async () => { feed(speech); feed(speech); });
  assert.equal(requests.length, beforeManual);
  await act(async () => useApp.setState({ pendingPermission: null }));
  assert.equal(tracks.at(-1).enabled, true);
  // Only a delegated task can pause Live for a decision, and that uses the ordinary approval card.
  await act(async () => emitState({ approvalPaused: true }));
  assert.equal(tracks.at(-1).enabled, false);
  assert.match(dialog.textContent, /Audio and video paused/);
  await act(async () => {
    emit({ kind: "error", message: "Fixture closed unexpectedly" });
    emitState({ phase: "idle", sessionId: null, historyId: undefined });
  });
  assert.match(dialog.textContent, /Fixture closed unexpectedly/);
  await act(async () => useApp.getState().set({ voiceFor: null }));
});
