import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
// Mount the real voice dialog. Only microphone hardware, speech services and chat transport are simulated.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

test("audio captured during playback or before a card change is discarded at the source and receiver", async t => {
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const track = { enabled: true, stop() {}, getSettings: () => ({ echoCancellation: cancelled }) };
  let cancelled = false;
  const audioNode = () => ({ connect() {}, disconnect() {} });
  const queued = [];
  let processor, tap;
  class Producer { port = { postMessage: data => queued.push(data) }; }
  runInNewContext(readFileSync(new URL("../public/voice-capture-worklet.js", import.meta.url), "utf8"), {
    AudioWorkletProcessor: Producer, Float32Array,
    registerProcessor(_name, Worklet) { processor = new Worklet(); },
  });
  const oldNode = Object.getOwnPropertyDescriptor(globalThis, "AudioWorkletNode");
  const oldMedia = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
    getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }),
  } });
  Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: class {
    constructor() {
      tap = { ...audioNode(), port: { postMessage: data => processor.port.onmessage({ data }), close() {} } };
      return tap;
    }
  } });
  t.after(() => {
    if (oldNode) Object.defineProperty(globalThis, "AudioWorkletNode", oldNode); else delete globalThis.AudioWorkletNode;
    if (oldMedia) Object.defineProperty(navigator, "mediaDevices", oldMedia); else delete navigator.mediaDevices;
  });
  const clips = [];
  const capture = new MicCapture({ sampleRate: 16000, createMediaStreamSource: audioNode,
    createGain: () => ({ ...audioNode(), gain: {} }), audioWorklet: { addModule: async () => {} } },
    { onLevel() {}, onUtterance: clip => clips.push(clip) });
  const talk = new Float32Array(4096).fill(0.25), silence = new Float32Array(16384);
  await capture.start();
  assert.equal(track.enabled, false);
  capture.setListening(true, true);
  processor.process([[talk]]);
  processor.process([[silence]]);
  const old = queued.splice(0);
  capture.setListening(false);
  processor.process([[talk]]);
  assert.equal(track.enabled, false);
  assert.equal(queued.length, 0);
  capture.setListening(true, true);
  assert.equal(track.enabled, true);
  for (const data of old) tap.port.onmessage({ data });
  assert.equal(clips.length, 0);
  processor.process([[talk]]);
  processor.process([[silence]]);
  for (const data of queued) tap.port.onmessage({ data });
  assert.equal(clips.length, 1);

  // Over the assistant's voice, only where the browser says that it takes the loudspeaker out.
  assert.equal(capture.hearsOver, false);
  const connected = [], source = { connect: (...to) => connected.push(to) };
  capture.compareWith(source);
  assert.equal(connected.length, 0);
  cancelled = true;
  assert.equal(capture.hearsOver, true);
  capture.compareWith(source);
  assert.deepEqual(connected, [[tap, 0, 1]], "what is played goes to the second input");

  // Android says so too, and still lets the voice through. A tablet that asks for desktop pages says that it is Linux.
  const linux = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
  const on = (userAgent, coarse) => {
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
    globalThis.matchMedia = query => ({ matches: coarse && query === "(pointer: coarse)" });
  };
  const oldMatch = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  const asBefore = () => { delete navigator.userAgent; if (oldMatch) Object.defineProperty(globalThis, "matchMedia", oldMatch); else delete globalThis.matchMedia; };
  t.after(asBefore);
  for (const phone of ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36", linux]) {
    on(phone, true);
    assert.equal(capture.hearsOver, false, phone);
    capture.compareWith(source);
    assert.equal(connected.length, 1, "nothing is compared where nobody listens");
  }
  on(linux, false);
  assert.equal(capture.hearsOver, true, "a computer with Linux takes it out");
  asBefore();
  const noise = seed => Float32Array.from({ length: 16384 }, (_, i) => 0.25 * Math.sin(i * i * seed / 90_000 + Math.sin(i / 70)));
  const played = noise(1), feed = (mic, speaker) => { queued.length = 0; for (let i = 0; i < mic.length; i += 2048) processor.process([[mic.slice(i, i + 2048)], [speaker.slice(i, i + 2048)]]); for (const data of queued) tap.port.onmessage({ data }); };
  capture.setListening(true, "over");
  feed(played.map(value => value / 2), played);
  feed(silence, silence);
  assert.equal(clips.length, 1, "its own echo is nobody");
  feed(noise(3), played);
  feed(silence, silence);
  assert.equal(clips.length, 2, "a person is heard over it");
  capture.stop();
});

