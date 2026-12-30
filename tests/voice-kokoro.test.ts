import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { PINNED } from "../server/models/pinned.mjs";
import { KOKORO_DTYPE, KOKORO_MODEL, LOCAL_SYNTHESIS, TINYASR_MODEL, VOICE_CONFIG_KEY, VOICE_MODEL_IDS, WHISPER_MODEL } from "../server/voice/config.mjs";
import { normalizeEnglishText, phonemizeEnglish } from "../server/voice/en-g2p.mjs";
import { BORROWED_VOICES, splitSentences } from "../server/voice/kokoro.mjs";
import { getPortuguesePhonemizer, isPortugueseVoice } from "../server/voice/pt-br.mjs";
import { PODCAST_VOICES_BY_LOCALE, VOICES, voiceStatus } from "../server/voice/engine.ts";
import { DEFAULT_ELEVENLABS_VOICE, ELEVENLABS_VOICES } from "../server/voice/elevenlabs.ts";
import { ELEVEN_VOICES } from "../plugins/podcast/elevenlabs.ts";
import { chunks, detectPodcastLocale, HOSTS, hostsForLocale } from "../plugins/podcast/local.ts";

describe("Kokoro-82M Apache-2.0 GPL-free local speech engine", () => {
  it("has zero kokoro-js, phonemizer, espeak, or mailparser dependencies in package.json and lockfile", () => {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
    };
    assert.equal("kokoro-js" in allDeps, false, "kokoro-js must be uninstalled");
    assert.equal("phonemizer" in allDeps, false, "phonemizer (GPL eSpeak NG) must not be installed");
    assert.equal("mailparser" in allDeps, false, "unused mailparser must be uninstalled");
    assert.equal("cmu-pronouncing-dictionary" in allDeps, true, "ISC CMUdict package must be installed for English G2P");

    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")) as { packages?: Record<string, unknown> };
    const lockKeys = Object.keys(lock.packages ?? {});
    for (const forbidden of ["kokoro-js", "phonemizer", "espeak-ng", "mailparser"]) {
      assert.equal(
        lockKeys.some((k) => k.endsWith(`/${forbidden}`) || k === `node_modules/${forbidden}`),
        false,
        `${forbidden} must not appear in package-lock.json`,
      );
    }
  });

  it("pins verified SHA-256 hashes for Whisper and Kokoro-82M ONNX + 18 curated voice embeddings", () => {
    assert.equal(LOCAL_SYNTHESIS, true);
    assert.equal(KOKORO_DTYPE, "q8");
    assert.deepEqual(VOICE_MODEL_IDS, [WHISPER_MODEL, TINYASR_MODEL, KOKORO_MODEL]);
    assert.ok(VOICE_CONFIG_KEY.includes(KOKORO_MODEL));
    assert.equal(Object.keys(PINNED).some((k) => /qwen3-tts/i.test(k)), false, "old Qwen3-TTS pins must be removed");

    const kokoro = PINNED[KOKORO_MODEL as keyof typeof PINNED];
    assert.ok(kokoro, "Kokoro-82M ONNX model must be pinned");
    const voiceFiles = Object.keys(kokoro.files).filter((f) => f.startsWith("voices/") && f.endsWith(".bin"));
    assert.equal(voiceFiles.length, 18, "all 18 curated voice embeddings must be SHA-256 pinned");
    for (const expected of ["voices/af_heart.bin", "voices/am_fenrir.bin", "voices/pf_dora.bin", "voices/pm_alex.bin"]) {
      assert.ok(expected in kokoro.files, `expected ${expected} to be pinned`);
    }
    for (const [name, entry] of Object.entries(kokoro.files)) {
      assert.match(entry.sha256, /^[a-f0-9]{64}$/, `expected 64-hex SHA-256 for ${name}`);
      assert.ok(entry.size > 0, `expected positive size for ${name}`);
    }
  });

  it("phonemizes English (CMUdict) and Brazilian Portuguese (TugaPhone) cleanly without GPL tools", async () => {
    const enIpa = phonemizeEnglish("Hello world! It is 10:30 AM and costs $24.50.");
    assert.ok(enIpa.length > 10, "English G2P must produce non-empty IPA");
    assert.doesNotMatch(enIpa, /[0-9$]/, "numbers and currency should be normalized to spoken words");

    const ptPhonemize = await getPortuguesePhonemizer();
    const ptIpa = ptPhonemize("Bom dia! São 14h30 em São Paulo e custa R$ 12,50.");
    assert.ok(ptIpa.length > 10, "TugaPhone pt-BR G2P must produce non-empty IPA");
    assert.doesNotMatch(ptIpa, /[0-9$]/, "Portuguese numbers, times and currency should be normalized");

    assert.equal(isPortugueseVoice("pf_dora"), true);
    assert.equal(isPortugueseVoice("pm_alex"), true);
    assert.equal(isPortugueseVoice("af_heart"), false);

    const sentences = splitSentences("First sentence. Second sentence! Third one?");
    assert.equal(sentences.length, 3);

    // Long unpunctuated runs must be split cleanly into <= 260-char pieces (both spaced and continuous).
    const longSpaced = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const spacedChunks = splitSentences(longSpaced);
    assert.ok(spacedChunks.length >= 2);
    assert.ok(spacedChunks.every((c) => c.length > 0 && c.length <= 260));
    const longSolid = "a".repeat(600);
    const solidChunks = splitSentences(longSolid);
    assert.equal(solidChunks.length, 3);
    assert.ok(solidChunks.every((c) => c.length > 0 && c.length <= 260));
  });

  it("reads podcast times as AM and PM without inserting pauses between the letters", () => {
    const turn = "We open at seven a.m. and close at 6:30 P.M. Are you coming?";
    const lines = chunks(turn);
    assert.deepEqual(lines, [turn]);
    const sentences = lines.flatMap(splitSentences);
    assert.deepEqual(sentences.map((s) => phonemizeEnglish(s)), [
      phonemizeEnglish("We open at seven AM and close at six thirty PM."),
      phonemizeEnglish("Are you coming?"),
    ]);
    assert.deepEqual(chunks("Seven A. M.?").flatMap(splitSentences), ["Seven A.M.?"]);
  });

  it("keeps punctuation around time markers and leaves the verb am alone", () => {
    assert.equal(normalizeEnglishText("I am up at 7a.m., usually."), "I am up at seven AM, usually.");
    assert.equal(normalizeEnglishText("At 7:05pm or eight p. m.?"), "At seven oh five PM or eight PM?");
    assert.equal(normalizeEnglishText("Seven a.m."), "Seven AM.");
    assert.equal(normalizeEnglishText("From 7:00 am to eight pm."), "From seven AM to eight PM.");
    assert.equal(normalizeEnglishText("At 7:00."), "At seven o'clock.");
  });

  it("exposes locale-filtered Kokoro voices aligned 1:1 with pinned embeddings and matches Podcast hosts", () => {
    const kokoro = PINNED[KOKORO_MODEL as keyof typeof PINNED];
    const pinnedVoiceIds = Object.keys(kokoro.files)
      .filter((f) => f.startsWith("voices/") && f.endsWith(".bin"))
      .map((f) => f.slice("voices/".length, -".bin".length))
      .sort();
    const catalogVoiceIds = VOICES.map((v) => v.id).filter((id) => !(id in BORROWED_VOICES)).sort();
    assert.deepEqual(catalogVoiceIds, pinnedVoiceIds, "VOICES catalog must match SHA-256 pinned Kokoro embeddings 1:1");

    const enStatus = voiceStatus("en");
    const ptStatus = voiceStatus("pt-BR");
    assert.equal(enStatus.provider, "kokoro");
    assert.equal(ptStatus.provider, "kokoro");
    assert.equal(enStatus.voice, "af_heart");
    assert.equal(ptStatus.voice, "pf_dora");

    assert.equal(enStatus.voices.length, 19);
    assert.equal(enStatus.voices[0].locale, "en");
    assert.equal(enStatus.voices[0].id, "af_heart");
    assert.ok(enStatus.voices.filter((v) => v.locale === "en").length >= 6);
    assert.ok(enStatus.voices.every((v) => v.id !== "local-device" && (v.locale ?? "") in PODCAST_VOICES_BY_LOCALE));
    assert.equal(ptStatus.voices[0].locale, "pt-BR");
    assert.equal(ptStatus.voices[0].id, "pf_dora");
    assert.ok(ptStatus.voices.filter((v) => v.locale === "pt-BR").length >= 2);
    assert.ok(ptStatus.voices.every((v) => v.id !== "local-device" && (v.locale ?? "") in PODCAST_VOICES_BY_LOCALE));

    // Standardized podcast host voices (local Kokoro + ElevenLabs) must come from the canonical voice catalogs.
    for (const loc of ["en", "pt-BR", "fr", "it", "es"] as const) {
      const pair = PODCAST_VOICES_BY_LOCALE[loc];
      assert.ok(VOICES.some((v) => v.id === pair.Alex && v.locale === loc), `podcast ${loc} Alex voice must be in the catalog`);
      assert.ok(pinnedVoiceIds.includes(pair.Sam), `podcast ${loc} Sam voice must be pinned`);
      assert.notEqual(pair.Alex, pair.Sam);
    }
    const elevenIds = new Set(ELEVENLABS_VOICES.map((v) => v.id));
    assert.equal(ELEVEN_VOICES.Sam.id, DEFAULT_ELEVENLABS_VOICE);
    assert.ok(elevenIds.has(ELEVEN_VOICES.Alex.id));
    assert.ok(elevenIds.has(ELEVEN_VOICES.Sam.id));
    assert.notEqual(ELEVEN_VOICES.Alex.id, ELEVEN_VOICES.Sam.id);

    assert.notEqual(HOSTS.Alex.voice, HOSTS.Sam.voice);
    assert.equal(hostsForLocale("en").Alex.voice, "am_fenrir");
    assert.equal(hostsForLocale("en").Sam.voice, "af_heart");
    assert.equal(hostsForLocale("pt-BR").Alex.voice, "pm_alex");
    assert.equal(hostsForLocale("pt-BR").Sam.voice, "pf_dora");
    assert.equal(
      detectPodcastLocale([{ speaker: "Alex", text: "Olá pessoal, hoje vamos falar sobre produtividade e tarefas para você." }], "en"),
      "pt-BR",
    );
    for (const [locale, text] of [
      ["fr", "Bonjour à tous, aujourd’hui nous parlons de la réunion et des tâches qui sont prêtes pour vous."],
      ["it", "Ciao a tutti, oggi parliamo della riunione e delle cose che sono pronte per il cliente."],
      ["es", "Hola a todos, hoy hablamos de la reunión y de las tareas que están listas para el cliente."],
    ]) assert.equal(detectPodcastLocale([{ speaker: "Alex", text }], "en"), locale);
    for (const [name, pinned] of Object.entries(BORROWED_VOICES)) {
      assert.ok(VOICES.some((v) => v.id === name) && pinnedVoiceIds.includes(pinned));
    }
    assert.equal(
      detectPodcastLocale([{ speaker: "Alex", text: "Today we are talking about how to plan your week with clarity." }], "pt-BR"),
      "en",
    );
  });
});
