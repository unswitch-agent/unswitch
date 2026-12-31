// Talking while the assistant talks: telling a person from the loudspeaker, what counts as an interruption, when the
// microphone is open, and which model voice suggests. The whole of it in the app is in voice-screen-ui.test.mjs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelRef, ProviderInfo } from "../shared/types.ts";
import { listenModeFor, type Moment } from "../src/features/voice/listening.ts";
import { saysNothing, soundsPlayed, TalkOver } from "../src/features/voice/talkOver.ts";
import { suggestForVoice } from "../src/features/voice/voiceModel.ts";

const RATE = 16_000;
/** Something like a voice: a gliding pitch with overtones, in syllables. */
function voice(seconds: number, pitch: number, seed: number, loud = 0.2): Float32Array {
  const out = new Float32Array(seconds * RATE);
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const at = i / RATE, syllable = 0.6 + 0.4 * Math.sin(2 * Math.PI * (3.3 + seed / 10) * at + seed);
    phase += 2 * Math.PI * pitch * (1 + 0.25 * Math.sin(2 * Math.PI * (0.7 + seed / 7) * at + seed)) / RATE;
    let sum = 0;
    for (let tone = 1; tone <= 8; tone++) sum += Math.sin(tone * phase + seed * tone * tone) * Math.exp(-(((tone * pitch - 500 - 300 * Math.sin(at * (4 + seed))) / 500) ** 2));
    out[i] = loud * syllable * sum / 2;
  }
  return out;
}
const later = (sound: Float32Array, ms: number, loud: number) => { const out = new Float32Array(sound.length), by = ms * 16; for (let i = by; i < out.length; i++) out[i] = (sound[i - by]! + 0.3 * (sound[i - by - 200] ?? 0)) * loud; return out; };
const mix = (a: Float32Array, b: Float32Array, from: number) => { const out = a.slice(); for (let i = 0; i < b.length && from + i < out.length; i++) out[from + i]! += b[i]!; return out; };
/** When it hears someone, in ms, in pieces the size a browser sends. */
function heard(mic: Float32Array, speaker?: Float32Array, size = 683) {
  const ear = new TalkOver(), events: { type: string; at: number }[] = [];
  for (let i = 0; i < mic.length; i += size) for (const { type } of ear.push(mic.subarray(i, i + size), speaker?.subarray(i, i + size))) events.push({ type, at: Math.round(i / 16) });
  return events;
}

describe("telling a person from the assistant's voice", () => {
  const speaker = voice(6, 210, 1), quiet = (seconds: number) => new Float32Array(seconds * RATE);

  it("doesn't hear the loudspeaker, however loud its echo is and whenever it comes", () => {
    for (const ms of [20, 90, 180, 320]) for (const loud of [0.02, 0.3, 1]) assert.deepEqual(heard(later(speaker, ms, loud), speaker), [], `${ms} ms, ${loud}`);
  });

  it("hears a person over it within half a second, and hands on the whole sentence", () => {
    for (const pitch of [110, 190, 230]) {
      const person = mix(quiet(6), voice(2, pitch, 3, 0.35), 2 * RATE), events = heard(mix(person, later(speaker, 90, 0.05), 0), speaker);
      assert.equal(events[0]?.type, "start", `${pitch} Hz`);
      assert.ok(events[0].at >= 2_000 && events[0].at < 2_600, `${pitch} Hz after ${events[0].at - 2_000} ms`);
      assert.ok(events.some(({ type }) => type === "end"));
    }
  });

  it("hears a person while nothing is played", () => {
    assert.deepEqual(heard(mix(quiet(4), voice(1.5, 150, 2, 0.3), RATE)).map(({ type }) => type), ["start", "end"]);
    assert.equal(soundsPlayed(new Float32Array(2_560), speaker.subarray(0, 8_960)), false, "silence is nobody");
  });
});

it("goes on after noises, nods and its own words, and not after an answer", () => {
  const saying = "Ana wrote about the garden room for Friday.";
  for (const text of ["", "  ", "[music]", "Okay.", "Uh-huh", "Mm-hmm.", "Certo.", "Да.", "the garden room for Friday"]) assert.equal(saysNothing(text, saying), true, text);
  for (const text of ["Stop", "Wait", "No", "Yes", "Show only unread", "The garden room is too small", "Garden room", "Okay, what about May?"]) assert.equal(saysNothing(text, saying), false, text);
  assert.equal(saysNothing("Okay.", "Shall I hold it for you?"), false, "a question is answered");
});

it("opens the microphone over the voice only where the two can be told apart, and never for an approval", () => {
  const calm: Moment = { open: true, busy: false, card: false, decisionBusy: false, connect: false, speaking: false, overVoice: true, over: false, running: false, awaitingReply: false, desktopRunning: false, bargeInMuted: false };
  const mode = (more: Partial<Moment>) => listenModeFor({ ...calm, ...more });
  assert.equal(mode({}), "conversation");
  // What someone says after a short pause belongs to what they said before it.
  for (const more of [{ busy: true }, { awaitingReply: true }]) assert.equal(mode(more), "over", "nothing that is said is lost");
  assert.equal(mode({ busy: true, speaking: true, overVoice: false }), null);
  assert.equal(mode({ card: true, busy: true }), null, "an approval is answered once");
  assert.equal(mode({ running: true }), "over");
  assert.equal(mode({ running: true, speaking: true }), "over");
  assert.equal(mode({ speaking: true, overVoice: false }), null, "as before, where the browser can't tell");
  assert.equal(mode({ over: true, speaking: true, overVoice: false }), "over", "someone who has begun is heard out");
  assert.equal(mode({ card: true }), "decision");
  for (const more of [{ speaking: true }, { decisionBusy: true }]) assert.equal(mode({ card: true, over: true, ...more }), null);
  for (const more of [{ open: false }, { connect: true }, { desktopRunning: true, bargeInMuted: true }]) assert.equal(mode({ running: true, over: true, ...more }), null, JSON.stringify(more));
  assert.equal(mode({ running: true, desktopRunning: true }), "barge-in");
  for (const more of [{ busy: true }, { awaitingReply: true }]) assert.equal(mode({ running: true, desktopRunning: true, ...more }), null);
  assert.equal(mode({ running: true, desktopRunning: true, speaking: true }), "over");
});

