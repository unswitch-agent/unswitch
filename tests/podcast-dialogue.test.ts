// Hyper-realistic podcasts: whole conversations go to ElevenLabs Text to Dialogue. Synthetic scripts and keys only.

import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { ELEVEN_VOICES, recordWithElevenLabs } from "../plugins/podcast/elevenlabs.ts";
import { podcastInstructions } from "../plugins/podcast/manifest.ts";
import { cleanPerformedText, cleanSpokenText, PODCAST_CUES } from "../plugins/podcast/sanitize.ts";
import { podcastPlugin } from "../plugins/podcast/server.ts";
import { podcastVoice } from "../plugins/podcast/settings.ts";
import type { Turn } from "../plugins/podcast/types.ts";
import { pluginContextFor } from "../server/core/plugins.ts";
import { RunSession } from "../server/engine/session.ts";
import { removeAudio } from "../server/store/audio.ts";
import { resolveEmailAttachments } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { clearElevenLabsCache } from "../server/voice/elevenlabs.ts";
import { WorkerHost } from "../server/workers/host.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";

interface DialogueRequest {
  path: string;
  body: { model_id: string; inputs: { text: string; voice_id: string }[] };
  signal?: AbortSignal | null;
}
type Answer = (request: DialogueRequest, index: number) => Response | Promise<Response>;

const spoken = (request: DialogueRequest) => request.body.inputs.map((input) => input.text);
const size = (request: DialogueRequest) => spoken(request).join("").length;
/** Stands in for the audio of a request, so that a test can see in which order the parts were joined. */
const audioOf = (request: DialogueRequest) => new Response(`<${spoken(request).join("|")}>`);

const recording = (id: string) => resolveEmailAttachments(LOCAL_USER, "episode", [id], "en")[0]!.readBytes().toString();

/** Alex and Sam in turn. Every text is different. */
const conversation = (turns: number, chars: number): Turn[] =>
  Array.from({ length: turns }, (_, i) => ({ speaker: i % 2 ? "Sam" : "Alex", text: `Turn ${i}: ${"garden ".repeat(chars)}`.slice(0, chars - 1).trim() + "." }));

async function studio(t: TestContext, { quality = "hyper", trust = true, answer = audioOf as Answer } = {}) {
  resetUser(LOCAL_USER);
  registerBuiltInPlugins();
  clearElevenLabsCache();
  const state = user(LOCAL_USER);
  state.enabledExtensions.podcast = true;
  state.pluginSettings.podcast = { quality };
  const sent: DialogueRequest[] = [];
  const broker = startTestBroker({
    providerFetch: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/v1/voices") return Response.json({ voices: [] });
      const request = { path: pathname, body: JSON.parse(String(init?.body)) as DialogueRequest["body"], signal: init?.signal };
      return answer(request, sent.push(request) - 1);
    },
  });
  await broker.vault.writeSecret("elevenlabs", "fixture-eleven");
  const ctx = pluginContextFor(LOCAL_USER, "podcast");
  if (trust) await podcastVoice.setDisclosure(ctx, "trust");
  const chat: Chat = {
    id: "episode", title: "Episode", projectId: null, createdAt: 1, updatedAt: 1, model: null, thinkingEffort: "medium",
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "",
  };
  state.chats.push(chat);
  const run = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "local", name: "Fixture" }, [
    { ...podcastPlugin.tools!(ctx)[0]!, pluginId: "podcast" },
  ]);
  t.after(() => {
    run.stop();
    for (const { id } of state.artifacts) removeAudio(id);
    broker.close();
    clearElevenLabsCache();
    resetUser(LOCAL_USER);
  });
  const record = (turns: Turn[], signal?: AbortSignal) => run.callTool("record", "create_podcast", { title: "Garden", turns }, signal);
  return { state, run, sent, record };
}

