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