test("voice approval prompts, buttons and short spoken answers resolve the displayed card in the original turn", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const f329Keys = ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"];
  const savedF329Descriptors = f329Keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const key of f329Keys) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");

  let capture, transcript;
  const transcriptions = [], deviceSpoken = [], kokoroSpoken = [], played = [];
  window.speechSynthesis = Object.assign(new EventTarget(), {
    getVoices: () => ["en-US", "pt-BR", "bg-BG"].map(lang => ({ lang, localService: true })),
    speak(utterance) { deviceSpoken.push([utterance.lang, utterance.text]); setTimeout(() => utterance.onend?.(), 20); },
    cancel() {},
  });
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  t.mock.method(MicCapture.prototype, "start", async function () { capture = this; });
  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16000;
    currentTime = 0;
    async resume() {}
    async close() {}
    async decodeAudioData(data) { return { duration: 0.02, text: new TextDecoder().decode(data) }; }
    createBufferSource() {
      return { connect() {}, stop() {}, start() { played.push(this.buffer.text); setTimeout(() => this.onended?.(), 20); } };
    }
  };
  globalThis.AudioContext = window.AudioContext;
  const chatId = "approval-chat";
  const chat = { id: chatId, running: false };
  let preparedReply, pendingScreen, pendingClaim, owner;
  const screenDecisions = [];
  let speechProvider = "kokoro";
  let elevenDisclosurePolicy = "ask";
  const cloudReplies = [];
  const voiceSettingsPuts = [];
  const spoken = [], spokenVoices = [], decisions = [], messages = [];
  const state = useApp.getState();
  let recognitionGate, audioGate, failDecision = false, silent = false, privacyFallbackText;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.startsWith("/api/voice/status")) return Response.json({ ready: true, stage: "ready", provider: speechProvider, voice: "af_heart",
      voices: [
        { id: "af_heart", name: "Heart", locale: "en" },
        { id: "am_fenrir", name: "Fenrir", locale: "en" },
        { id: "pf_dora", name: "Dora", locale: "pt-BR" },
        { id: "pm_alex", name: "Alex", locale: "pt-BR" },
      ] });
    if (url === "/api/voice/settings") {
      const statusPayload = {
        provider: "elevenlabs",
        elevenLabs: { connected: true, voiceId: "preview-voice", voices: [{ id: "preview-voice", name: "Test voice" }], disclosurePolicy: elevenDisclosurePolicy },
        local: { available: true, downloaded: true, ready: true, voices: [] },
      };
      if (options?.method === "PUT") {
        const body = JSON.parse(options.body);
        voiceSettingsPuts.push(body);
        if (body.disclosurePolicy) elevenDisclosurePolicy = body.disclosurePolicy;
        statusPayload.elevenLabs.disclosurePolicy = elevenDisclosurePolicy;
        return Response.json({ ok: true, status: statusPayload });
      }
      return Response.json(statusPayload);
    }
    if (url === "/api/voice/speak") {
      const body = JSON.parse(options.body);
      if (body.provider === "elevenlabs") cloudReplies.push(body);
      if (body.localFallback) kokoroSpoken.push(body.text);
      spoken.push(body.text);
      spokenVoices.push(body.voice);
      if (audioGate) await audioGate;
      if (privacyFallbackText && body.text === privacyFallbackText && body.provider === "elevenlabs") {
        return new Response(null, { status: 204, headers: { "X-Voice-Provider": "device", "X-Voice-Fallback-Reason": "privacy" } });
      }
      return silent ? new Response(null, { status: 204 }) : new Response(new TextEncoder().encode(body.text));
    }
    if (url.startsWith("/api/voice/transcribe")) {
      const text = transcript;
      const query = new URL(url, window.location.href).searchParams;
      transcriptions.push({ method: options.method, language: query.get("language"), answer: query.get("answer") });
      if (recognitionGate) await recognitionGate;
      return Response.json({ text });
    }
    if (url === "/api/plugins/fastforward/review") {
      const { draftKey, tab, claim } = JSON.parse(options.body);
      if (pendingClaim && claim !== pendingClaim) return Response.json({ choose: pendingClaim });
      if (pendingClaim && claim === pendingClaim) pendingClaim = undefined;
      if (pendingScreen && !owner) owner = { draftKey, tab };
      if (owner) assert.deepEqual({ draftKey, tab }, owner);
      return Response.json({ card: pendingScreen ?? null });
    }
    if (url === "/api/plugins/fastforward/decision") {
      const { draftKey, tab, ...decision } = JSON.parse(options.body);
      assert.equal(draftKey, chatId);
      assert.equal(tab, owner.tab);
      pendingScreen = undefined;
      owner = undefined;
      screenDecisions.push(decision);
      return Response.json(decision.decision === "approve" ? { proposal: { prompt: preparedReply, data: [], unseenNames: [], screenCount: 1, createdAt: Date.now() } } : { ok: true });
    }
    throw Error("Unexpected request " + url);
  });
  t.mock.method(api, "decide", async (id, body) => {
    decisions.push({ id, ...body });
    if (failDecision) { failDecision = false; throw Error("Temporary failure"); }
  });
  function display(part, final) {
    const parts = final ? [{ ...part, status: decisions.at(-1)?.decision === "deny" ? "denied" : "approved" }, { type: "text", id: "done", text: final }] : [part];
    state.set({ chats: [{ ...chat, running: !final }], messages: { [chatId]: [
      { id: ["web", "browser", "schedules", "model-provider", "google-calendar", "telegram"].includes(part.app) ? "reply-" + part.id : part.id === "first" ? "reply-en" : "reply-pt", chatId, role: "assistant", status: final ? "done" : "streaming", parts },
    ] } });
  }
  const card = { type: "approval", id: "first", kind: "send", status: "pending", app: "gmail", title: "Send the draft",
    account: "private account", fields: [{ label: "Recipient", value: "private@example.com" }],
    body: "private body ".repeat(120), details: JSON.stringify({ privatePayload: "x".repeat(4000) }), partial: true };
  state.set({ voiceFor: chatId, chats: [chat], messages: { [chatId]: [] }, send: async (id, text) => {
    messages.push({ id, text });
    display(card);
    return chatId;
  } });
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await act(async () => delay(25));
    state.set({ settings: { ...useApp.getState().settings, locale: "en" }, featureReview: undefined, voiceFor: null });
    window.close();
    delete globalThis.AudioContext;
    for (const [key, desc] of savedF329Descriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  await act(async () => root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode)))));
  async function waitFor(check) {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await act(async () => delay(15));
    }
    assert.fail("Timed out waiting for " + check + " — " + document.body.textContent.slice(-350));
  }
  const dialog = () => document.querySelector("[role=dialog]");
  const listening = () => /Listening for your answer|Aguardando sua resposta/.test(dialog().textContent);
  const button = (label) => [...dialog().querySelectorAll("button")].find(b => b.textContent === label);
  function say(text, ms = 160) {
    transcript = text;
    const audio = new Float32Array(16000 + ms * 16);
    for (let i = 0; i < ms * 16; i++) audio[i] = Math.sin(i / 8) / 4;
    return act(async () => capture.inject(audio));
  }
  await waitFor(() => dialog()?.textContent.includes("Ready when you are"));
  await say("Send my email", 600);
  await waitFor(listening);
  assert.deepEqual(messages, [{ id: chatId, text: "Send my email" }]);
  assert.deepEqual(spoken, ["Send this information? Say “Yes” or “No”."]);
  assert.ok(dialog().textContent.includes(card.details));
  assert.ok(button("Yes") && button("No"));
  assert.doesNotMatch(dialog().textContent, /I have read|Read the full request aloud/);
  await say("do not send", 550);
  await waitFor(listening);
  assert.deepEqual(transcriptions.map(({ answer }) => answer), [null, "1"], "only the answer to a card is marked as one");
  assert.deepEqual(decisions, []);
  assert.equal(spoken.at(-1), "Say “Yes” or “No”.");
  await say("Send.");
  await waitFor(() => decisions.length === 1);
  await say("send");
  assert.deepEqual(decisions, [{ id: chatId, partId: "first", decision: "approve", via: "voice" }]);
  await act(async () => display(card, "Your email was sent."));
  await waitFor(() => spoken.includes("Your email was sent."));

  // Switching the card while recognition is in flight must discard that answer.
  const second = { ...card, id: "second", kind: "write", app: "local-files", folderScope: "/Documents/Relatórios", canAlways: true, partial: false };
  await act(async () => {
    state.set({ settings: { ...state.settings, locale: "pt-BR" } });
    display(second);
  });
  await waitFor(listening);
  assert.equal(spoken.at(-1), "Fazer esta alteração? Diga “Sim” ou “Não”.");
  assert.ok(button("Sim") && button("Não"));
  assert.ok(dialog().textContent.includes("Neste computador"), "local-files VoiceApprovalCard renders the onComputer badge");
  assert.ok(dialog().textContent.includes("Permitir alterações futuras em toda a pasta /Documents/Relatórios sem perguntar"));
  let release;
  recognitionGate = new Promise(resolve => { release = resolve; });
  await say("Sim!");
  await waitFor(() => transcriptions.length === 4);
  const third = { ...second, id: "third" };
  await act(async () => { display(third); });
  await act(async () => { recognitionGate = undefined; release(); });
  await waitFor(listening);
  assert.equal(decisions.length, 1);
  await act(async () => dialog().querySelector("input[type=checkbox]").click());
  await say("Sim!");
  await waitFor(() => decisions.length === 2);
  assert.deepEqual(decisions[1], { id: chatId, partId: "third", decision: "approve", via: "voice" });
  // A click takes effect even while synthesis is pending. Echo from the prompt cannot submit a decision.
  let releaseAudio;
  audioGate = new Promise(resolve => { releaseAudio = resolve; });
  const fourth = { ...second, id: "fourth" };
  await act(async () => display(fourth));
  const beforeEcho = transcriptions.length;
  await say("Sim");
  assert.equal(transcriptions.length, beforeEcho);
  failDecision = true;
  await act(async () => button("Não").click());
  assert.deepEqual(decisions[2], { id: chatId, partId: "fourth", decision: "deny", via: "click" });
  await act(async () => { audioGate = undefined; silent = true; releaseAudio(); });
  await waitFor(listening);
  assert.ok(dialog().querySelector("[role=alert]"));
  await say("Não.");
  assert.deepEqual(decisions[3], { id: chatId, partId: "fourth", decision: "deny", via: "voice" });
  silent = false;
  await act(async () => display(fourth, "A ação foi cancelada."));
  await waitFor(() => spoken.includes("A ação foi cancelada."));
  assert.equal(useApp.getState().voiceFor, chatId);

  // Web permission choices are shared by chat and the voice screen. Only an approval button persists a choice.
  const sha = value => createHash("sha256").update(value).digest("hex");
  const site = "https://docs.example.test:8443";
  const url = site + "/private-report?edition=morning";
  const web = { type: "approval", status: "pending", kind: "send", app: "web", verifyDisplayedRequest: true, canAlways: true };
  const primary = { kind: "page", value: sha(url) };
  const alternatives = [{ kind: "domain", value: site }];
  const domain = { ...web, id: "domain", title: "Open this page?", fields: [{ label: "URL", value: url }],
    details: JSON.stringify({ method: "GET", url }), remember: { kind: "web-scope", primary, alternatives } };
  const page = { ...domain, id: "page", remember: { ...domain.remember, alternatives: [] } };
  // Older cards carry the two scopes separately.
  const searches = { ...web, id: "searches", title: "Search?", fields: [{ label: "Query", value: "weather" }],
    details: JSON.stringify({ query: "weather", requests: [{ method: "GET", url: "https://search.example.test/?q=weather" }] }),
    webPermission: { kind: "query", value: sha("weather") }, webPermissionAlternatives: [{ kind: "searches" }] };
  const webClicks = [[domain, "domain"], [{ ...domain, id: "exact-page" }, "page"],
    [searches, "searches"], [{ ...searches, id: "exact-query" }, "query"]];
  const radio = (scope) => document.querySelector(`[role=radio][value="${scope}"]`);
  const trustWeb = { ...card, verifyDisplayedRequest: true, id: "trust-web", app: "web", canAlways: true, partial: false,
    disclosureTrustTarget: { kind: "web", connector: "web_fetch", label: "Read web page" } };
  for (const [part, kind, spokenOnly] of [...webClicks, [page, "page"], [{ ...page, id: "spoken-page" }, "page", true],
    [{ ...domain, id: "spoken-domain" }, "domain", true], [{ ...searches, id: "spoken-searches" }, "searches", true], [trustWeb, "trust"]]) {
    const displayedHash = sha(part.details);
    await act(async () => display(part));
    await waitFor(listening);
    const payloadRegion = dialog().querySelector("[role=region]");
    if (kind === "trust") {
      const checkbox = dialog().querySelector("input[type=checkbox]");
      assert.ok(checkbox);
      assert.equal(payloadRegion.contains(checkbox), false, "Always trust control must stay pinned outside the scrolled payload");
      await act(async () => checkbox.click());
      await act(async () => delay(710));
      await act(async () => button("Sim").click());
      await waitFor(() => decisions.at(-1)?.partId === part.id);
      assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, displayedHash, decision: "approve", always: true, via: "click" });
    } else {
      const targetRadio = radio(kind);
      if (part.remember?.alternatives.length) {
        assert.ok(radio("domain").textContent.includes(site));
        assert.ok(!radio("domain").textContent.includes("private-report"));
        assert.ok(radio("page"));
        assert.ok(!spoken.at(-1).includes(site));
      }
      assert.equal(payloadRegion.contains(targetRadio), false, "Web permission choices must stay pinned outside the scrolled payload");
      assert.equal(radio("once").getAttribute("aria-checked"), "true");
      await act(async () => targetRadio.click());
      assert.equal(targetRadio.getAttribute("aria-checked"), "true");
      if (!spokenOnly) {
        await act(async () => delay(710)); // A deliberate new button decision in the same voice view.
        await act(async () => button("Sim").click());
        await waitFor(() => decisions.at(-1)?.partId === part.id);
        assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, displayedHash, decision: "approve", always: true, webPermissionKind: kind, via: "click" });
      } else {
        await say("Sim.");
        assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, displayedHash, decision: "approve", via: "voice" });
      }
    }
    await act(async () => display(part, "Concluído " + part.id + "."));
    await waitFor(() => spoken.includes("Concluído " + part.id + "."));
  }
  for (const [locale, request, word, final] of [
    ["en", "Schedule a daily reading", "Yes", "I created the daily reading task."],
    ["pt-BR", "Agende uma leitura diária", "Sim", "Criei a tarefa de leitura diária."],
  ]) {
    const task = { ...card, app: "schedules", kind: "write", id: "schedule-" + locale,
      title: request, fields: [{ label: locale === "en" ? "Project" : "Projeto", value: "Garden Club" }, { label: "URL", value: "https://example.test/private" }], body: "private ".repeat(1000) };
    await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async (_id, text) => {
      assert.equal(text, request);
      display(task);
      return chatId;
    } }));
    // Wait for playback of the previous final reply and its speaker echo to end.
    await act(async () => delay(430));
    await say(request, 700);
    await waitFor(listening);
    for (const field of task.fields) assert.ok(dialog().textContent.includes(field.value));
    assert.ok(dialog().textContent.includes(task.body.trim()));
    assert.ok(!spoken.at(-1).includes("private"));
    const count = decisions.length;
    for (let i = 0; i < 4; i++) {
      await say(locale === "pt-BR" ? "Talvez" : "Maybe", 300);
      await waitFor(listening);
    }
    assert.equal(decisions.length, count);
    await say(word, 300);
    await waitFor(() => decisions.at(-1)?.partId === task.id);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: task.id, decision: "approve", via: "voice" });
    await act(async () => display(task, final));
    await waitFor(() => spoken.includes(final));
    assert.equal(useApp.getState().voiceFor, chatId);
  }
  // Spoken replies resolve the visible read request only, even with the permanent option checked.
  for (const [locale, name, readDuration, request, answer, decision, final] of [
    ["en", "Telegram", "once", "Check the project channel", "Yes", "approve", "There are no new posts."],
    ["pt-BR", "Telegram", "chat", "Verifique as mensagens de hoje", "Não", "deny", "Não li as mensagens."],
  ]) {
    const app = name.toLowerCase();
    const part = { ...card, app, id: "read-" + app + "-" + locale, kind: "read", title: request, readDuration,
      partial: false, canAlways: true, remember: { kind: "plugin-read-auto", target: { pluginId: app, policyKey: "readPolicy", label: name } } };
    await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async (id, text) => {
      assert.deepEqual([id, text], [chatId, request]);
      display(part);
      return id;
    } }));
    await act(async () => delay(430));
    await say(request, 700);
    await waitFor(listening);
    assert.ok(dialog().textContent.includes(part.details));
    assert.ok(!spoken.at(-1).includes("private"));
    const checkbox = dialog().querySelector("input[type=checkbox]");
    assert.equal(checkbox.checked, false);
    await act(async () => checkbox.click());
    await say(answer);
    await waitFor(() => decisions.at(-1)?.partId === part.id);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision, via: "voice" });
    await act(async () => display(part, final));
    await waitFor(() => spoken.includes(final));
    assert.equal(useApp.getState().voiceFor, chatId);
  }
  for (const [locale, request, yes, always, final, effect = "calendarPublish"] of [
    ["en", "Publish the planning event", "Yes", "Always allow these changes", "I published the planning event."],
    ["pt-BR", "Publique o evento de planejamento", "Sim", "Sempre permitir estas alterações", "Publiquei o evento de planejamento."],
    ["en", "Give guests editing access", "Yes", "Always allow these changes", "Guests can edit the event.", "calendarGuestEdit"],
    ["pt-BR", "Permita que os convidados editem", "Sim", "Sempre permitir estas alterações", "Os convidados podem editar o evento.", "calendarGuestEdit"],
  ]) {
    const part = { ...card, app: "google-calendar", id: effect + locale, kind: "share",
      partial: false, canAlways: true, sensitiveScopes: [{ effect, target: "Work calendar", spokenTarget: "Work calendar" }] };
    await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async () => { display(part); return chatId; } }));
    await act(async () => delay(430));
    await say(request, 700);
    await waitFor(listening);
    assert.ok(button(always));
    assert.ok(dialog().textContent.includes("Work calendar"));
    const expectedEffect = effect === "calendarPublish"
      ? (locale === "en" ? /calendar.s readers.*Work calendar/ : /leitores da agenda.*Work calendar/)
      : (locale === "en" ? /guests permission to edit.*Work calendar/ : /convidados editem.*Work calendar/);
    assert.match(spoken.at(-1), expectedEffect);
    assert.ok(dialog().textContent.includes(part.details));
    assert.ok(!spoken.at(-1).includes("privatePayload"));
    const count = decisions.length;
    await say(yes);
    await waitFor(() => decisions.length === count + 1);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision: "approve", via: "voice" });
    await act(async () => display(part, final));
    await waitFor(() => spoken.includes(final));
    assert.equal(useApp.getState().voiceFor, chatId);
  }
  await t.test("the Hosted Browser model choice is independent of permission to open a page", async () => {
    const { translator } = await import("../shared/messages.ts");
    const { translate } = await import("../src/locales/index.ts");
    for (const [locale, provider, request, answer, decision, final] of [
      ["en", "Google", "Use Hosted Browser", "Yes", "approve", "The page is ready."],
      ["pt-BR", "OpenRouter", "Use o Navegador Isolado", "Não", "deny", "A página está pronta."],
    ]) {
      const t = translator(locale);
      const part = { type: "approval", id: "browser-model-" + locale, app: "model-provider", kind: "send", status: "pending",
        account: provider, title: t("plugin.browser.modelSwitch.title"), body: t("plugin.browser.modelSwitch.body", { provider }),
        fields: [], canAlways: false, oneTimeReason: "browser-model-switch" };
      const open = { type: "approval", id: "browser-open-" + locale, app: "browser", kind: "send", status: "pending",
        title: t("plugin.browser.open", { host: "portal.example.test" }), fields: [{ label: "URL", value: "https://portal.example.test/" }],
        canAlways: true, remember: { kind: "browser-site", site: { origin: "https://portal.example.test", permission: "access" } } };
      await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async (_id, text) => {
        assert.equal(text, request);
        display(open);
        return chatId;
      } }));
      await act(async () => delay(430));
      await say(request, 700);
      await waitFor(listening);
      assert.ok(spoken.at(-1).startsWith(translate(locale, "voice.approval.open")));
      await say(translate(locale, "common.yes"));
      await waitFor(() => decisions.at(-1)?.partId === open.id);
      assert.deepEqual(decisions.at(-1), { id: chatId, partId: open.id, decision: "approve", via: "voice",
        browserConsent: { origin: "https://portal.example.test" } });
      await act(async () => display(part));
      await waitFor(listening);
      assert.ok(spoken.at(-1).startsWith(translate(locale, "voice.approval.browserModelSwitch", { provider })));
      assert.ok(!spoken.at(-1).includes(part.body));
      assert.ok(button(translate(locale, "browser.modelSwitch.switch")) && button(translate(locale, "browser.modelSwitch.keep")));
      await say(answer);
      await waitFor(() => decisions.at(-1)?.partId === part.id);
      assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision, via: "voice" });
      await act(async () => display(part, final));
      await waitFor(() => spoken.includes(final));
    }
  });
  for (const [locale, question, word, final] of [
    ["en", "Send this private context to the selected model?", "Send", "I summarized the booking."],
    ["pt-BR", "Enviar este contexto privado ao modelo selecionado?", "Enviar", "Resumi a reserva."],
  ]) {
    const part = { ...card, app: "model-provider", account: "selected-model", id: "model-" + locale, title: question,
      partial: false, canAlways: true, modelDisclosureCategories: ["memory"] };
    await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async () => {
      display(part);
      return chatId;
    } }));
    await act(async () => delay(430));
    await say(locale === "en" ? "Summarize my booking" : "Resuma minha reserva", 700);
    await waitFor(listening);
    assert.ok(spoken.at(-1).startsWith(question));
    assert.ok(!spoken.at(-1).includes(part.account));
    assert.ok(dialog().textContent.includes(part.details) && dialog().textContent.includes(part.account));
    assert.ok(button(locale === "en" ? "Yes" : "Sim") && button(locale === "en" ? "No" : "Não"));
    const count = decisions.length;
    await say(word, 300);
    await waitFor(() => decisions.length === count + 1);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision: "approve", via: "voice" });
    await act(async () => display(part, final));
    await waitFor(() => spoken.includes(final));
    assert.equal(useApp.getState().voiceFor, chatId);
    await act(async () => delay(430));
    assert.equal(dialog().querySelector('option[value="local-device"]'), null, "legacy 'Device voice (fast)' option must be removed");
    const picker = dialog().querySelector(`option[value="${locale === "pt-BR" ? "pf_dora" : "af_heart"}"]`)?.parentElement;
    assert.ok(picker, `expected compatible Kokoro voice picker for ${locale}`);
    const optionValues = [...picker.querySelectorAll("option")].map(o => o.value);
    assert.deepEqual(optionValues, locale === "pt-BR" ? ["pf_dora", "pm_alex"] : ["af_heart", "am_fenrir"],
      "voice picker must show only voices compatible with the selected provider and language");
    const altVoice = locale === "pt-BR" ? "pm_alex" : "am_fenrir";
    const setSelectValue = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
    await act(async () => { setSelectValue.call(picker, altVoice); picker.dispatchEvent(new Event("change", { bubbles: true })); });
    assert.equal(picker.value, altVoice, "selecting a compatible voice updates the picker");
    const next = { ...part, id: "background-click-" + locale, modelDisclosureCategories: undefined, modelDisclosureSensitive: true };
    await act(async () => state.set({ send: async () => { display(next); return chatId; } }));
    await say(locale === "en" ? "Use my saved note" : "Use minha memória", 700);
    await waitFor(listening);
    assert.ok(spoken.at(-1).startsWith(question));
    assert.equal(spokenVoices.at(-1), altVoice, "approval prompt must speak using the newly selected compatible voice");
    assert.ok(dialog().textContent.includes(locale === "en" ? `To ${next.account}` : `Para ${next.account}`), "model-provider card must show destination direction ('To', not 'From')");
    assert.ok(button(locale === "en" ? "Manage chat model permissions" : "Gerenciar permissões do modelo de conversa"));
    await act(async () => button(locale === "en" ? "Don’t ask again" : "Não perguntar novamente").click());
    await waitFor(() => decisions.at(-1)?.partId === next.id);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: next.id, decision: "approve", via: "click", always: true });
    await act(async () => display(next, final));
    await waitFor(() => spoken.at(-1) === final);
    assert.equal(deviceSpoken.length, 0, "no browser SpeechSynthesis fallback should fire when Kokoro is active");
  }
  await t.test("online OCR sends only the spoken decision and keeps the image and file details on screen", async () => {
    const { translate } = await import("../src/locales/index.ts");
    const { translator } = await import("../shared/messages.ts");
    for (const [locale, request, answer, decision, final] of [
      ["en", "Read the dates from this image", "Yes", "approve", "The event is on March third."],
      ["pt-BR", "Leia as datas desta imagem", "Não", "deny", "Mantive a imagem neste dispositivo."],
    ]) {
      const tr = translator(locale);
      const preview = { id: "page3", label: "fixture.pdf", mimeType: "image/jpeg", data: "/9j/4AAQ" };
      const part = { ...card, app: "model-provider", account: "fixture / vision", id: "ocr-" + locale, title: tr("disclosure.ocrTitle"),
        body: tr("disclosure.ocrNotice"), partial: false, canAlways: true, remember: { kind: "model-disclosure", scope: "images" }, previews: [preview] };
      await act(async () => state.set({ settings: { ...useApp.getState().settings, locale }, send: async () => { display(part); return chatId; } }));
      await act(async () => delay(430));
      await say(request, 650);
      await waitFor(listening);
      assert.ok(spoken.at(-1).startsWith(translate(locale, "voice.approval.onlineOcr")));
      assert.doesNotMatch(spoken.at(-1), /fixture|privatePayload|9j\/4AAQ/);
      assert.equal(dialog().querySelector('img[src^="data:image/jpeg"]')?.alt, preview.label);
      assert.ok(dialog().textContent.includes(part.body) && dialog().textContent.includes(part.details));
      await say(answer);
      await waitFor(() => decisions.at(-1)?.partId === part.id);
      assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision, via: "voice" });
      await act(async () => display(part, final));
      await waitFor(() => spoken.at(-1) === final);
      assert.equal(useApp.getState().voiceFor, chatId);
    }
  });
  await t.test("Bulgarian approvals use the local device voice, recognize Да and Не, and resume the same chat", async () => {
    const { translate } = await import("../src/locales/index.ts");
    const yourTurn = () => dialog().textContent.includes(translate("bg", "voice.yourTurn"));
    const question = "Създаване на тази планирана задача?";
    const commands = "Кажете „Да“ или „Не“.";
    const remoteSpeech = spoken.length;
    await act(async () => state.set({ settings: { ...useApp.getState().settings, locale: "bg" } }));
    await waitFor(yourTurn);
    for (const [request, answer, decision, final] of [
      ["Напомняй ми да чета сутрин.", "Да!", "approve", "Създадох задачата."],
      ["Напомняй ми да чета вечер.", "Не.", "deny", "Отказах създаването на задачата."],
    ]) {
      const part = { ...card, id: "bg-" + decision, app: "schedules", kind: "write", title: request };
      await act(async () => state.set({ send: async (id, text) => {
        assert.deepEqual([id, text], [chatId, request]);
        display(part);
        return chatId;
      } }));
      const local = deviceSpoken.length;
      await say(request, 700);
      await waitFor(() => dialog().textContent.includes(translate("bg", "voice.approval.listening")));
      assert.ok(button("Да") && button("Не"));
      for (const text of [question, commands, part.fields[0].value, part.body.trim(), part.details]) {
        assert.ok(dialog().textContent.includes(text));
      }
      const prompt = ["bg-BG", question + " " + commands];
      assert.deepEqual(deviceSpoken.slice(local), [prompt], "only the approval prompt is spoken, never the private payload");
      const expectedSpeech = [prompt];
      if (decision === "deny") {
        const beforeRetry = decisions.length;
        await say("Най."); // A possible Whisper mishearing of a short Не.
        await waitFor(() => deviceSpoken.length === local + 2 && dialog().textContent.includes(translate("bg", "voice.approval.listening")));
        assert.equal(decisions.length, beforeRetry);
        expectedSpeech.push(["bg-BG", commands]);
        assert.deepEqual(deviceSpoken.slice(local), expectedSpeech);
      }
      const beforeAnswer = transcriptions.length;
      await say(answer);
      await waitFor(() => decisions.at(-1)?.partId === part.id);
      assert.deepEqual(transcriptions.slice(beforeAnswer), [{ method: "POST", language: "bg", answer: "1" }]);
      assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, decision, via: "voice" });
      await act(async () => display(part, final));
      await waitFor(yourTurn);
      assert.deepEqual(deviceSpoken.slice(local), [...expectedSpeech, ["bg-BG", final]]);
      assert.equal(spoken.length, remoteSpeech, "Bulgarian playback stays on device when Kokoro has no matching voice");
      assert.equal(useApp.getState().voiceFor, chatId);
    }
  });
  await import("../plugins/fastforward/client.tsx");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  const { dispatchPluginEvent } = await import("../src/lib/pluginEvents.ts");
  for (const [locale, question, word, reply] of [
    ["en", "Send this screen text to the Fast-Forward model?", "Yes", "Review the library schedule."],
    ["pt-BR", "Enviar este texto da tela ao modelo do Fast-Forward?", "Enviar", "Revisar o horário da biblioteca."],
  ]) {
    preparedReply = reply;
    owner = undefined;
    const screen = { ...card, app: "desktop", id: "screen-" + locale, reason: "desktop-inference",
      account: "fixture / screen", canAlways: false, verifyDisplayedRequest: true };
    await act(async () => {
      useFastForward.setState({ promptPrepEnabled: true, statusLoaded: true });
      state.set({ settings: { ...useApp.getState().settings, locale }, plugins: [{ id: "fastforward", state: "ready" }],
        chats: [chat], messages: { [chatId]: [] } });
    });
    const prepare = [...dialog().querySelectorAll("button")].find(b => /Fast-Forward/i.test(b.getAttribute("aria-label") ?? ""));
    assert.equal(prepare, undefined, "no Fast-Forward composer button is rendered; shortcut review remains active");
    pendingScreen = screen;
    await act(async () => dispatchPluginEvent("fastforward", "review", {}));
    await waitFor(listening);
    assert.ok(button(locale === "en" ? "Yes" : "Sim") && button(locale === "en" ? "No" : "Não"));
    assert.ok(spoken.at(-1).startsWith(question));
    assert.ok(!spoken.at(-1).includes("private"));
    assert.ok(dialog().textContent.includes(screen.details));
    const count = screenDecisions.length;
    await say(word);
    await waitFor(() => spoken.includes(reply));
    assert.equal(screenDecisions.length, count + 1);
    assert.deepEqual(screenDecisions.at(-1), { partId: screen.id, decision: "approve", via: "voice",
      displayedHash: createHash("sha256").update(screen.details).digest("hex") });
    assert.equal(useApp.getState().voiceFor, chatId);

    const previous = screenDecisions.length;
    const claimQuestion = locale === "en" ? "Review the desktop shortcut" : "Revisar o texto da tela do atalho";
    pendingScreen = { ...screen, id: "shortcut-" + locale };
    pendingClaim = pendingScreen.id;
    await act(async () => dispatchPluginEvent("fastforward", "review", {}));
    await waitFor(() => spoken.at(-1)?.startsWith(claimQuestion) && listening());
    assert.ok(!dialog().textContent.includes(screen.details));
    await say(locale === "en" ? "Yes" : "Sim");
    await waitFor(() => played.at(-1)?.startsWith(question) && listening());
    assert.equal(screenDecisions.length, previous);
    assert.ok(dialog().textContent.includes(screen.details));
    await say(locale === "en" ? "No" : "Não");
    await waitFor(() => screenDecisions.length === previous + 1);
    assert.deepEqual(screenDecisions.at(-1), { partId: "shortcut-" + locale, decision: "deny", via: "voice" });
    assert.equal(useApp.getState().voiceFor, chatId);

    // Hybrid Fast-Forward review with redacted keyframe thumbnails: exclude one frame via UI, approve by voice, resume session.
    const hybridQuestion = locale === "en"
      ? "Send this screen text and snapshots to the Fast-Forward model?"
      : "Enviar este texto da tela e capturas ao modelo do Fast-Forward?";
    const hybridCard = {
      ...screen,
      id: "hybrid-" + locale,
      previews: [
        { id: "kf-1", label: "Screen 1 · Preview (click)", mimeType: "image/jpeg", data: "/9j/4AAQ" },
        { id: "kf-2", label: "Screen 2 · Notes", mimeType: "image/jpeg", data: "/9j/4AAR" },
      ],
    };
    const hybridCount = screenDecisions.length;
    pendingScreen = hybridCard;
    await act(async () => dispatchPluginEvent("fastforward", "review", {}));
    await waitFor(() => spoken.at(-1)?.startsWith(hybridQuestion) && listening());
    assert.ok(!spoken.at(-1).includes("/9j/") && !spoken.at(-1).includes("private"));
    assert.equal(dialog().querySelectorAll("img").length, 2, "VoiceApprovalCard renders redacted keyframe thumbnails");
    const excludeBtn = [...dialog().querySelectorAll("button")].find(b => /^(Exclude|Excluir) Screen 1/i.test(b.getAttribute("aria-label") ?? ""));
    assert.ok(excludeBtn, "VoiceApprovalCard renders per-frame exclude toggle");
    await act(async () => excludeBtn.click());
    await say(word);
    await waitFor(() => screenDecisions.length === hybridCount + 1 && spoken.includes(reply));
    assert.deepEqual(screenDecisions.at(-1), {
      partId: hybridCard.id,
      decision: "approve",
      via: "voice",
      displayedHash: createHash("sha256").update(hybridCard.details).digest("hex"),
      excludedPreviewIds: ["kf-1"],
    });
    assert.equal(useApp.getState().voiceFor, chatId);
  }
  // Remount with cloud speech selected. Both decisions stay local, then the final reply uses its message identity,
  // privacy fallback shows a non-alert hint while active, and resuming ElevenLabs clears the hint.
  await act(async () => root.render(null));
  speechProvider = "elevenlabs";
  for (const [locale, question, answer, final] of [
    ["en", "Review the folder", "No", "The folder stayed private."],
    ["pt-BR", "Revisar a pasta", "Sim", "Concluí a revisão da pasta."],
  ]) {
    const part = { ...card, id: "local-scope-" + locale, kind: "write", app: "local-files", folderScope: "/Documents/Relatórios" };
    await act(async () => {
      state.set({ settings: { ...useApp.getState().settings, locale }, voiceFor: chatId, chats: [chat], messages: { [chatId]: [] },
        send: async () => { display(part); return chatId; } });
      root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode))));
    });
    await waitFor(() => dialog()?.textContent.includes(locale === "en" ? "Ready when you are" : "Pronto quando você estiver"));
    await act(async () => delay(430));
    const prior = cloudReplies.length, local = deviceSpoken.length;
    await say(question, 700);
    await waitFor(listening);
    // The question is the app's own phrase, so it needs no chat and has the same voice as the reply.
    assert.equal(cloudReplies.length, prior + 1);
    assert.equal(cloudReplies.at(-1).ownPhrase, true);
    assert.equal(cloudReplies.at(-1).chatId, undefined);
    assert.equal(deviceSpoken.length, local);
    assert.equal(dialog().textContent.includes(locale === "en" ? "Spoken locally for privacy." : "Lido localmente por privacidade."), false);
    await say(answer, 300);
    await waitFor(() => decisions.at(-1)?.partId === part.id);
    assert.equal(cloudReplies.length, prior + 1);
    await act(async () => display(part, final));
    await waitFor(() => cloudReplies.at(-1)?.text === final);
    assert.equal(cloudReplies.at(-1).chatId, chatId);
    assert.equal(cloudReplies.at(-1).messageId, "reply-pt");
    if (locale === "en") {
      const before = [cloudReplies.length, deviceSpoken.length, spoken.length];
      const delegated = {
        id: "live-private", chatId, role: "assistant", liveDelegation: { task: "Check the fixture inbox" },
        parts: [{ type: "text", id: "private-answer", text: "Private delegated answer." }],
      };
      for (const status of ["streaming", "done"]) {
        await act(async () => {
          state.set({ chats: [{ ...chat, running: status === "streaming" }], messages: { [chatId]: [{ ...delegated, status }] } });
        });
        await act(async () => delay(100));
      }
      assert.deepEqual([cloudReplies.length, deviceSpoken.length, spoken.length], before,
        "Ordinary Voice Mode must never speak a delegated response or forward it to ElevenLabs");
    }
    await act(async () => root.render(null));
  }
  // Privacy fallback during a cloud reply displays a hint and clears on the next ElevenLabs reply.
  {
    const privText = "Booking TR66257 was sent privately.";
    const pubText = "Everything else is ready now.";
    const webConsent = { ...card, id: "web-consent-1", app: "web", kind: "send" };
    privacyFallbackText = privText;
    await act(async () => {
      state.set({ settings: { ...useApp.getState().settings, locale: "en" }, voiceFor: chatId, chats: [chat], messages: { [chatId]: [] },
        send: async () => { display(webConsent); return chatId; } });
      root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode))));
    });
    await waitFor(() => dialog()?.textContent.includes("Ready when you are"));
    await act(async () => delay(430));
    await say("Open website", 700);
    await waitFor(listening);
    await say("Yes", 300);
    await waitFor(() => decisions.at(-1)?.partId === webConsent.id);
    await act(async () => display(webConsent, privText));
    await waitFor(() => dialog()?.textContent.includes("Spoken locally for privacy."));
    assert.equal([...dialog().querySelectorAll("[role=alert]")].some(el => el.textContent?.includes("Spoken locally")), false);
    privacyFallbackText = undefined;
    await act(async () => delay(430));
    await act(async () => {
      state.set({ messages: { [chatId]: [
        ...(useApp.getState().messages[chatId] ?? []),
        { role: "assistant", id: "reply-web-public", chatId, createdAt: 2, status: "done", parts: [{ type: "text", id: "done2", text: pubText }] },
      ] } });
    });
    await waitFor(() => cloudReplies.at(-1)?.text === pubText && !dialog()?.textContent.includes("Spoken locally for privacy."));
    await act(async () => root.render(null));
  }
  // Once one sentence in a reply triggers local privacy fallback, the rest of THAT reply stays locally
  // without ping-ponging back to ElevenLabs, shows "Always trust ElevenLabs" (click-only), and the next reply resumes cloud speech.
  {
    const s1 = "Sentence one is clear and public.";
    const s2 = "Sentence two mentions private details.";
    const s3 = "Sentence three stays local in the same reply.";
    const sNext = "Next reply resumes ElevenLabs cleanly.";
    const mixedMsg = {
      role: "assistant",
      id: "reply-mixed-privacy",
      chatId,
      createdAt: 1,
      status: "streaming",
      parts: [{ type: "text", id: "mx-1", text: "" }],
    };
    const nextMsg = {
      role: "assistant",
      id: "reply-next-clean",
      chatId,
      createdAt: 2,
      status: "done",
      parts: [{ type: "text", id: "mx-2", text: sNext }],
    };
    privacyFallbackText = s2;
    await act(async () => {
      state.set({
        settings: { ...useApp.getState().settings, locale: "en" },
        voiceFor: chatId,
        chats: [chat],
        messages: { [chatId]: [] },
        send: async () => {
          state.set({ chats: [{ ...chat, running: true }], messages: { [chatId]: [mixedMsg] } });
          return chatId;
        },
      });
      root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode))));
    });
    await waitFor(() => dialog()?.textContent.includes("Ready when you are"));
    await act(async () => delay(430));
    const cloudBefore = cloudReplies.length;
    const localBefore = kokoroSpoken.length, deviceBefore = deviceSpoken.length;
    await say("Read mixed reply", 700);
    await waitFor(() => useApp.getState().chats[0]?.running === true);
    await act(async () => {
      state.set({
        chats: [{ ...chat, running: false }],
        messages: {
          [chatId]: [{
            ...mixedMsg,
            status: "done",
            parts: [{ type: "text", id: "mx-1", text: `${s1} ${s2} ${s3}` }],
          }],
        },
      });
    });
    await waitFor(() => kokoroSpoken.includes(s3));
    assert.ok(dialog().textContent.includes("Local voice · Privacy"), "header pill reflects active privacy fallback");
    assert.ok(dialog().textContent.includes("Spoken locally for privacy."));
    assert.ok(button("Always trust ElevenLabs"), "Voice Mode renders click-only Always trust ElevenLabs button");
    assert.equal(cloudReplies.slice(cloudBefore).some((c) => c.text === s3), false, "same reply must not ping-pong back to ElevenLabs after privacy fallback");
    assert.deepEqual(kokoroSpoken.slice(localBefore), [s2, s3]);
    assert.equal(deviceSpoken.length, deviceBefore, "the computer's own voice isn't needed while Kokoro can speak");

    // Clicking "Always trust ElevenLabs" persists trust via PUT /api/voice/settings and clears the privacy banner.
    const putsBefore = voiceSettingsPuts.length;
    await act(async () => button("Always trust ElevenLabs").click());
    await waitFor(() => voiceSettingsPuts.length === putsBefore + 1);
    assert.equal(voiceSettingsPuts.at(-1).provider, "elevenlabs");
    assert.equal(voiceSettingsPuts.at(-1).disclosurePolicy, "trust");
    await waitFor(() => !dialog()?.textContent.includes("Spoken locally for privacy.") && dialog()?.textContent.includes("ElevenLabs · Streaming"));

    // Subsequent reply runs on ElevenLabs seamlessly.
    privacyFallbackText = undefined;
    await act(async () => {
      state.set({
        messages: {
          [chatId]: [
            ...(useApp.getState().messages[chatId] ?? []),
            nextMsg,
          ],
        },
      });
    });
    await waitFor(() => cloudReplies.at(-1)?.text === sNext);
    await act(async () => root.render(null));
  }
  // App name & version surfaces render the small "experimental" disclaimer in EN and pt-BR.
  {
    const { Wordmark } = await import("../src/design/icons.tsx");
    const { HelpSection } = await import("../src/features/settings/sections/HelpSection.tsx");
    for (const locale of ["en", "pt-BR"]) {
      await act(async () => {
        state.set({
          settings: { ...useApp.getState().settings, locale },
          runtime: { ...useApp.getState().runtime, version: "0.1.0", piVersion: "1.0.0" },
        });
        root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {},
          createElement("div", {}, createElement(Wordmark), createElement(HelpSection)),
        )));
      });
      await waitFor(() => document.body.textContent.includes("0.1.0"));
      const matches = document.body.textContent.match(/experimental/g) ?? [];
      assert.ok(matches.length >= 2, `Expected experimental label next to Wordmark and HelpSection version in ${locale}`);
      await act(async () => root.render(null));
    }
  }
  const { VoiceSection } = await import("../src/features/settings/sections/VoiceSection.tsx");
  const { voicePreviewText } = await import("../shared/voice.ts");
  for (const [locale, label] of [["en", "Preview"], ["pt-BR", "Ouvir prévia"]]) {
    await act(async () => {
      state.set({ settings: { ...useApp.getState().settings, locale } });
      root.render(createElement(Tooltip.Provider, {}, createElement(VoiceSection)));
    });
    const preview = () => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    await waitFor(preview);
    await act(async () => preview().click());
    await waitFor(() => played.at(-1) === voicePreviewText(locale));
    assert.deepEqual(cloudReplies.at(-1), { preview: true, provider: "elevenlabs", text: voicePreviewText(locale), voice: "preview-voice" });
    await act(async () => root.render(null));
  }
  const { PluginGlobalOverlays, PluginComposerBanners } = await import("../src/lib/pluginUi.tsx");
  const inlineReview = () => document.querySelector("[data-screen-review]");
  const reviewButton = label => [...inlineReview().querySelectorAll("button")].find(b => b.textContent === label);
  await act(async () => {
    state.set({ voiceFor: null });
    root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {},
      createElement(PluginComposerBanners, { draftKey: chatId, enabledPluginIds: new Set(["fastforward"]) }),
      createElement(PluginGlobalOverlays, { enabledPluginIds: new Set(["fastforward"]) }))));
  });
  for (const [locale, yes, no] of [["en", "Yes", "No"], ["pt-BR", "Sim", "Não"]]) {
    for (const allow of [false, true]) {
      const screen = { ...card, id: "manual-" + locale + allow, reason: "desktop-inference", app: "desktop",
        account: "fixture / screen", canAlways: false, verifyDisplayedRequest: true };
      await act(async () => {
        useFastForward.getState().setActiveDraftKey(chatId);
        state.set({ settings: { ...useApp.getState().settings, locale } });
        pendingScreen = screen;
        dispatchPluginEvent("fastforward", "review", {});
      });
      await waitFor(() => inlineReview()?.querySelector("pre")?.textContent === screen.details);
      assert.equal(dialog(), null, "screen approval stays inline with the composer");
      // Successive inline cards share the same double-click guard in this conversation.
      await act(async () => delay(750));
      const before = screenDecisions.length;
      await act(async () => reviewButton(allow ? yes : no).click());
      await waitFor(() => screenDecisions.length === before + 1);
      assert.deepEqual(screenDecisions.at(-1), { partId: screen.id, decision: allow ? "approve" : "deny", via: "click",
        ...(allow ? { displayedHash: createHash("sha256").update(screen.details).digest("hex") } : {}) });
      await waitFor(() => useApp.getState().featureReview === undefined);
    }
  }
  pendingClaim = "shortcut-click";
  pendingScreen = { ...card, id: pendingClaim, reason: "desktop-inference", app: "desktop", canAlways: false };
  await act(async () => dispatchPluginEvent("fastforward", "review", {}));
  await waitFor(() => Boolean(inlineReview()));
  assert.equal(inlineReview().querySelector("pre")?.textContent ?? "", "");
  await act(async () => delay(750));
  const beforeClaim = screenDecisions.length;
  await act(async () => reviewButton("Sim").click());
  await waitFor(() => inlineReview()?.querySelector("pre")?.textContent === card.details);
  await act(async () => reviewButton("Sim").click());
  assert.equal(screenDecisions.length, beforeClaim, "a second click on the chooser cannot send the newly revealed screen text");
  await act(async () => delay(750));
  await act(async () => reviewButton("Não").click());
  await waitFor(() => screenDecisions.length === beforeClaim + 1);
  const { ApprovalCard } = await import("../src/features/chat/Parts.tsx");
  for (const [part, kind] of webClicks) {
    const displayedHash = sha(part.details);
    await act(async () => root.render(createElement(ApprovalCard, { key: part.id, part, chatId })));
    assert.equal(radio("once").getAttribute("aria-checked"), "true");
    await act(async () => radio(kind).click());
    const primary = document.querySelector("footer button.btn-primary");
    assert.ok(primary);
    const count = decisions.length;
    await act(async () => primary.click());
    assert.equal(decisions.length, count, "a double click must not authorize the replacement card, even across plugins");
    await act(async () => delay(710));
    await act(async () => primary.click());
    await waitFor(() => decisions.at(-1)?.partId === part.id);
    assert.deepEqual(decisions.at(-1), { id: chatId, partId: part.id, displayedHash, decision: "approve", always: true, webPermissionKind: kind, via: "click" });
  }
  const modelCard = { ...card, app: "model-provider", account: "openai / gpt-6.1-sol", id: "model-chat-card",
    title: "Send this private context to the selected model?", partial: false, canAlways: true, modelDisclosureCategories: ["memory"] };
  await act(async () => state.set({ settings: { ...useApp.getState().settings, locale: "en" } }));
  await act(async () => root.render(createElement(ApprovalCard, { key: modelCard.id, part: modelCard, chatId })));
  assert.ok(document.body.textContent.includes("To openai / gpt-6.1-sol"));
  assert.ok(!document.body.textContent.includes("From openai / gpt-6.1-sol"));
  const modelButtons = [...document.querySelectorAll("footer button")].map(b => b.textContent);
  // Keep the two one-time decisions together before the persistent permission.
  assert.deepEqual(modelButtons, ["Send", "Don't send", "Don’t ask again"]);
  await act(async () => delay(710));
  await act(async () => [...document.querySelectorAll("footer button")].find(b => b.textContent === "Don’t ask again").click());
  await waitFor(() => decisions.at(-1)?.partId === modelCard.id);
  assert.deepEqual(decisions.at(-1), { id: chatId, partId: modelCard.id, decision: "approve", always: true, via: "click" });
  const mandatory = { ...modelCard, id: "high-risk-model-card", canAlways: false, modelDisclosureCategories: undefined };
  await act(async () => root.render(createElement(ApprovalCard, { key: mandatory.id, part: mandatory, chatId })));
  assert.ok(document.body.textContent.includes("Manage chat model permissions"));
  assert.equal([...document.querySelectorAll("footer button")].some(b => b.textContent === "Don’t ask again"), false);
});

