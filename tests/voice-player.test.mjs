import assert from "node:assert/strict";
import { test } from "node:test";
import { SpeechPlayer } from "../src/features/voice/player.ts";

test("a reply whose audio breaks off is idle only after the part that arrived has been played", async (t) => {
  let breakOff;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(4_800));
      breakOff = () => controller.error(new Error("connection lost"));
    },
  }), { headers: { "Content-Type": "audio/pcm;rate=24000" } }));
  const sources = [], happened = [];
  const ctx = {
    currentTime: 0,
    createBuffer: (_channels, length, rate) => ({ duration: length / rate, getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const source = { connect() {}, start() {}, stop() { source.onended(); } };
      sources.push(source);
      return source;
    },
  };
  const events = { onIdle: () => happened.push("idle"), onSentence() {}, onProblem: () => happened.push("problem") };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const player = new SpeechPlayer(ctx, () => "voice_fixture", events, "elevenlabs");
  const source = { kind: "message", chatId: "chat_fixture", messageId: "msg_fixture" };
  player.enqueue("A long sentence.", undefined, source);
  await settle();
  assert.equal(sources.length, 1, "the first part is playing");
  breakOff();
  await settle();
  assert.deepEqual(happened, [], "nothing opens the microphone while it plays");
  assert.ok(player.active);
  sources[0].onended();
  await settle();
  assert.deepEqual(happened, ["problem", "idle"]);

  // Stopping it is not a problem to report.
  happened.length = 0;
  player.enqueue("Another sentence.", undefined, source);
  await settle();
  player.stop();
  breakOff();
  await settle();
  assert.deepEqual(happened, []);
});

test("with ElevenLabs, the app's own lines are its voice too, and Kokoro comes before the computer's own voice", async t => {
  const { SpeechPlayer } = await import("../src/features/voice/player.ts");
  const own = { lang: "en-US", localService: true }, before = ["window", "SpeechSynthesisUtterance"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => { for (const [key, value] of before) if (value) Object.defineProperty(globalThis, key, value); else delete globalThis[key]; });
  let said = [], answer;
  const define = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, value });
  define("window", { location: { origin: "http://localhost" }, speechSynthesis: { getVoices: () => [own], speak: line => { said.push(["computer", line.text]); line.onend(); }, cancel() {} } });
  define("SpeechSynthesisUtterance", class { constructor(text) { this.text = text; } });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { provider, text, ...from } = JSON.parse(init.body), response = answer(provider, text, from);
    if (response.ok && response.status === 200) said.push([provider, text]);
    return response;
  });
  const ctx = { currentTime: 0, decodeAudioData: async () => ({ duration: 1 }), createBufferSource: () => ({ connect() {}, start() { this.onended(); } }) };
  const reply = { chatId: "chat_fixture", messageId: "msg_fixture_0001" };
  const play = async (rule, ...lines) => {
    said = [];
    answer = rule;
    const reasons = [], problems = [], byDevice = [];
    await new Promise(resolve => {
      const player = new SpeechPlayer(ctx, () => "voice", { onSentence: (_text, device) => byDevice.push(device), onIdle: resolve, onProblem: words => problems.push(words), onLocalFallback: reason => reasons.push(reason) }, "elevenlabs", () => "en");
      for (const line of lines) player.enqueue(...line);
    });
    assert.deepEqual(problems, []);
    return { reasons, byDevice };
  };
  const audio = () => new Response(new Uint8Array(4)), here = reason => new Response(null, { status: 204, headers: { "X-Voice-Provider": "device", ...(reason ? { "X-Voice-Fallback-Reason": reason } : {}) } });
  const failed = () => Response.json({ error: "Not now." }, { status: 502 });
  const question = ["Send this message? Say Yes or No.", "en"], done = ["Event added."], first = ["One.", undefined, reply], second = ["Two.", undefined, reply];

  const known = await play((provider, _text, { ownPhrase, messageId }) => { assert.equal(provider, "elevenlabs"); assert.equal(ownPhrase, messageId ? undefined : true); return audio(); }, question, done, first);
  assert.deepEqual(said, [["elevenlabs", question[0]], ["elevenlabs", done[0]], ["elevenlabs", "One."]]);
  assert.deepEqual(known, { reasons: [null], byDevice: [false, false, false] });

  // A name is in it, or there is no connection. A question is heard either way.
  for (const refuse of [here, failed]) {
    const { reasons } = await play(provider => provider === "elevenlabs" ? refuse() : audio(), question, done);
    assert.deepEqual(said, [["kokoro", question[0]], ["kokoro", done[0]]]);
    assert.deepEqual(reasons, [], "nothing is wrong with a reply");
  }

  // A reply that stays here says why, and its phrases in between change nothing about that.
  const kept = await play((provider, text) => provider === "elevenlabs" && text === "One." ? here("privacy") : audio(), first, done, second);
  assert.deepEqual(said, [["kokoro", "One."], ["elevenlabs", done[0]], ["kokoro", "Two."]]);
  assert.deepEqual(kept.reasons, ["privacy", "privacy"]);

  // The computer's own voice is for when Kokoro can't speak: it isn't there, or it isn't ready.
  for (const none of [() => new Response(null, { status: 204 }), failed]) {
    const { byDevice } = await play(provider => provider === "elevenlabs" ? here("privacy") : none(), first);
    assert.deepEqual(said, [["computer", "One."]]);
    assert.deepEqual(byDevice, [true]);
  }
});

