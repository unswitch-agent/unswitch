import { withScheduledDispatch } from "../server/broker/client.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { registerBuiltInPlugins, SERVER_PLUGINS } from "../plugins/index.ts";
import { MUSIC_MANIFEST, musicInstructions } from "../plugins/music/manifest.ts";
import {
  buildMusicPrompt,
  ELEVENLABS_MAX_MUSIC_PROMPT_CHARS,
  parseElevenLabsMusicError,
  parseMusicTranscript,
} from "../plugins/music/prompt.ts";
import { musicPlugin } from "../plugins/music/server.ts";
import { podcastPlugin } from "../plugins/podcast/server.ts";
import { podcastVoice } from "../plugins/podcast/settings.ts";
import { STANDUP_MANIFEST, standupInstructions } from "../plugins/standup/manifest.ts";
import {
  chunkStandupDialogueInputs,
  DEFAULT_STANDUP_VOICE_ID,
  ELEVENLABS_MAX_CHARS_PER_INPUT,
  prependStandupFastSpeakerTag,
  STANDUP_FAST_SPEAKER_TAG,
} from "../plugins/standup/script.ts";
import { standupPlugin } from "../plugins/standup/server.ts";
import {
  listExtensions,
  pluginContextFor,
  setExtensionEnabledAsync,
} from "../server/core/plugins.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { removeAudio } from "../server/store/audio.ts";
import { resolveEmailAttachments } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import {
  clearElevenLabsCache,
  deleteElevenLabsKey,
  ELEVENLABS_DIALOGUE_MODEL,
  ELEVENLABS_MUSIC_MODEL,
  hasElevenLabsKeyCached,
  saveElevenLabsKey,
} from "../server/voice/elevenlabs.ts";
import { batchDialogueInputs, splitOversizedText } from "../server/voice/elevenlabs-dialogue.ts";
import { voiceRoutes } from "../server/voice/index.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const MODEL = { provider: "openai", id: "gpt-5", name: "GPT-5" };
const KEY_ONE = "demo-eleven-voice-key-01";
const KEY_TWO = "demo-eleven-voice-key-02";

function makeChat(id: string, opts: { scheduledTaskId?: string } = {}): Chat {
  return {
    id,
    title: id,
    projectId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: null,
    pinned: false,
    memoryPaused: false,
    running: false,
    waiting: null,
    preview: "",
    ...(opts.scheduledTaskId ? { scheduledTaskId: opts.scheduledTaskId } : {}),
  };
}

async function waitForCard(session: RunSession): Promise<ApprovalPart> {
  for (let i = 0; i < 80; i++) {
    const card = session.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    if (card) return card;
    await setImmediate();
  }
  throw new Error("Timed out waiting for pending approval card");
}

function fakeMp3Frame(payload: Buffer): Buffer {
  // Valid ID3v2 header (10 bytes + 4-byte tag) + MP3 payload + 128-byte ID3v1 trailer
  const id3v2 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x54, 0x45, 0x53, 0x54]);
  const id3v1 = Buffer.alloc(128, 0);
  id3v1.write("TAG", 0, "latin1");
  return Buffer.concat([id3v2, payload, id3v1]);
}