test("the microphone captures a short decision with the same lead-in immediately after playback or after a pause", async () => {
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  function record(quietMs, decision) {
    const clips = [];
    const capture = new MicCapture({ sampleRate: 16000 }, { onLevel() {}, onUtterance: clip => clips.push(clip) });
    capture.setListening(true, decision);
    capture.inject(new Float32Array(quietMs * 16));
    const word = Float32Array.from({ length: 160 * 16 }, (_, i) => Math.sin(i / 8) / 4);
    capture.inject(word);
    capture.inject(new Float32Array(16000));
    return clips;
  }
  const immediate = record(0, true);
  assert.equal(immediate.length, 1);
  assert.equal(immediate[0].findIndex(sample => sample !== 0), 4801);
  assert.deepEqual(record(1000, true), immediate);
  assert.deepEqual(record(0, false), []);
});

function installDraftDom(t) {
  const dom = new JSDOM("", { url: "http://localhost/" });
  for (const key of ["window", "document", "localStorage"]) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  t.after(() => dom.window.close());
}

test("Fast-Forward only writes into an empty composer or edits the proposal it placed there", async t => {
  installDraftDom(t);
  const { useApp } = await import("../src/lib/store.ts");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  const state = useApp.getState();
  const ff = useFastForward.getState();
  ff.setActiveDraftKey("new");
  const proposal = { id: "fixture", prompt: "Generated draft", title: "Title", task: "Generated draft",
    alternative: "Alternative", data: [{ name: "where", value: "Somewhere" }], createdAt: Date.now() };
  for (const original of ["My edits", "   ", proposal.prompt]) {
    state.setDraft("new", original);
    ff.setProposal(proposal, "new");
    ff.toggleAlternative("new");
    ff.toggleField("where", "new");
    assert.equal(useApp.getState().drafts.new, original);
  }
  state.setDraft("new", "");
  ff.setProposal(proposal, "new");
  assert.equal(useApp.getState().drafts.new, proposal.prompt);
  state.setDraft("new", "My new edit");
  ff.toggleAlternative("new");
  ff.toggleField("where", "new");
  assert.equal(useApp.getState().drafts.new, "My new edit");
});

