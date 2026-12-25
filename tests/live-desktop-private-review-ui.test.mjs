import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

const chatId = "chat_private_fixture";
const sessionId = "glive_private_fixture";
const messageId = "msg_private_fixture";
const owner = "owner_fixture";
const placeholder = "A review is waiting in the tab that started Live Desktop.";
const details = JSON.stringify({ image: "fixture-picture-" + "a".repeat(4_000), text: "fixture-last-line" });

async function setup(t, { voice = false, width = 1440, height = 900 } = {}) {
  const { window } = new JSDOM('<main id="root"></main>', { url: "http://localhost/", pretendToBeVisual: true });
  window.innerWidth = width;
  window.innerHeight = height;
  const restore = [];
  function replace(key, value) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  for (const key of ["window", "document", "EventTarget", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "HTMLMediaElement",
    "Event", "CustomEvent", "Element", "KeyboardEvent", "Node", "NodeFilter", "MutationObserver", "getComputedStyle",
    "localStorage", "sessionStorage", "requestAnimationFrame", "cancelAnimationFrame"]) replace(key, window[key]);
  replace("IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { MemoryRouter } = await import("react-router");
  const { AssistantMessage } = await import("../src/features/chat/MessageView.tsx");
  const { VoiceMode } = await import("../src/features/voice/VoiceMode.tsx");
  const { MicCapture } = await import("../src/features/voice/capture.ts");
  const { applyServerEvent, subscribeLiveDesktopEvent } = await import("../src/lib/events.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const root = createRoot(document.getElementById("root"));
  const requests = [], speech = [], unexpected = [], forwarded = [];
  const answer = Promise.withResolvers();
  const unsubscribe = subscribeLiveDesktopEvent(event => forwarded.push(event));
  const deliver = event => applyServerEvent(event, useApp.setState, useApp.getState);
  const hello = liveOwner => deliver({ type: "hello", liveOwner });
  const live = event => deliver({ type: "live.desktop", event: { chatId, sessionId, ...event } });
  const hold = (extra = {}) => live({ kind: "state", state: {
    chatId, sessionId, phase: "paused", mediaGeneration: 2, approvalPaused: true, paused: false,
    selectedApps: ["Notes"], thinkingLevel: "low", ...extra,
  } });
  const partId = "part_review_" + (voice ? "voice" : "chat");
  const receipt = { id: partId, type: "live-review", status: "pending" };
  const message = { id: messageId, chatId, createdAt: 1, role: "assistant", status: "streaming",
    model: { provider: "google", id: "gemini-helium", name: "Gemini Helium" },
    liveDelegation: { task: "Summarize the sample results" }, parts: [receipt] };
  const card = { id: partId, type: "approval", status: "pending", app: "model-provider", kind: "send",
    title: "Review fixture transfer", fields: [{ label: "Destination", value: "fixture-destination" }],
    details, canAlways: false, partial: true };
  const review = (extra = {}) => live({ kind: "review", messageId, card, ...extra });
  const update = status => deliver({ type: "part.upsert", chatId, messageId, part: { ...receipt, status } });
  const chat = { id: chatId, running: true, waiting: "approval" };
  const state = useApp.getState();
  state.set({ status: "ready", voiceFor: voice ? chatId : null, chats: [chat], messages: { [chatId]: [message] } });
  const deliveries = () => useApp.getState().messages[chatId]?.[0];
  const refresh = async () => {
    const previous = deliveries();
    await act(async () => assert.ok(await state.loadChat(chatId, new AbortController().signal)));
    assert.notEqual(deliveries(), previous, "the chat snapshot was replaced");
    assert.deepEqual(deliveries().parts, [receipt], "shared state retains only the receipt");
  };
  const checkPrivate = () => {
    assert.doesNotMatch(JSON.stringify([useApp.getState(), localStorage, sessionStorage, forwarded]),
      /fixture-destination|fixture-picture-|fixture-last-line|Review fixture transfer|fixture-sign-in/);
    assert.equal(forwarded.some(event => event.kind === "review"), false);
  };
  t.after(async () => {
    answer.resolve();
    await act(async () => root.unmount());
    unsubscribe();
    hello();
    state.set({ voiceFor: null });
    window.close();
    restore.reverse().forEach(fn => fn());
    assert.deepEqual(unexpected, []);
    assert.deepEqual(speech, [], "private reviews must not trigger transcription, TTS or device playback");
  });

  t.mock.method(MicCapture.prototype, "start", async () => {});
  window.AudioContext = class extends EventTarget {
    state = "running";
    sampleRate = 16_000;
    async resume() {}
    async close() { this.state = "closed"; }
    createBufferSource() { return { connect() {}, stop() {}, start() { speech.push("playback"); } }; }
  };
  replace("AudioContext", window.AudioContext);
  window.speechSynthesis = { getVoices: () => [], speak: value => speech.push(value.text), cancel() {} };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "/api/voice/status") return Response.json({ ready: true, stage: "ready", provider: "kokoro",
      voices: [{ id: "test", locale: "en" }] });
    if (url === "/api/voice/speak" || url.startsWith("/api/voice/transcribe")) {
      speech.push(url);
      return new Response(null, { status: 204 });
    }
    if (url === "/api/chats/" + chatId) return Response.json({ chat, messages: [message] });
    if (url === "/api/chats/" + chatId + "/decisions") {
      requests.push(JSON.parse(options.body));
      await answer.promise;
      return Response.json({ ok: true });
    }
    if (url.endsWith("/live-desktop/status")) return Response.json({ available: true });
    if (url.endsWith("/live-desktop/heartbeat") || url.endsWith("/live-desktop/stop")) return Response.json({ ok: true });
    unexpected.push(url);
    throw new Error("Unexpected request " + url);
  });
  function Chat() {
    const current = useApp(s => s.messages[chatId]?.[0]);
    return current ? el(AssistantMessage, { message: current }) : null;
  }
  await act(async () => root.render(el(Tooltip.Provider, {}, el(MemoryRouter, {}, el(voice ? VoiceMode : Chat)))));
  const section = () => document.querySelector('section[aria-label="Review fixture transfer"]');
  return { partId, card, hello, hold, review, update, refresh, checkPrivate, live, section, requests, answer, state };
}