it("sends whole conversations to Eleven v4 in few, even requests that join between turns", async (t) => {
  // The second part arrives before the first one.
  const second = deferred<void>();
  const { state, sent, record } = await studio(t, {
    answer: async (request, index) => {
      if (index === 0) await second.promise;
      if (index === 1) second.resolve();
      return audioOf(request);
    },
  });
  const turns = conversation(21, 200);
  const result = await record(turns);
  assert.equal(result.isError, false, result.text);

  assert.equal(sent.length, 3, "4,200 characters fit in three requests of 2,000");
  for (const request of sent) {
    assert.equal(request.path, "/v1/text-to-dialogue");
    assert.equal(request.body.model_id, "eleven_v4");
    assert.ok(size(request) <= 2_000);
    assert.ok(size(request) >= 1_200, "no request holds only a turn or two");
  }
  assert.deepEqual(sent.flatMap((request) => request.body.inputs),
    turns.map(({ speaker, text }) => ({ text, voice_id: ELEVEN_VOICES[speaker]!.id })));

  const [episode] = state.artifacts;
  assert.equal(recording(episode!.id), sent.map((request) => `<${spoken(request).join("|")}>`).join(""));
  assert.deepEqual(episode!.audio!.transcript, turns);
});

it("cuts only a turn that is too long for one request, at the end of a sentence", async (t) => {
  const { sent, record } = await studio(t);
  const long = "Tomatoes need sun and a little patience. ".repeat(70).trim();
  assert.equal((await record([{ speaker: "Alex", text: long }, { speaker: "Sam", text: "Good to know." }])).isError, false);
  const inputs = sent.flatMap((request) => request.body.inputs);
  assert.ok(sent.every((request) => size(request) <= 2_000));
  assert.deepEqual(inputs.map((input) => input.voice_id), [ELEVEN_VOICES.Alex!.id, ELEVEN_VOICES.Alex!.id, ELEVEN_VOICES.Sam!.id]);
  assert.ok(inputs.every((input) => input.text.endsWith(".")));
  assert.equal(inputs.slice(0, 2).map((input) => input.text).join(" "), long);
});

const CUED: Turn[] = [
  { speaker: "Alex", text: "[Laughs] Forty **tomatoes**, [gunshot] on one plant! (pause) See https://example.test/garden." },
  { speaker: "Sam", text: "Wait, really? [whispers] Do not tell the neighbours. [strong pirate accent] [1]" },
  { speaker: "Alex", text: "[sighs]" },
  { speaker: "Sam", text: "[[curious]] So what did you feed it? [The studio audience claps and cheers for a very long time]" },
];

it("performs the known cues, shows them for review and leaves them out of the transcript", async (t) => {
  const { state, run, sent, record } = await studio(t, { trust: false });
  const pending = record(CUED);
  let card: ApprovalPart | undefined;
  while (!card) {
    await new Promise(setImmediate);
    card = run.current.parts?.find((part): part is ApprovalPart => part.type === "approval" && part.status === "pending");
  }
  const performed = [
    "[laughs] Forty tomatoes, on one plant! See a link.",
    "Wait, really? [whispers] Do not tell the neighbours.",
    "[curious] So what did you feed it? The studio audience claps and cheers for a very long time",
  ];
  assert.equal(card.details, `Alex: ${performed[0]}\n\nSam: ${performed[1]}\n\nSam: ${performed[2]}`);
  assert.equal(sent.length, 0);
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click" }));
  assert.equal((await pending).isError, false);
  assert.deepEqual(sent.flatMap(spoken), performed);
  assert.deepEqual(state.artifacts[0]!.audio!.transcript.map((turn) => turn.text), [
    "Forty tomatoes, on one plant! See a link.",
    "Wait, really? Do not tell the neighbours.",
    "So what did you feed it? The studio audience claps and cheers for a very long time",
  ]);
});