test("a delayed screen proposal stays in its original conversation and out of shared browser storage", async t => {
  installDraftDom(t);
  const { useApp } = await import("../src/lib/store.ts");
  const { readDrafts } = await import("../src/lib/storage.ts");
  const { mountReviewReceiver, useFastForward } = await import("../plugins/fastforward/client-state.tsx");
  const { dispatchPluginEvent } = await import("../src/lib/pluginEvents.ts");
  const card = { type: "approval", id: "pending", status: "pending", fields: [], reason: "desktop-inference",
    app: "desktop", kind: "send", details: '{"prompt":"Visible"}', verifyDisplayedRequest: true };
  let finish, received;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const args = JSON.parse(options.body);
    if (String(url).endsWith("/review")) return Response.json({ card: args.draftKey === "original" ? card : null });
    assert.ok(String(url).endsWith("/decision"));
    received = args;
    return new Promise(resolve => { finish = resolve; });
  });
  useApp.getState().set({ drafts: {}, status: "ready" });
  const closeText = mountReviewReceiver("original");
  dispatchPluginEvent("fastforward", "review", {});
  await delay(10);
  const decision = useApp.getState().featureReview.decide("approve");
  for (let i = 0; i < 50 && !finish; ++i) await delay(2);
  assert.equal(received.draftKey, "original");
  const closeVoice = mountReviewReceiver("another-chat");
  useApp.getState().setDraft("another-chat", "My own words");
  finish(Response.json({ proposal: { id: "prepared", prompt: "Screen-derived draft" } }));
  assert.equal(await decision, undefined);
  assert.equal(useFastForward.getState().proposal, null);
  assert.deepEqual(useApp.getState().drafts, { original: "Screen-derived draft", "another-chat": "My own words" });
  useApp.getState().setDraft("original", "Edited screen-derived draft");
  assert.deepEqual(readDrafts(), { "another-chat": "My own words" });
  const restore = useApp.getState().takeDraft("original");
  restore();
  assert.equal(useApp.getState().drafts.original, "Edited screen-derived draft");
  assert.equal(readDrafts().original, undefined);
  closeVoice();
  assert.equal(useFastForward.getState().activeDraftKey, "original");
  useApp.getState().setDraft("original", "");
  useApp.getState().setDraft("original", "A new typed message");
  assert.equal(readDrafts().original, "A new typed message");
  closeText();
});