test("other clients get a non-actionable receipt and only the matching paused owner can inspect a pending review", async t => {
  const { card, hello, hold, review, update, refresh, section, checkPrivate, requests } = await setup(t);
  function privateOnly() {
    assert.ok(document.body.textContent.includes(placeholder));
    assert.match(document.body.textContent, /Gemini Helium · Delegated by Gemini Live/);
    assert.doesNotMatch(document.body.textContent, /fixture-picture-|fixture-destination|fixture-last-line/);
    assert.equal(document.querySelector("section button"), null);
    assert.ok(!section(), "the private review must be absent");
  }
  privateOnly();
  await act(async () => { hold(); review(); });
  await refresh();
  privateOnly();
  await act(async () => {
    hello("tab_sibling");
    review();
    hello(owner);
    hold({ approvalPaused: false, phase: "live" });
    review();
    hold();
  });
  privateOnly();
  for (const extra of [{ chatId: "chat_other" }, { sessionId: "glive_old" }, { messageId: "message_other" },
    { card: { ...card, id: "part_other" } }, { card: { ...card, status: "approved" } }]) {
    await act(async () => review(extra));
    privateOnly();
  }
  await act(async () => review());
  assert.equal(section().querySelector("pre").textContent, details);
  assert.match(section().textContent, /fixture-destination/);
  await refresh();
  assert.equal(section().querySelector("pre").textContent, details);
  assert.equal(section().querySelectorAll("footer button:enabled").length, 2);
  checkPrivate();
  await act(async () => hold({ sessionId: "glive_next" }));
  privateOnly();
  await act(async () => review());
  privateOnly();
  await act(async () => { hold(); review(); });
  assert.ok(section());
  await act(async () => hello("next_owner"));
  privateOnly();
  await act(async () => { hold(); review(); });
  assert.ok(section());
  await act(async () => { hold({ phase: "live", approvalPaused: false }); review(); });
  privateOnly();
  await act(async () => { hold(); review(); update("denied"); });
  assert.match(document.body.textContent, /You declined this/);
  await refresh();
  privateOnly();
  assert.deepEqual(requests, []);
});