it("never lets the local voices read a cue", async (t) => {
  const read: string[] = [];
  t.mock.method(WorkerHost.prototype, "onDisk", () => true);
  t.mock.getter(WorkerHost.prototype, "running", () => true);
  t.mock.method(WorkerHost.prototype, "touch", () => undefined);
  t.mock.method(WorkerHost.prototype, "prepare", async () => undefined);
  t.mock.method(WorkerHost.prototype, "call", async (_kind: string, { text }: { text: string }) => {
    read.push(text);
    return { samples: new Float32Array(2_400), sampleRate: 24_000 };
  });
  const { state, sent, record } = await studio(t, { quality: "standard" });
  const everyCue = PODCAST_CUES.map((cue) => `[${cue}]`).join(" ");
  const result = await record([{ speaker: "Alex", text: `${everyCue} Forty tomatoes.` }, { speaker: "Sam", text: "Wait, [LAUGHS] really?" }]);
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(read, ["Forty tomatoes.", "Wait, really?"]);
  assert.deepEqual(state.artifacts[0]!.audio!.transcript.map((turn) => turn.text), read);
  assert.equal(sent.length, 0);
});

it("offers cues to the model only where the voices perform them", () => {
  for (const cue of PODCAST_CUES) {
    assert.ok(podcastInstructions("hyper").includes(`[${cue}]`));
    assert.equal(cleanPerformedText(`Yes. [${cue}] No.`), `Yes. [${cue}] No.`);
    assert.equal(cleanSpokenText(`Yes. [${cue}] No.`), "Yes. No.");
  }
  assert.match(podcastInstructions("standard"), /Do not write bracketed tags/);
  assert.equal(cleanPerformedText("[lau[x]ghs] [laughs harder] ] [ Hm"), "lau ghs Hm");
});

it("sends a request again when ElevenLabs is busy, and keeps its place", async (t) => {
  const { state, sent, record } = await studio(t, {
    answer: (request, index) => index === 0 ? new Response(null, { status: 429, headers: { "retry-after": "0.01" } })
      : index === 2 ? new Response(null, { status: 503, headers: { "retry-after": "0.01" } }) : audioOf(request),
  });
  const turns = conversation(20, 200);
  const result = await record(turns);
  assert.equal(result.isError, false, result.text);
  assert.equal(sent.length, 4, "two requests, each sent twice");
  assert.equal(recording(state.artifacts[0]!.id).replace("><", "|"), `<${turns.map((turn) => turn.text).join("|")}>`);
});

it("stops everything when ElevenLabs refuses a request", { timeout: 10_000 }, async (t) => {
  const waiting = deferred<void>(), stopped = deferred<void>();
  const { state, sent, record } = await studio(t, {
    answer: async (request, index) => {
      if (index === 0) {
        request.signal!.addEventListener("abort", () => stopped.resolve(), { once: true });
        return heldUntilStopped(request, waiting.resolve);
      }
      await waiting.promise;
      return Response.json({ detail: { status: "quota_exceeded", message: "Quota" } }, { status: 401 });
    },
  });
  const result = await record(conversation(60, 200));
  assert.equal(result.isError, true);
  assert.match(result.text, /no credits left for this episode/);
  await stopped.promise;
  assert.equal(sent.length, 2, "the other requests were never sent");
  assert.equal(state.artifacts.length, 0);
});

it("stops the open requests and sends no more when the person cancels", { timeout: 10_000 }, async (t) => {
  const open = deferred<void>();
  let held = 0;
  const { state, sent, record } = await studio(t, {
    answer: (request) => heldUntilStopped(request, () => { if (++held === 2) open.resolve(); }),
  });
  const cancel = new AbortController();
  const pending = record(conversation(60, 200), cancel.signal);
  await open.promise;
  cancel.abort();
  assert.equal((await pending).isError, true);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((request) => request.signal?.aborted));
  assert.equal(state.artifacts.length, 0);
});

it("says that the recording was stopped, not that ElevenLabs failed", { timeout: 10_000 }, async (t) => {
  const open = deferred<void>();
  await studio(t, { answer: (request) => heldUntilStopped(request, open.resolve) });
  const cancel = new AbortController();
  const recorded = recordWithElevenLabs("art_fixture", conversation(4, 200), cancel.signal);
  await open.promise;
  cancel.abort();
  await assert.rejects(recorded, /^Error: The recording was stopped\.$/);
});

/** Never answers. Ends only when the request is cancelled. */
function heldUntilStopped({ signal }: DialogueRequest, held: () => void): Promise<Response> {
  return new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason as Error), { once: true });
    held();
  });
}