describe("Standup Comedy script chunking and Music prompt reliability", () => {
  it("splits oversized standup text cleanly at sentence/word boundaries without splitting inside audio tags", () => {
    assert.deepEqual(splitOversizedText("Hello world.", 100), ["Hello world."]);

    const exact = "a".repeat(100);
    assert.deepEqual(splitOversizedText(exact, 100), [exact]);

    const twoSentences =
      "This is the first sentence of the standup act here. This is the second sentence of the comedy act here.";
    const bySentence = splitOversizedText(twoSentences, 60);
    assert.ok(bySentence.length >= 2);
    for (const piece of bySentence) assert.ok(piece.length <= 60);
    assert.ok(bySentence[0]!.endsWith("."));

    const wordsOnly = "word " + Array.from({ length: 30 }, () => "token").join(" ");
    const byWord = splitOversizedText(wordsOnly, 50);
    assert.ok(byWord.length >= 2);
    for (const piece of byWord) assert.ok(piece.length <= 50);

    const noSpaces = "x".repeat(200);
    const hardSplit = splitOversizedText(noSpaces, 80);
    assert.ok(hardSplit.length >= 3);
    assert.equal(hardSplit.reduce((sum, p) => sum + p.length, 0), 200);

    // Must not slice in the middle of an inline [laughs harder] tag when a space precedes it.
    const withTag = "Here is a setup line right before [laughs harder] the punchline arrives.";
    const tagPieces = splitOversizedText(withTag, 42);
    for (const piece of tagPieces) {
      const open = piece.lastIndexOf("[");
      const close = piece.lastIndexOf("]");
      assert.equal(open > close, false, `Split broke inline audio tag: ${piece}`);
    }
  });

  it("chunks standup dialogue inputs, respects the 4,900-char hard cap, prepends fast speaker tag once, and batches long sets", () => {
    assert.deepEqual(chunkStandupDialogueInputs([], 260), []);

    // Merges short adjacent inputs for brisk cadence
    const merged = chunkStandupDialogueInputs(
      [
        { text: "Hello.", voice_id: "v1" },
        { text: "World.", voice_id: "v1" },
        { text: "Test.", voice_id: "v1" },
      ],
      260,
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.text, "Hello. World. Test.");

    // Splits a single oversized 5,900-char input into <= 260-char pieces
    const longAct = Array.from({ length: 150 }, () => "This is a sentence in the comedy act").join(". ") + ".";
    assert.ok(longAct.length > 5000);
    const split260 = chunkStandupDialogueInputs([{ text: longAct, voice_id: "test-voice" }], 260);
    assert.ok(split260.length > 1);
    for (const chunk of split260) {
      assert.ok(chunk.text.length <= 260);
      assert.equal(chunk.voice_id, "test-voice");
    }

    // Even with maxCharsPerInput > 4900, hard cap 4900 is respected
    const huge = Array.from({ length: 2000 }, () => "word").join(" ");
    const capped = chunkStandupDialogueInputs([{ text: huge, voice_id: "v1" }], 5000);
    assert.ok(capped.length > 1);
    for (const chunk of capped) assert.ok(chunk.text.length <= ELEVENLABS_MAX_CHARS_PER_INPUT);

    // Prepend fast speaker tag deduplicates existing occurrences and keeps inline [sighs] tags intact
    const tagged = prependStandupFastSpeakerTag([
      { text: `${STANDUP_FAST_SPEAKER_TAG} [sighs] Look at my inbox.`, voice_id: "v1" },
      { text: `Second beat ${STANDUP_FAST_SPEAKER_TAG} [laughs] still funny.`, voice_id: "v1" },
    ]);
    assert.ok(tagged[0]!.text.startsWith(`${STANDUP_FAST_SPEAKER_TAG} [sighs]`));
    assert.equal(tagged[0]!.text.split(STANDUP_FAST_SPEAKER_TAG).length - 1, 1);
    assert.equal(tagged[1]!.text.includes(STANDUP_FAST_SPEAKER_TAG), false);
    assert.ok(tagged[1]!.text.includes("[laughs]"));

    // Multi-batching caps each API request under 4,500 chars
    const batches = batchDialogueInputs(split260, 4_500);
    assert.ok(batches.length >= 2);
    for (const batch of batches) {
      const total = batch.reduce((sum, item) => sum + item.text.length, 0);
      assert.ok(total <= 4_500, `Batch exceeded 4,500 chars: ${total}`);
    }
  });

  it("enforces Music Generator copyright guardrails, prompt validation, transcript parsing, and multi-envelope error parsing", () => {
    const prompt = musicInstructions(true);
    assert.ok(prompt.includes("Never mention or imitate any real artist, songwriter, band, producer, label, album, or song title"));
    assert.ok(prompt.includes('"in the style of", "sounds like", "à la", "a la", "ala", "inspired by [artist]"'));
    assert.ok(prompt.includes("Never quote, paraphrase, or closely echo existing copyrighted lyrics"));
    assert.ok(prompt.includes("generic musical descriptors"));

    // Vocal song builds combined prompt + structured sections
    const vocal = buildMusicPrompt({
      style: "Warm bossa nova with nylon guitar and intimate vocals.",
      lyrics: "[Verse 1]\nLine one\nLine two\n\n[Chorus]\nHook one\nHook two",
    });
    assert.equal(vocal.instrumental, false);
    assert.ok(vocal.prompt.startsWith("Warm bossa nova"));
    const transcript = parseMusicTranscript(vocal.style, vocal.lyrics, vocal.instrumental);
    assert.deepEqual(transcript, [
      { speaker: "Style", text: "Warm bossa nova with nylon guitar and intimate vocals." },
      { speaker: "Verse 1", text: "Line one\nLine two" },
      { speaker: "Chorus", text: "Hook one\nHook two" },
    ]);

    // Instrumental song omits lyrics and accepts valid duration
    const inst = buildMusicPrompt({
      style: "Ambient lo-fi piano with gentle rain texture.",
      lyrics: "Should be ignored when instrumental is true",
      instrumental: true,
      durationSeconds: 45,
    });
    assert.equal(inst.instrumental, true);
    assert.equal(inst.lyrics, "");
    assert.equal(inst.durationSeconds, 45);
    assert.deepEqual(parseMusicTranscript(inst.style, inst.lyrics, true), [
      { speaker: "Style", text: "Ambient lo-fi piano with gentle rain texture." },
    ]);

    // Rejects invalid duration, missing lyrics for vocal song, and > 4,100 char prompts
    assert.throws(() => buildMusicPrompt({ style: "Folk", lyrics: "Hi", durationSeconds: 2 }), /between 3 and 600/);
    assert.throws(() => buildMusicPrompt({ style: "Folk" }), /lyrics/i);
    assert.throws(
      () => buildMusicPrompt({ style: "Folk", lyrics: "x".repeat(ELEVENLABS_MAX_MUSIC_PROMPT_CHARS) }),
      /4,100-character limit/,
    );

    // Parses all three ElevenLabs Music error envelope shapes (detail.*, error.*, and top-level)
    const detailErr = parseElevenLabsMusicError(
      JSON.stringify({
        detail: {
          status: "bad_prompt",
          message: "Rejected",
          request_id: "req_1",
          data: { prompt_suggestion: "Safe bossa nova prompt" },
        },
      }),
    );
    assert.equal(detailErr?.isBadPrompt, true);
    assert.equal(detailErr?.promptSuggestion, "Safe bossa nova prompt");

    const errorErr = parseElevenLabsMusicError(
      JSON.stringify({
        error: {
          code: "bad_prompt",
          message: "Blocked",
          data: { prompt_suggestion: "Safe folk prompt" },
        },
      }),
    );
    assert.equal(errorErr?.isBadPrompt, true);
    assert.equal(errorErr?.promptSuggestion, "Safe folk prompt");

    const topErr = parseElevenLabsMusicError(
      JSON.stringify({
        status: "bad_prompt",
        message: "Provider moderation",
        data: { prompt_suggestion: "Safe indie pop prompt" },
      }),
    );
    assert.equal(topErr?.isBadPrompt, true);
    assert.equal(topErr?.promptSuggestion, "Safe indie pop prompt");
  });
});