test("F329: voice mode renders VoiceConnectCard, announces connect once, resumes spoken reply in same chat after connecting, and renders VoiceLinkCard", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const f329Keys = ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"];
  const savedF329Descriptors = f329Keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const key of f329Keys) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { useApp } = await import("../src/lib/store.ts");

  t.mock.method(MicCapture.prototype, "start", async () => {});
  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16000;
    currentTime = 0;
    async resume() {}
    async close() {}
    async decodeAudioData(data) { return { duration: 0.02, text: new TextDecoder().decode(data) }; }
    createBufferSource() {
      return { connect() {}, stop() {}, start() { setTimeout(() => this.onended?.(), 15); } };
    }
  };
  globalThis.AudioContext = window.AudioContext;

  const spoken = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith("/api/voice/status")) {
      return Response.json({
        ready: true,
        stage: "ready",
        provider: "kokoro",
        voice: "af_heart",
        voices: [{ id: "af_heart", name: "Heart", locale: "en" }],
      });
    }
    if (String(url) === "/api/voice/speak") {
      const body = JSON.parse(options.body);
      spoken.push(body.text);
      return new Response(new TextEncoder().encode(body.text));
    }
    throw Error("Unexpected fetch: " + url);
  });

  const chatId = "connect-voice-chat";
  const connectPart = {
    type: "connect",
    id: "conn-1",
    app: "gmail",
    reason: "Connect Gmail so I can check your inbox.",
    status: "pending",
  };
  const state = useApp.getState();
  state.set({
    voiceFor: chatId,
    settings: { ...useApp.getState().settings, locale: "en" },
    connections: [{ app: "gmail", name: "Gmail", state: "needs-setup", connector: "composio", description: "Email", access: "ask", readPolicy: "allow", standing: [] }],
    chats: [{ id: chatId, title: "Connect test", running: true, waiting: "connection" }],
    messages: {
      [chatId]: [
        { id: "msg-connect", chatId, role: "assistant", status: "streaming", parts: [connectPart] },
      ],
    },
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await act(async () => delay(25));
    state.set({ settings: { ...useApp.getState().settings, locale: "en" }, featureReview: undefined, voiceFor: null });
    window.close();
    delete globalThis.AudioContext;
    for (const [key, desc] of savedF329Descriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  await act(async () => root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode)))));

  const waitFor = async (check) => {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await act(async () => delay(15));
    }
    assert.fail("Timed out waiting for " + check + " — spoken=" + JSON.stringify(spoken) + " text=" + document.body.textContent.slice(-300));
  };

  // 1. VoiceConnectCard renders and voice.spoken.connect is enqueued exactly once.
  await waitFor(() => document.body.textContent.includes("Connect Gmail so I can check your inbox."));
  await waitFor(() => spoken.some((s) => s.includes("Connect Gmail so I can check your inbox.")));
  const connectAnnounceCount = spoken.filter((s) => s.includes("Connect Gmail so I can check your inbox.")).length;
  assert.equal(connectAnnounceCount, 1, "voice.spoken.connect must be enqueued once");

  // 2. Flip connect part to connected and stream continuation text -> spoken in the same voiceFor chat!
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Connect test", running: false, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-connect",
            chatId,
            role: "assistant",
            status: "done",
            parts: [
              { ...connectPart, status: "connected" },
              { type: "text", id: "txt-after", text: "You have two unread messages from Alice." },
            ],
          },
        ],
      },
    });
  });
  await waitFor(() => spoken.some((s) => s.includes("You have two unread messages from Alice.")));
  assert.equal(useApp.getState().voiceFor, chatId, "voice session must stay attached to the same chat after connecting");

  // 3. Link part renders VoiceLinkCard and speaks voice.spoken.link once.
  const linkPart = {
    type: "link",
    id: "link-1",
    title: "Project Launch Checklist",
    url: "https://example.com/checklist",
  };
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Connect test", running: true, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-connect",
            chatId,
            role: "assistant",
            status: "streaming",
            parts: [
              { ...connectPart, status: "connected" },
              { type: "text", id: "txt-after", text: "You have two unread messages from Alice." },
              linkPart,
            ],
          },
        ],
      },
    });
  });
  await waitFor(() => document.body.textContent.includes("Project Launch Checklist"));
  await waitFor(() => spoken.some((s) => s.includes("Project Launch Checklist")));
});