test("trusting ElevenLabs during a reply counts from the next sentence, also when that one was ready", async t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => { if (before) Object.defineProperty(globalThis, "window", before); else delete globalThis.window; });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "http://localhost" } } });
  const reply = { chatId: "chat_fixture", messageId: "msg_fixture_0001" };
  for (const ready of [true, false]) {
    let trusted = false, answerSecond;
    const asked = [], reasons = [], sources = [], problems = [];
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const { provider, text } = JSON.parse(init.body);
      asked.push([provider, text]);
      if (provider === "elevenlabs" && !trusted) return new Response(null, { status: 204, headers: { "X-Voice-Provider": "device", "X-Voice-Fallback-Reason": "privacy" } });
      // The second sentence is still being made on this computer when the person decides.
      if (!ready && provider === "kokoro" && text === "Two.") await new Promise(resolve => { answerSecond = resolve; });
      return new Response(new Uint8Array(4));
    });
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));
    const ctx = { currentTime: 0, decodeAudioData: async () => ({ duration: 1 }), createBufferSource: () => { const source = { connect() {}, start() {}, stop() {} }; sources.push(source); return source; } };
    let idle = false;
    const player = new SpeechPlayer(ctx, () => "voice", { onSentence() {}, onIdle: () => { idle = true; }, onProblem: words => problems.push(words), onLocalFallback: reason => reasons.push(reason) }, "elevenlabs", () => "en");
    for (const text of ["One.", "Two.", "Three."]) player.enqueue(text, undefined, reply);
    await settle();
    assert.deepEqual(asked, [["elevenlabs", "One."], ["kokoro", "One."], ["kokoro", "Two."]]);
    if (!ready) { sources[0].onended(); await settle(); }
    trusted = true;
    player.resetPrivacyFallback();
    answerSecond?.();
    if (ready) sources[0].onended();
    await settle();
    sources[1].onended();
    await settle();
    sources[2].onended();
    await settle();
    assert.deepEqual(asked.slice(3), [["elevenlabs", "Two."], ["elevenlabs", "Three."]]);
    assert.deepEqual(reasons, ["privacy", null, null], "the notice doesn't come back");
    assert.equal(sources.length, 3, "each sentence is heard once");
    assert.deepEqual([idle, problems], [true, []]);
  }
});