test("an unconfirmed Stop retires a private review even when delayed events arrive", async t => {
  const { hello, hold, review, section, requests } = await setup(t, { voice: true });
  await act(async () => { hello(owner); hold(); });
  await act(async () => review());
  assert.ok(section());
  const stop = [...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Stop");
  assert.ok(stop && !stop.disabled);
  // The fake stop endpoint returns no state, so the client cannot confirm termination.
  await act(async () => stop.click());
  assert.ok(!section(), "the private review must be absent");
  await act(async () => { hold(); review(); });
  assert.ok(!section(), "the private review must be absent");
  assert.doesNotMatch(document.body.textContent, /fixture-destination|fixture-picture-|fixture-last-line/);
  assert.deepEqual(requests, []);
});

test("a private sign-in arriving before its receipt is cleared on session end and lock", async t => {
  const { partId, hello, hold, review, refresh, checkPrivate, state, requests } = await setup(t, { width: 390, height: 844 });
  const connect = () => review({ card: { id: partId, type: "connect", app: "gmail", status: "pending", reason: "fixture-sign-in" } });
  const text = () => document.body.textContent;
  await act(async () => {
    state.set({ messages: { [chatId]: [] } });
    hello(owner);
    hold();
    connect();
  });
  assert.doesNotMatch(text(), /fixture-sign-in/);
  await refresh();
  assert.match(text(), /fixture-sign-in/);
  assert.equal(document.querySelectorAll("section button:enabled").length, 2);
  checkPrivate();
  await act(async () => {
    hold({ phase: "idle", sessionId: null, approvalPaused: false });
    connect();
  });
  assert.ok(text().includes(placeholder));
  assert.doesNotMatch(text(), /fixture-sign-in/);
  await act(async () => { hold(); connect(); });
  assert.match(text(), /fixture-sign-in/);
  await act(async () => state.clearSensitiveState());
  await act(async () => state.set({ status: "ready" }));
  await refresh();
  assert.ok(text().includes(placeholder));
  assert.doesNotMatch(text(), /fixture-sign-in/);
  assert.deepEqual(requests, []);
});

for (const [voice, width, height] of [[false, 1440, 900], [true, 320, 350]]) {
  test((voice ? "Voice" : "Chat") + " keeps the private card actionable after a shared reload and submits once with the owner token", async t => {
    const { partId, hello, hold, review, update, refresh, section, checkPrivate, live, requests, answer } = await setup(t, { voice, width, height });
    await act(async () => { hello(owner); hold(); });
    await act(async () => review());
    await refresh();
    assert.equal(section().querySelector("pre").textContent, details);
    if (voice) {
      assert.match(document.body.textContent, /Audio and video paused/);
      assert.ok(section().querySelector('[role="region"][tabindex="0"]').classList.contains("overflow-y-auto"));
      await act(async () => live({ kind: "transcript", role: "user", text: "Yes", finished: true }));
      assert.deepEqual(requests, [], "a model transcript cannot resolve a card");
    }
    checkPrivate();
    const buttons = () => [...section().querySelectorAll(voice ? "button" : "footer button")]
      .filter(button => !voice || ["Yes", "No"].includes(button.textContent.trim()));
    const send = buttons().find(button => button.textContent.trim() === (voice ? "Yes" : "Send"));
    assert.ok(send && !send.disabled, section().textContent.slice(-180));
    await act(async () => send.click());
    assert.deepEqual(requests, [{ decision: "approve", via: "click", partId, liveOwner: owner }]);
    await refresh();
    assert.ok(buttons().length >= 2 && buttons().every(button => button.disabled),
      JSON.stringify(buttons().map(button => [button.textContent, button.disabled])));
    await act(async () => buttons().forEach(button => button.click()));
    assert.equal(requests.length, 1);
    await act(async () => { answer.resolve(); update("approved"); });
    assert.ok(!section(), "the private review must be absent");
    assert.doesNotMatch(document.body.textContent, /fixture-destination|fixture-picture-|fixture-last-line/);
    checkPrivate();
  });
}