test("Fast-Forward changes the model only for an accepted proposal in its intended chat and preserves local and manual selections", async (t) => {
  const { useApp } = await import("../src/lib/store.ts");
  const { useFastForward } = await import("../plugins/fastforward/client-state.tsx");

  const dom = new JSDOM("", { url: "http://localhost/" });
  const domKeys = ["window", "document", "localStorage"];
  const savedDescriptors = domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  }
  t.after(() => {
    useFastForward.getState().dismissProposal();
    useFastForward.getState().setActiveDraftKey("");
    for (const [key, desc] of savedDescriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
    dom.window.close();
  });

  const patchCalls = [];
  const sends = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const u = String(url);
    if (u === "/api/chats" && options?.method === "POST") return Response.json({ id: "chat-new" });
    if (u.endsWith("/messages") && options?.method === "POST") { sends.push(u); return Response.json({ ok: true }); }
    if (options?.method === "PATCH" && u.includes("/api/chats/")) {
      const body = JSON.parse(options.body);
      const chatId = u.split("/api/chats/")[1];
      patchCalls.push({ chatId, body });
      const existing = useApp.getState().chats.find((c) => c.id === chatId);
      return Response.json({ ...existing, ...body });
    }
    throw new Error("Unexpected fetch: " + u);
  });

  const providers = [
    {
      id: "google",
      name: "Google Gemini",
      product: "Gemini",
      tagline: "",
      routes: [],
      status: "ready",
      models: [
        { provider: "google", id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevels: ["low", "medium", "high"] },
        { provider: "google", id: "gemini-helium", name: "Gemini Helium", thinkingLevels: ["low", "medium", "high"] },
      ],
    },
  ];

  // Use the real send path after earlier voice fixtures replaced it.
  const previousSend = useApp.getState().send;
  t.after(() => useApp.setState({ send: previousSend }));
  useApp.getState().set({
    send: useApp.getInitialState().send,
    status: "ready",
    settings: {
      ...useApp.getState().settings,
      defaultModel: { provider: "google", id: "gemini-4-neon" },
      defaultThinkingEffort: "medium",
    },
    providers,
    chats: [
      { id: "chat-idle", title: "Existing chat", running: false, model: null, thinkingEffort: null },
      { id: "chat-busy", title: "Busy chat", running: true, model: null, thinkingEffort: null },
    ],
    drafts: {},
    pendingModels: {},
    pendingEfforts: {},
    voiceFor: "new",
    voiceNewChatOptions: { model: null, thinkingEffort: null },
  });

  const ff = useFastForward.getState();
  ff.applySettings({ computerUseEnabled: true, computerUseModel: null, computerUseThinkingEffort: "low", paused: false });
  ff.setActiveDraftKey("new");

  const proposal = {
    id: "cu-sel-1",
    prompt: "Complete contact in Chrome",
    title: "Complete contact",
    task: "Complete contact in Chrome",
    data: [],
    createdAt: Date.now(),
  };
  ff.setProposal(proposal, "new");
  assert.equal(useApp.getState().pendingModels.new, undefined);
  assert.equal(useApp.getState().voiceNewChatOptions.model, null);
  assert.equal(patchCalls.length, 0);
  ff.dismissProposal();
  assert.equal(patchCalls.length, 0);

  const local = { provider: "local", id: "offline" };
  useApp.getState().set({
    providers: [...providers, { id: "local", status: "ready", models: [{ ...local, name: "Offline" }] }],
    chats: [...useApp.getState().chats, { id: "local-chat", running: false, model: local }],
  });
  ff.setProposal({ ...proposal, id: "inactive", computerUseSelection: { model: providers[0].models[1] } }, "local-chat");
  assert.equal(patchCalls.length, 0);
  ff.setActiveDraftKey("local-chat");
  assert.deepEqual(useFastForward.getState().suggestedModel.model, local);
  assert.equal(await useApp.getState().send("local-chat", proposal.prompt, { viaVoice: true }), "local-chat");
  assert.deepEqual(useApp.getState().chats.find(chat => chat.id === "local-chat").model, local);

  ff.setActiveDraftKey("chat-idle");
  ff.setProposal({ ...proposal, id: "dismiss" }, "chat-idle");
  ff.dismissProposal();
  const before = patchCalls.length;
  assert.equal(await useApp.getState().send("chat-idle", proposal.prompt), "chat-idle");
  assert.equal(patchCalls.length, before);

  useApp.getState().setDraft("chat-idle", "");
  ff.setProposal({ ...proposal, id: "accepted" }, "chat-idle");
  assert.equal(patchCalls.length, before);
  assert.equal(await useApp.getState().send("chat-idle", proposal.prompt), "chat-idle");
  assert.deepEqual(patchCalls.at(-1), { chatId: "chat-idle", body: { model: { provider: "google", id: "gemini-helium" }, thinkingEffort: "low" } });

  ff.setActiveDraftKey("new");
  useApp.getState().setDraft("new", "");
  ff.setProposal({ ...proposal, id: "new-voice" }, "new");
  assert.equal(await useApp.getState().send(null, proposal.prompt, { viaVoice: true }), "chat-new");
  assert.deepEqual(patchCalls.at(-1), { chatId: "chat-new", body: { model: { provider: "google", id: "gemini-helium" }, thinkingEffort: "low" } });

  const after = patchCalls.length;
  useApp.getState().setDraft("new", "");
  ff.setProposal({ ...proposal, id: "manual" }, "new");
  useApp.getState().setPendingModel("new", local);
  assert.equal(await useApp.getState().send(null, proposal.prompt, { model: local }), "chat-new");
  assert.equal(patchCalls.length, after + 1);
  assert.deepEqual(patchCalls.at(-1).body, { model: local });
  assert.equal(sends.length, 5);

});