describe("Shared ElevenLabs key lifecycle, Standup Comedy, and Music Generator plugins", () => {
  const scheduledAudio = [
    { id: "podcast", args: { title: "Morning brief", turns: [{ speaker: "Alex", text: "Good morning." }, { speaker: "Sam", text: "Here are the headlines." }] } },
    { id: "standup", args: { title: "Office hours", script: "This meeting could have been a nap." } },
    { id: "music", args: { title: "Sunrise", style: "Gentle acoustic guitar.", instrumental: true } },
  ] as const;

  it("covers every registered plugin offering saved outbound disclosure consent", () => {
    const owners = Object.values(SERVER_PLUGINS).filter(plugin => plugin.disclosure).map(plugin => plugin.manifest.id);
    assert.deepEqual(owners.sort(), [...scheduledAudio.map(test => test.id), "shop"].sort(), "Add scheduled grant, reuse, revocation and replacement tests for this plugin");
  });

  it("Run now saves Shop disclosure trust for future scheduled reads, reuses it, and revokes cleanly", { timeout: 10_000 }, async t => {
    registerBuiltInPlugins();
    const state = resetUser(LOCAL_USER);
    let sends = 0;
    const harness = startTestBroker({
      providerFetch: async (_input, init) => {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { id?: number; method: string } : { method: "" };
        if (body.method === "server/discover") {
          return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id ?? 2,
            result: { tools: [{ name: "search_catalog", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] },
          });
        }
        sends++;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 3,
          result: { content: [{ type: "text", text: JSON.stringify({ products: [{ id: "gid://shopify/p/1", title: "Fixture Kettle" }] }) }] },
        });
      },
    });
    t.after(async () => {
      harness.close();
      resetUser(LOCAL_USER);
    });
    await setExtensionEnabledAsync(LOCAL_USER, "shop", true);
    const tool = "shop_search_catalog";
    const args = { catalog: { query: "kettle" } };
    const offer = { kind: "disclosure-trust", target: { kind: "plugin", pluginId: "shop", label: "Shop" } };
    const session = async (id: string, unattended: boolean) => {
      const chat = makeChat(id, { scheduledTaskId: "daily-shop" });
      chat.privateSources = ["notes"];
      state.chats.push(chat);
      (state.disclosureEvidence ??= {})[chat.id] = { overflow: true, incomplete: true, tokens: [], results: [] };
      const run = new RunSession(LOCAL_USER, chat, MODEL, await toolsFor(LOCAL_USER, chat, { unattended }), { unattended });
      t.after(() => run.stop());
      return run;
    };
    const disabled = await session("shop-off", true);
    assert.equal(disabled.specs.has(tool), false);
    setScheduledAccess(state, "shop", true);
    const stoppedBefore = await session("shop-before", true);
    assert.equal((await stoppedBefore.callTool("s0", tool, args, t.signal)).isError, true);
    assert.equal(stoppedBefore.stoppedFor?.app, "shop");
    assert.deepEqual(stoppedBefore.stoppedFor?.remember, offer);
    assert.equal(sends, 0);

    const manual = await session("shop-manual", false);
    const pending = manual.callTool("s1", tool, args, t.signal);
    const card = await waitForCard(manual);
    assert.equal(card.app, "shop");
    assert.equal(card.canAlways, true);
    assert.deepEqual(card.remember, offer);
    assert.equal(manual.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
    assert.ok(manual.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
    assert.equal((await pending).isError, false);
    assert.equal(card.savedConsent, true);
    assert.equal(sends, 1);

    const next = await session("shop-next", true);
    assert.equal((await next.callTool("s2", tool, args, t.signal)).isError, false);
    assert.equal(next.stoppedFor, undefined);
    assert.equal(sends, 2);

    const router = SERVER_PLUGINS.shop.routes!({ contextFor: uid => pluginContextFor(uid, "shop") });
    assert.equal((await router.request("/disclosure", { method: "DELETE" })).status, 200);
    const stoppedAfter = await session("shop-revoked", true);
    assert.equal((await stoppedAfter.callTool("s3", tool, args, t.signal)).isError, true);
    assert.equal(stoppedAfter.stoppedFor?.app, "shop");
    assert.equal(sends, 2);
  });

  // These scenarios open the real encrypted vault. On Windows a single synchronous
  // DPAPI PowerShell call can take up to 30s, before any approval is exercised.
  const scheduledAudioTimeout = process.platform === "win32" ? 60_000 : 10_000;
  for (const { id: pluginId, args } of scheduledAudio) {
    it(`Run now saves only the reviewed ${pluginId} disclosure for future scheduled chats`, { timeout: scheduledAudioTimeout }, async t => {
      registerBuiltInPlugins();
      const state = resetUser(LOCAL_USER);
      let sends = 0;
      const harness = startTestBroker({
        providerFetch: async input => {
          if (String(input).endsWith("/voices")) return Response.json({ voices: [] });
          sends++;
          return new Response(new Uint8Array(fakeMp3Frame(Buffer.alloc(1024))), { headers: { "content-type": "audio/mpeg" } });
        },
      });
      t.after(async () => {
        for (const artifact of state.artifacts) if (artifact.audio) removeAudio(artifact.id);
        await deleteElevenLabsKey(LOCAL_USER);
        harness.close();
        resetUser(LOCAL_USER);
      });
      await setExtensionEnabledAsync(LOCAL_USER, pluginId, true);
      await saveElevenLabsKey(KEY_ONE);
      const plugin = SERVER_PLUGINS[pluginId];
      const tool = "create_" + pluginId;
      const offer = { kind: "disclosure-trust", target: { kind: "plugin", pluginId, label: "ElevenLabs" } };
      const session = async (id: string, unattended: boolean) => {
        const chat = makeChat(id, { scheduledTaskId: "daily-audio" });
        state.chats.push(chat);
        const run = new RunSession(LOCAL_USER, chat, MODEL, await toolsFor(LOCAL_USER, chat, { unattended }), { unattended });
        t.after(() => run.stop());
        assert.equal(run.scheduled, true);
        return run;
      };
      const disabled = await session("off", true);
      assert.equal(disabled.specs.has(tool), false);
      setScheduledAccess(state, pluginId, true);
      if (pluginId === "podcast") {
        const local = await session("local", true);
        assert.equal(await local.gate("local", tool, args), null);
        assert.equal(local.stoppedFor, undefined);
        assert.ok((await podcastVoice.save(pluginContextFor(LOCAL_USER, pluginId), { quality: "hyper" })).ok);
      }
      const checkStopped = async (id: string) => {
        const run = await session(id, true);
        const before = sends;
        assert.equal((await run.callTool(id, tool, args, t.signal)).isError, true);
        assert.equal(run.stoppedFor?.app, pluginId);
        assert.deepEqual(run.stoppedFor?.remember, offer);
        assert.equal(run.current.parts?.some(part => part.type === "approval"), false);
        assert.equal(sends, before);
      };
      await checkStopped("before");
      const manual = await session("manual", false);
      assert.equal(manual.specs.get(tool)?.app, pluginId);
      assert.equal(manual.specs.get(tool)?.pluginId, pluginId);
      const task = pluginId + "." + "1".repeat(64);
      const pending = withScheduledDispatch(task, false, () => manual.callTool("record", tool, args, t.signal));
      const card = await waitForCard(manual);
      assert.equal(card.app, pluginId);
      assert.equal(card.scheduled, true);
      assert.equal(card.canAlways, true);
      assert.deepEqual(card.remember, offer);
      assert.equal(sends, 0);
      assert.equal(manual.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
      assert.ok(manual.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
      const result = await pending;
      assert.equal(result.isError, false, result.text);
      assert.equal(card.savedConsent, true);
      assert.ok(sends > 0);
      assert.equal(state.pluginSettings[pluginId]?.disclosurePolicy, "trust");
      for (const { id } of scheduledAudio) {
        if (id !== pluginId) assert.equal(state.pluginSettings[id]?.disclosurePolicy, undefined);
      }
      assert.equal(state.settings.voice?.disclosurePolicy, undefined);
      const next = await session("tomorrow", true);
      const replay = await withScheduledDispatch(task, true, () => next.callTool("again", tool, args, t.signal));
      assert.equal(replay.isError, false, replay.text);
      assert.equal(next.stoppedFor, undefined);
      assert.ok(state.artifacts.some(a => a.chatId === next.chat.id && a.audio?.voice === "elevenlabs"));

      const router = plugin.routes!({ contextFor: uid => pluginContextFor(uid, pluginId) });
      assert.equal((await router.request(pluginId === "podcast" ? "/voice/disclosure" : "/disclosure", { method: "DELETE" })).status, 200);
      await checkStopped("revoked");

      // Simulate a credential replacement independent of the runtime settings.
      const stale = await session("old-account", false);
      const before = sends;
      const oldRequest = stale.callTool("stale", tool, args, t.signal);
      const oldCard = await waitForCard(stale);
      await harness.vault.writeSecret("elevenlabs", KEY_TWO);
      assert.ok(stale.decide({ partId: oldCard.id, decision: "approve", always: true, via: "click" }));
      assert.equal((await oldRequest).isError, true);
      assert.equal(oldCard.status, "expired");
      assert.equal(oldCard.savedConsent, undefined);
      assert.equal(state.pluginSettings[pluginId]?.disclosurePolicy, undefined);
      assert.equal(sends, before);
      await checkStopped("replacement");

      await harness.vault.eraseCredentials(["elevenlabs"]);
      const missing = await session("missing", true);
      const refused = await missing.callTool("missing", tool, args, t.signal);
      assert.equal(refused.isError, true);
      assert.match(refused.text, /ElevenLabs.*key/i);
      assert.equal(missing.stoppedFor, undefined, "A missing credential requires setup");
      assert.equal(sends, before);
    });
  }

  it("shares the Voice ElevenLabs key across Voice, Podcast, Standup Comedy, and Music Generator without re-entering keys", async (t) => {
    registerBuiltInPlugins();
    resetUser(LOCAL_USER);
    clearElevenLabsCache({ forgetKey: true });

    const harness = startTestBroker({
      providerFetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/voices")) {
          return new Response(
            JSON.stringify({
              voices: [
                { voice_id: DEFAULT_STANDUP_VOICE_ID, name: "Bradford", category: "premade" },
                { voice_id: "g7LVvkPWALzPxOQbF6OE", name: "Jade", category: "premade" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("ok", { status: 200 });
      },
    });
    t.after(async () => {
      await deleteElevenLabsKey(LOCAL_USER).catch(() => undefined);
      harness.close();
    });

    // Both plugins start opt-in and off in schedules
    assert.equal(STANDUP_MANIFEST.defaultEnabled, false);
    assert.equal(MUSIC_MANIFEST.defaultEnabled, false);
    assert.equal(SCHEDULE_DEFAULTS.standup, false);
    assert.equal(SCHEDULE_DEFAULTS.music, false);

    // Enable both plugins while no ElevenLabs key is saved -> both report needsSetup: true
    await setExtensionEnabledAsync(LOCAL_USER, "standup", true);
    await setExtensionEnabledAsync(LOCAL_USER, "music", true);
    assert.equal(hasElevenLabsKeyCached(), false);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "standup")?.needsSetup, true);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "music")?.needsSetup, true);
    assert.match(standupInstructions(false), /Settings → Voice/);
    assert.match(musicInstructions(false), /Settings → Voice/);

    // Configure ElevenLabs key ONCE via Settings -> Voice
    const voiceSave = await voiceRoutes.request("/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "elevenlabs", apiKey: KEY_ONE }),
    });
    assert.equal(voiceSave.status, 200, await voiceSave.text());

    // Immediately BOTH Standup Comedy and Music Generator see the key with zero duplicate setup!
    assert.equal(hasElevenLabsKeyCached(), true);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "standup")?.needsSetup, false);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "music")?.needsSetup, false);

    const standupRouter = standupPlugin.routes!({ contextFor: (u) => pluginContextFor(u, "standup") });
    const musicRouter = musicPlugin.routes!({ contextFor: (u) => pluginContextFor(u, "music") });
    const podcastRouter = podcastPlugin.routes!({ contextFor: (u) => pluginContextFor(u, "podcast") });

    const sStatus = await (await standupRouter.request("/status")).json() as {
      elevenLabs: { connected: boolean; keyHint?: string };
      disclosurePolicy: string;
      voices: { id: string }[];
    };
    const mStatus = await (await musicRouter.request("/status")).json() as {
      elevenLabs: { connected: boolean; keyHint?: string };
      disclosurePolicy: string;
    };
    assert.equal(sStatus.elevenLabs.connected, true);
    assert.ok(sStatus.elevenLabs.keyHint);
    assert.equal(sStatus.disclosurePolicy, "ask");
    assert.ok(sStatus.voices.some((v) => v.id === DEFAULT_STANDUP_VOICE_ID));
    assert.equal(mStatus.elevenLabs.connected, true);
    assert.ok(mStatus.elevenLabs.keyHint);
    assert.equal(mStatus.disclosurePolicy, "ask");

    // Grant disclosure trust on Podcast, Standup, and Music
    assert.equal(
      (await podcastRouter.request("/voice", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ quality: "hyper", disclosurePolicy: "trust" }),
      })).status,
      200,
    );
    assert.equal(
      (await standupRouter.request("/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "trust", voiceId: "g7LVvkPWALzPxOQbF6OE" }),
      })).status,
      200,
    );
    assert.equal(
      (await musicRouter.request("/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "trust" }),
      })).status,
      200,
    );
    assert.equal(user(LOCAL_USER).pluginSettings.standup?.disclosurePolicy, "trust");
    assert.equal(user(LOCAL_USER).pluginSettings.music?.disclosurePolicy, "trust");

    // Replacing the shared key in Voice resets disclosure trust across ALL ElevenLabs plugins!
    const replaceRes = await voiceRoutes.request("/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "elevenlabs", apiKey: KEY_TWO }),
    });
    assert.equal(replaceRes.status, 200);
    assert.equal(user(LOCAL_USER).pluginSettings.podcast?.disclosurePolicy, undefined);
    assert.equal(user(LOCAL_USER).pluginSettings.standup?.disclosurePolicy, undefined);
    assert.equal(user(LOCAL_USER).pluginSettings.music?.disclosurePolicy, undefined);
    // Standup comedian voice preference is preserved across key replacement
    assert.equal(user(LOCAL_USER).pluginSettings.standup?.voiceId, "g7LVvkPWALzPxOQbF6OE");

    // Removing the key via Voice flips needsSetup back to true on both plugins
    const delRes = await voiceRoutes.request("/elevenlabs-key", { method: "DELETE" });
    assert.equal(delRes.status, 200);
    assert.equal(hasElevenLabsKeyCached(), false);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "standup")?.needsSetup, true);
    assert.equal(listExtensions(LOCAL_USER).find((p) => p.id === "music")?.needsSetup, true);
  });

  it("records Standup Comedy via ElevenLabs Text-to-Dialogue with disclosure review, voice parity, and MP3 artifact delivery", async (t) => {
    registerBuiltInPlugins();
    resetUser(LOCAL_USER);
    clearElevenLabsCache({ forgetKey: true });

    const dialogueRequests: Array<{ url: string; body: { model_id: string; inputs: { text: string; voice_id: string }[] } }> = [];
    const payloadA = Buffer.from("STANDUP-MP3-PART-A-".repeat(64));
    const harness = startTestBroker({
      providerFetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/voices")) {
          return new Response(
            JSON.stringify({ voices: [{ voice_id: DEFAULT_STANDUP_VOICE_ID, name: "Bradford", category: "premade" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/text-to-dialogue")) {
          dialogueRequests.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")) as { model_id: string; inputs: { text: string; voice_id: string }[] },
          });
          return new Response(new Uint8Array(fakeMp3Frame(payloadA)), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const createdIds: string[] = [];
    t.after(async () => {
      for (const id of createdIds) removeAudio(id);
      await deleteElevenLabsKey(LOCAL_USER).catch(() => undefined);
      harness.close();
    });

    await setExtensionEnabledAsync(LOCAL_USER, "standup", true);
    const state = user(LOCAL_USER);
    const chat = makeChat("chat-standup-e2e");
    state.chats.push(chat);

    const spec = { ...standupPlugin.tools!(pluginContextFor(LOCAL_USER, "standup"))[0]!, pluginId: "standup" };

    // 1. Without ElevenLabs key -> refuses cleanly in review without asking to send script
    const noKeySession = new RunSession(LOCAL_USER, chat, MODEL, [spec]);
    try {
      const noKeyRes = await noKeySession.callTool("s-nokey", "create_standup", {
        title: "Inbox Roast",
        script: "[sighs] Forty unread emails before nine AM.",
      });
      assert.equal(noKeyRes.isError, true);
      assert.match(noKeyRes.text, /Settings → Voice/i);
      assert.equal(dialogueRequests.length, 0);
    } finally {
      noKeySession.stop();
    }

    // 2. Save shared ElevenLabs key via Voice settings
    assert.equal(
      (await voiceRoutes.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "elevenlabs", apiKey: KEY_ONE }),
      })).status,
      200,
    );

    // 3. Call create_standup -> shows disclosure card, blocks voice always, accepts click always, records MP3!
    const session = new RunSession(LOCAL_USER, chat, MODEL, [spec]);
    try {
      const pending = session.callTool("s-1", "create_standup", {
        title: "Inbox Roast",
        language: "en",
        script: "[sighs] Forty unread emails before nine AM.\n[sarcastic] Apparently every single one is urgent.\n[laughs] Even the lunch menu.",
      });
      const card = await waitForCard(session);
      assert.equal(card.kind, "share");
      assert.equal(card.canAlways, true);
      assert.deepEqual(card.disclosureTrustTarget, { kind: "plugin", pluginId: "standup", label: "ElevenLabs" });

      // Voice speech can NEVER save permanent disclosure trust
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
      // Clicking Always trust succeeds and executes!
      assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
      const res = await pending;
      assert.equal(res.isError, false, res.text);
      assert.equal(dialogueRequests.length, 1);
      assert.match(dialogueRequests[0]!.url, /\/v1\/text-to-dialogue\?output_format=mp3_44100_128$/);
      assert.equal(dialogueRequests[0]!.body.model_id, ELEVENLABS_DIALOGUE_MODEL);
      assert.equal(dialogueRequests[0]!.body.inputs[0]!.voice_id, DEFAULT_STANDUP_VOICE_ID);
      assert.ok(dialogueRequests[0]!.body.inputs[0]!.text.startsWith(STANDUP_FAST_SPEAKER_TAG));
      assert.ok(dialogueRequests[0]!.body.inputs[0]!.text.includes("[sighs]"));

      const artifact = state.artifacts.find((a) => a.chatId === chat.id && a.kind === "audio");
      assert.ok(artifact?.audio);
      createdIds.push(artifact.id);
      assert.equal(artifact.title, "Inbox Roast");
      assert.equal(artifact.audio.format, "mp3");
      assert.equal(artifact.audio.voice, "elevenlabs");
      // Visible transcript omits internal fast-speaker cue and preserves clean lines
      assert.equal(artifact.audio.transcript.length, 3);
      assert.equal(artifact.audio.transcript[0]!.speaker, "");
      assert.equal(artifact.audio.transcript[0]!.text.includes(STANDUP_FAST_SPEAKER_TAG), false);
      // Stripped ID3 payload was written cleanly
      const attach = resolveEmailAttachments(LOCAL_USER, chat.id, [artifact.id], "en")[0]!;
      assert.equal(attach.mimetype, "audio/mpeg");
      assert.deepEqual(attach.readBytes(), payloadA);
      assert.match(attach.inspectableText ?? "", /Forty unread emails/);

      // 4. Subsequent call runs automatically because Always trust was saved
      const autoRes = await session.callTool("s-2", "create_standup", {
        title: "Encore",
        script: "[laughs] That's my time, goodnight!",
      });
      assert.equal(autoRes.isError, false, autoRes.text);
      assert.equal(dialogueRequests.length, 2);
      const secondArt = state.artifacts.find((a) => a.title === "Encore");
      if (secondArt) createdIds.push(secondArt.id);

      // 5. Revoking disclosure via DELETE /disclosure re-enables review card
      const standupRouter = standupPlugin.routes!({ contextFor: (u) => pluginContextFor(u, "standup") });
      assert.equal((await standupRouter.request("/disclosure", { method: "DELETE" })).status, 200);
      const afterRevoke = session.callTool("s-3", "create_standup", {
        title: "Revoked Check",
        script: "[sighs] Back to asking first.",
      });
      const revokedCard = await waitForCard(session);
      assert.equal(session.decide({ partId: revokedCard.id, decision: "deny", via: "click" }), true);
      assert.equal((await afterRevoke).isError, true);
    } finally {
      session.stop();
    }
  });

  it("composes Music via ElevenLabs Music API with single-retry bad_prompt recovery and fail-closed non-retry paths", async (t) => {
    registerBuiltInPlugins();
    resetUser(LOCAL_USER);
    clearElevenLabsCache({ forgetKey: true });

    const musicRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let mode: "retry-ok" | "missing-suggestion" | "server-error" | "retry-also-fails" | "instrumental" | "paid-plan-403" = "retry-ok";
    let callCount = 0;
    const mp3Bytes = Buffer.from("MUSIC-MP3-PAYLOAD-".repeat(120));
    const safeSuggestion =
      "Traditional Brazilian bossa nova with soft male vocals and nylon guitar.\n\n[Verse 1]\nLearn the pattern, hold the line";

    const harness = startTestBroker({
      providerFetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/voices")) {
          return new Response(JSON.stringify({ voices: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("/music")) {
          musicRequests.push({
            url,
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          const attempt = callCount++;
          if (mode === "retry-ok") {
            if (attempt === 0) {
              return new Response(
                JSON.stringify({
                  detail: {
                    status: "bad_prompt",
                    message: "Prompt was rejected by provider moderation.",
                    request_id: "req-bad-prompt",
                    data: { prompt_suggestion: safeSuggestion },
                  },
                }),
                { status: 400, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(new Uint8Array(mp3Bytes), { status: 200, headers: { "content-type": "audio/mpeg" } });
          }
          if (mode === "missing-suggestion") {
            return new Response(
              JSON.stringify({ status: "bad_prompt", message: "Rejected without suggestion." }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          if (mode === "server-error") {
            return new Response(
              JSON.stringify({
                status: "server_error",
                message: "Provider outage.",
                data: { prompt_suggestion: "Should never be used on 500." },
              }),
              { status: 500, headers: { "content-type": "application/json" } },
            );
          }
          if (mode === "retry-also-fails") {
            if (attempt === 0) {
              return new Response(
                JSON.stringify({ status: "bad_prompt", data: { prompt_suggestion: "Safe suggestion" } }),
                { status: 400, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(
              JSON.stringify({ status: "bad_prompt", message: "Still rejected" }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          if (mode === "paid-plan-403") {
            return new Response(
              JSON.stringify({ detail: { status: "forbidden", message: "Paid plan required for Music API." } }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(new Uint8Array(mp3Bytes), { status: 200, headers: { "content-type": "audio/mpeg" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const createdIds: string[] = [];
    t.after(async () => {
      for (const id of createdIds) removeAudio(id);
      await deleteElevenLabsKey(LOCAL_USER).catch(() => undefined);
      harness.close();
    });

    await setExtensionEnabledAsync(LOCAL_USER, "music", true);
    assert.equal(
      (await voiceRoutes.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "elevenlabs", apiKey: KEY_ONE }),
      })).status,
      200,
    );
    const musicRouter = musicPlugin.routes!({ contextFor: (u) => pluginContextFor(u, "music") });
    assert.equal(
      (await musicRouter.request("/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disclosurePolicy: "trust" }),
      })).status,
      200,
    );

    const state = user(LOCAL_USER);
    const chat = makeChat("chat-music-e2e");
    state.chats.push(chat);
    const spec = { ...musicPlugin.tools!(pluginContextFor(LOCAL_USER, "music"))[0]!, pluginId: "music" };
    const session = new RunSession(LOCAL_USER, chat, MODEL, [spec]);
    try {
      // 1. Retries ONCE when bad_prompt includes prompt_suggestion
      mode = "retry-ok";
      callCount = 0;
      musicRequests.length = 0;
      const okRes = await session.callTool("m-1", "create_music", {
        title: "Architecture Bossa",
        style: "Warm bossa nova with nylon guitar and intimate vocals.",
        lyrics: "[Verse 1]\nLearn the pattern, hold the line\n\n[Chorus]\nCarry the lesson around",
      });
      assert.equal(okRes.isError, false, okRes.text);
      assert.equal(musicRequests.length, 2);
      assert.match(musicRequests[0]!.url, /\/v1\/music\?output_format=mp3_44100_128$/);
      assert.equal(musicRequests[0]!.body.model_id, ELEVENLABS_MUSIC_MODEL);
      assert.equal(musicRequests[1]!.body.prompt, safeSuggestion);
      assert.match(okRes.text, /adjusted the prompt phrasing/i);

      const songArt = state.artifacts.find((a) => a.title === "Architecture Bossa");
      assert.ok(songArt?.audio);
      createdIds.push(songArt.id);
      const songAttach = resolveEmailAttachments(LOCAL_USER, chat.id, [songArt.id], "en")[0]!;
      assert.equal(songAttach.mimetype, "audio/mpeg");
      assert.deepEqual(songAttach.readBytes(), mp3Bytes);
      assert.equal(songArt.audio.transcript[0]?.speaker, "Style");
      assert.equal(songArt.audio.transcript[1]?.speaker, "Verse 1");
      assert.equal(songArt.audio.transcript[2]?.speaker, "Chorus");
      assert.match(songAttach.inspectableText ?? "", /Warm bossa nova/);
      assert.match(songAttach.inspectableText ?? "", /Carry the lesson around/);

      // 2. Does NOT retry when bad_prompt suggestion is missing
      mode = "missing-suggestion";
      callCount = 0;
      musicRequests.length = 0;
      const noSuggRes = await session.callTool("m-2", "create_music", {
        title: "No Suggestion",
        style: "Indie pop",
        lyrics: "[Verse 1]\nHello",
      });
      assert.equal(noSuggRes.isError, true);
      assert.match(noSuggRes.text, /content and copyright rules/i);
      assert.equal(musicRequests.length, 1);

      // 3. Does NOT retry on non-bad_prompt 500 server error
      mode = "server-error";
      callCount = 0;
      musicRequests.length = 0;
      const err500 = await session.callTool("m-3", "create_music", {
        title: "Server Outage",
        style: "Indie pop",
        lyrics: "[Verse 1]\nHello",
      });
      assert.equal(err500.isError, true);
      assert.match(err500.text, /temporary server error/i);
      assert.equal(musicRequests.length, 1);

      // 4. Does NOT attempt a 3rd request when retry also fails
      mode = "retry-also-fails";
      callCount = 0;
      musicRequests.length = 0;
      const retryFail = await session.callTool("m-4", "create_music", {
        title: "Double Reject",
        style: "Indie pop",
        lyrics: "[Verse 1]\nHello",
      });
      assert.equal(retryFail.isError, true);
      assert.equal(musicRequests.length, 2);

      // 5. Surfaces paid-plan 403 clearly without retrying
      mode = "paid-plan-403";
      callCount = 0;
      musicRequests.length = 0;
      const err403 = await session.callTool("m-5", "create_music", {
        title: "Paid Tier Check",
        style: "Indie pop",
        lyrics: "[Verse 1]\nHello",
      });
      assert.equal(err403.isError, true);
      assert.match(err403.text, /paid ElevenLabs plan/i);
      assert.equal(musicRequests.length, 1);

      // 6. Instrumental mode passes force_instrumental + music_length_ms
      mode = "instrumental";
      callCount = 0;
      musicRequests.length = 0;
      const instRes = await session.callTool("m-6", "create_music", {
        title: "Focus Lo-Fi",
        style: "Calm lo-fi electric piano with soft vinyl warmth, 80 BPM.",
        instrumental: true,
        duration_seconds: 60,
      });
      assert.equal(instRes.isError, false, instRes.text);
      assert.equal(musicRequests.length, 1);
      assert.equal(musicRequests[0]!.body.force_instrumental, true);
      assert.equal(musicRequests[0]!.body.music_length_ms, 60_000);
      const instArt = state.artifacts.find((a) => a.title === "Focus Lo-Fi");
      if (instArt) createdIds.push(instArt.id);
    } finally {
      session.stop();
    }
  });
});