describe("the model voice suggests", () => {
  const helium = { id: "gemini-helium", name: "Gemini Helium", thinkingLevels: ["low", "medium", "high"] };
  const provider = (id: string, models: object[], more: object = {}) => ({ id, name: id, product: id, tagline: "", routes: [], status: "ready", models: models.map(model => ({ provider: id, ...model })), ...more }) as unknown as ProviderInfo;
  const google = provider("google", [helium]), claude = provider("anthropic", [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }]);
  const openrouter = provider("openrouter", [{ ...helium, id: "google/gemini-helium" }]), local = provider("local", [{ id: "small", name: "Small" }], { localOnly: true });
  const model = (from: string, id: string): ModelRef => ({ provider: from, id });

  it("is Gemini Helium at low effort", () => {
    assert.deepEqual(suggestForVoice(model("anthropic", "claude-sonnet-5-5"), "high", [claude, google]), { kind: "switch", model: model("google", "gemini-helium"), effort: "low", name: "Gemini Helium", newcomer: "google" });
    assert.deepEqual(suggestForVoice(model("google", "gemini-helium"), "high", [google]), { kind: "effort", model: model("google", "gemini-helium"), effort: "low", name: "Gemini Helium" });
    assert.equal(suggestForVoice(model("google", "gemini-helium"), "low", [google]), undefined, "there is nothing left to suggest");
  });

  it("stays with OpenRouter for those who use it, and asks for a connection where there is none", () => {
    assert.deepEqual(suggestForVoice(model("openrouter", "meta/llama"), "medium", [google, openrouter]), { kind: "switch", model: model("openrouter", "google/gemini-helium"), effort: "low", name: "Gemini Helium", newcomer: "openrouter" });
    assert.deepEqual(suggestForVoice(model("anthropic", "claude-sonnet-5-5"), "high", [claude, { ...google, status: "needs-setup" }]), { kind: "connect" });
  });

  it("is the quick one from the same maker for GPT and Claude, so nobody new gets the conversation", () => {
    const quick = (id: string, name: string) => ({ id, name, thinkingLevels: ["low", "medium", "high"] });
    const terra = quick("gpt-6.1-terra", "GPT-6.1 Terra"), haiku = quick("claude-haiku-5-5", "Claude Haiku 5.5");
    const gpt = provider("openai", [quick("gpt-6.1-sol", "GPT-6.1 Sol"), terra, quick("gpt-6-luna", "GPT-6 Luna")]), anthropic = provider("anthropic", [haiku]);
    const code = provider("claude-code", [quick("haiku", "Claude Haiku")]);
    const router = provider("openrouter", [{ ...helium, id: "google/gemini-helium", name: "Google: Gemini Helium" }, { ...terra, id: "openai/gpt-6.1-terra", name: "OpenAI: GPT-6.1 Terra", noRetention: true }, { ...haiku, id: "anthropic/claude-haiku-5.5", name: "Anthropic: Claude Haiku 5.5", noRetention: true }]);
    const all = [google, gpt, anthropic, code, router];
    for (const [from, id, to, name] of [
      ["openai", "gpt-6.1-sol", "gpt-6.1-terra", "GPT-6.1 Terra"],
      ["anthropic", "claude-opus-5-5", "claude-haiku-5-5", "Claude Haiku 5.5"],
      ["claude-code", "opus", "haiku", "Claude Haiku"],
      ["openrouter", "~openai/gpt-sol-latest", "openai/gpt-6.1-terra", "GPT-6.1 Terra"],
      ["openrouter", "~anthropic/claude-sonnet-latest", "anthropic/claude-haiku-5.5", "Claude Haiku 5.5"],
      ["openrouter", "google/gemini-4-neon", "google/gemini-helium", "Gemini Helium"],
    ] as const) assert.deepEqual(suggestForVoice(model(from, id), "medium", all), { kind: "switch", model: model(from, to), effort: "low", name });
    // A quick one the person picked themselves stays, and only thinks for less long.
    assert.deepEqual(suggestForVoice(model("openai", "gpt-6-luna"), "medium", all), { kind: "effort", model: model("openai", "gpt-6-luna"), effort: "low", name: "GPT-6 Luna" });
    assert.equal(suggestForVoice(model("openrouter", "anthropic/claude-haiku-5.5"), "low", all), undefined);
  });

  it("names models the app really offers", async () => {
    const { models } = await import("../server/engine/models.ts");
    const { suggestions } = await import("../src/features/voice/voiceModel.ts");
    for (const { provider, id } of suggestions) if (provider !== "claude-code") assert.ok(models.getModel(provider, id), `${provider} has ${id}`);
  });

  it("is nothing for a chat that stays on this computer", () => {
    assert.equal(suggestForVoice(model("local", "small"), "high", [local, google]), undefined);
  });
});