test("VoiceMode hides duplicated Full reply on short spoken answers and keeps it for tables, long replies, artifacts, and errors", async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  const domKeys = ["window", "document", "EventTarget", "Element", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
    "CustomEvent", "Event", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"];
  const saved = domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { useApp } = await import("../src/lib/store.ts");

  t.mock.method(MicCapture.prototype, "start", async () => {});
  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16000;
    currentTime = 0;
    async resume() {}
    async close() {}
    async decodeAudioData(data) { return { duration: 0.02, text: new TextDecoder().decode(data) }; }
    createBufferSource() {
      return { connect() {}, stop() {}, start() { setTimeout(() => this.onended?.(), 10); } };
    }
  };
  globalThis.AudioContext = window.AudioContext;

  const prevSend = useApp.getState().send;
  const chatId = "voice-full-reply-test";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith("/api/voice/status")) {
      return Response.json({
        ready: true,
        stage: "ready",
        provider: "kokoro",
        voice: "af_heart",
        voices: [{ id: "af_heart", name: "Heart", locale: "en" }],
      });
    }
    if (String(url) === "/api/voice/speak") {
      const body = JSON.parse(options.body);
      return new Response(new TextEncoder().encode(body.text));
    }
    throw Error("Unexpected fetch: " + url);
  });

  const state = useApp.getState();
  state.set({
    send: prevSend,
    voiceFor: chatId,
    settings: { ...useApp.getState().settings, locale: "en" },
    chats: [{ id: chatId, title: "Voice test", running: true, waiting: null }],
    artifacts: [{ id: "doc-art", kind: "file", title: "Budget.pdf", chatId, createdAt: 1 }],
    messages: {
      [chatId]: [{ id: "msg-short", chatId, role: "assistant", status: "streaming", parts: [] }],
    },
  });

  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await act(async () => delay(25));
    state.set({ voiceFor: null, chats: [], messages: {}, artifacts: [] });
    window.close();
    delete globalThis.AudioContext;
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });

  await act(async () => root.render(createElement(Tooltip.Provider, {}, createElement(MemoryRouter, {}, createElement(VoiceMode)))));

  const waitFor = async (check) => {
    for (let i = 0; i < 120; i++) {
      if (check()) return;
      await act(async () => delay(20));
    }
    assert.fail("Timed out waiting for condition — text=" + document.body.textContent.slice(-400));
  };

  const dialog = () => document.querySelector('[role="dialog"]');
  const statusText = () => dialog()?.querySelector('[role="status"]')?.textContent ?? "";
  await waitFor(() => dialog() && dialog().textContent.includes("Microphone off") === false);

  // Case 1: Short ordinary spoken reply shows caption without a duplicated Full reply <details>.
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Voice test", running: false, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-short",
            chatId,
            role: "assistant",
            status: "done",
            parts: [{ type: "text", id: "p1", text: "Yes, I can hear you loud and clear, Mat. What can I help you with today?" }],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().textContent.includes("What can I help you with today?"));
  await waitFor(() => statusText() === "Ready when you are");
  assert.equal(dialog().querySelector("details"), null, "short ordinary reply must not show Full reply <details>");

  // Case 2: Markdown table triggers auto-open Full reply and hides duplicate caption once speaking finishes.
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Voice test", running: true, waiting: null }],
      messages: {
        [chatId]: [{ id: "msg-table", chatId, role: "assistant", status: "streaming", parts: [] }],
      },
    });
  });
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Voice test", running: false, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-table",
            chatId,
            role: "assistant",
            status: "done",
            parts: [{ type: "text", id: "pt", text: "Here are the numbers.\n\n| Item | Count |\n| --- | --- |\n| Apples | 4 |" }],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().querySelector("details")?.open === true);
  assert.ok(dialog().querySelector("details").textContent.includes("Apples"));
  await waitFor(() => statusText() === "Ready when you are");
  assert.equal(
    [...dialog().querySelectorAll("p")].some((p) => !p.closest("details") && p.textContent.includes("details on screen")),
    false,
    "expanded Full reply must hide static caption when idle",
  );

  // Case 3: Long multi-paragraph reply starts collapsed, shows Full reply toggle, and expanding hides the static caption.
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Voice test", running: true, waiting: null }],
      messages: {
        [chatId]: [{ id: "msg-long", chatId, role: "assistant", status: "streaming", parts: [] }],
      },
    });
  });
  await act(async () => {
    state.set({
      chats: [{ id: chatId, title: "Voice test", running: false, waiting: null }],
      messages: {
        [chatId]: [
          {
            id: "msg-long",
            chatId,
            role: "assistant",
            status: "done",
            parts: [
              {
                type: "text",
                id: "pl",
                text: "First paragraph opens the discussion.\n\nSecond paragraph develops the details.\n\nThird paragraph closes cleanly.",
              },
            ],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().querySelector("details"));
  assert.equal(dialog().querySelector("details").open, false, "long reply starts collapsed");
  await waitFor(() =>
    statusText() === "Ready when you are" &&
    [...dialog().querySelectorAll("p")].some((p) => !p.closest("details") && p.textContent.includes("Third paragraph closes cleanly.")),
  );
  await act(async () => {
    const detailsEl = dialog().querySelector("details");
    detailsEl.querySelector("summary").click();
    // JSDOM toggles `details.open` on <summary> click without dispatching the browser's `toggle` event.
    detailsEl.dispatchEvent(new window.Event("toggle"));
  });
  await waitFor(() => dialog().querySelector("details")?.open === true);
  assert.equal(
    [...dialog().querySelectorAll("p")].some((p) => !p.closest("details") && p.textContent.includes("Third paragraph closes cleanly.")),
    false,
    "expanding Full reply hides the redundant static caption",
  );
  assert.equal(dialog().textContent.includes("Start speaking. Your message is sent when you pause."), false, "hiding caption keeps startTalkingHint hidden");

  // Case 4a: Downloadable file artifact has a Voice stage renderer, so no duplicate Full reply box is added.
  await act(async () => {
    state.set({
      messages: {
        [chatId]: [
          {
            id: "msg-file-stage",
            chatId,
            role: "assistant",
            status: "done",
            parts: [
              { type: "artifact", id: "pf", artifactId: "doc-art", kind: "file", title: "Budget.pdf", subtitle: "PDF document" },
              { type: "text", id: "pf-txt", text: "Your PDF is ready." },
            ],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().textContent.includes("Budget.pdf"));
  assert.equal(dialog().querySelector("details"), null, "stage-rendered file artifact must not duplicate Full reply");

  // Case 4b: Non-visual audio artifact and error message both auto-open Full reply with actionable UI.
  await act(async () => {
    state.set({
      messages: {
        [chatId]: [
          {
            id: "msg-artifact",
            chatId,
            role: "assistant",
            status: "done",
            parts: [
              { type: "artifact", id: "pa", artifactId: "pod-art", kind: "audio", title: "Morning Brief", subtitle: "2m 10s" },
              { type: "text", id: "pa-txt", text: "Your podcast is ready." },
            ],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().querySelector("details")?.open === true && dialog().querySelector("details").textContent.includes("Morning Brief"));

  await act(async () => {
    state.set({
      messages: {
        [chatId]: [
          {
            id: "msg-error",
            chatId,
            role: "assistant",
            status: "error",
            error: { title: "Model request failed", detail: "Connection timed out.", action: "retry" },
            parts: [],
          },
        ],
      },
    });
  });
  await waitFor(() => dialog().querySelector("details")?.open === true && dialog().querySelector("details").textContent.includes("Model request failed"));
});
