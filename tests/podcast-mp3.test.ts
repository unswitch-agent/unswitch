import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { waitsForApproval } from "./helpers/wait-for-approval.ts";
import { saveLocalPodcastAudio } from "../plugins/podcast/local.ts";
import { BrokerComposio } from "../server/broker/composio.ts";
import type { callComposioTool } from "../server/connectors/composio/client.ts";
import { fileTransfer } from "../server/connectors/composio/files.ts";
import { RunSession } from "../server/engine/session.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { removeAudio, writeAudioFile } from "../server/store/audio.ts";
import { resolveEmailAttachments } from "../server/store/chat-files.ts";
import { LOCAL_USER, newId, user } from "../server/store/db.ts";
import { convertWavToMp3, encodeMp3, encodeMp3Async, MP3_DEFAULT_KBPS } from "../server/voice/mp3.ts";
import { encodeWav } from "../server/voice/wav.ts";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../shared/connector-files.ts";
import type { Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

function sineTone(seconds: number, sampleRate = 24_000, freq = 440): Float32Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.4 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return samples;
}

describe("local podcast MP3 encoding and legacy WAV attachment fallback", () => {
  it("encodes 24 kHz mono speech deterministically to compact MP3 frames", async () => {
    const samples = sineTone(2, 24_000);
    const wav = encodeWav(samples, 24_000);
    const mp3Sync = encodeMp3(samples, 24_000);
    const mp3Async = await encodeMp3Async(samples, 24_000);
    const mp3FromWav = convertWavToMp3(wav);

    // Valid MPEG-2 Layer III frame sync (0xFF 0xF3) and identical deterministic output.
    assert.equal(mp3Sync[0], 0xff);
    assert.equal(mp3Sync[1] & 0xf0, 0xf0);
    assert.deepEqual(mp3Async, mp3Sync);
    assert.deepEqual(mp3FromWav, mp3Sync);

    // 96 kbps mono MP3 is roughly 4x smaller than 24 kHz 16-bit PCM WAV.
    assert.ok(mp3Sync.length < wav.length / 3, `expected MP3 (${mp3Sync.length}) to be much smaller than WAV (${wav.length})`);

    // Non-standard sample rates and non-finite samples encode cleanly without throwing.
    const oddSamples = sineTone(0.5, 12_345);
    oddSamples[0] = Number.NaN;
    oddSamples[1] = 2.5;
    oddSamples[2] = -2.5;
    const oddMp3 = encodeMp3(oddSamples, 12_345, MP3_DEFAULT_KBPS);
    assert.equal(oddMp3[0], 0xff);
    assert.ok(oddMp3.length > 1000);

    // AbortSignal stops async encoding immediately.
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => encodeMp3Async(samples, 24_000, { signal: ac.signal }), /stopped/i);
  });

  it("saves local podcast recordings directly as MP3 artifacts", async () => {
    const id = newId("art");
    try {
      const samples = sineTone(1.5, 24_000);
      const rec = await saveLocalPodcastAudio(id, samples, 24_000);
      assert.equal(rec.format, "mp3");
      assert.ok(rec.file.endsWith(".mp3"));
      assert.equal(existsSync(rec.file), true);
      assert.equal(rec.bytes, readFileSync(rec.file).length);
      assert.ok(Math.abs(rec.seconds - 1.5) < 0.001);
    } finally {
      removeAudio(id);
    }
  });

  it("auto-converts oversized legacy WAV podcasts to MP3 for email while preserving TOCTOU checks", async () => {
    const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
    const wavId = newId("art");
    const badWavId = newId("art");
    const wavBytes = encodeWav(sineTone(2, 24_000), 24_000); // ~96 KiB WAV -> ~24 KiB MP3
    const badWavBytes = Buffer.alloc(60_000, 0x41); // invalid RIFF header
    writeAudioFile(wavId, "wav", wavBytes);
    writeAudioFile(badWavId, "wav", badWavBytes);
    const state = user(LOCAL_USER);
    state.artifacts.unshift(
      {
        id: wavId,
        chatId: chat.id,
        projectId: null,
        kind: "audio",
        title: "Daily Briefing.wav",
        createdAt: Date.now(),
        audio: {
          seconds: 2,
          bytes: wavBytes.length,
          format: "wav",
          voice: "local",
          transcript: [{ speaker: "Alex", text: "Here is today's briefing." }],
        },
      },
      {
        id: badWavId,
        chatId: chat.id,
        projectId: null,
        kind: "audio",
        title: "Corrupt Audio",
        createdAt: Date.now(),
        audio: {
          seconds: 2,
          bytes: badWavBytes.length,
          format: "wav",
          voice: "local",
          transcript: [{ speaker: "Alex", text: "Corrupt file." }],
        },
      },
    );

    try {
      // Under the limit: stays WAV with original bytes.
      const underLimit = resolveEmailAttachments(LOCAL_USER, chat.id, [wavId], "en", wavBytes.length + 1024);
      assert.equal(underLimit[0].name, "Daily Briefing.wav");
      assert.equal(underLimit[0].mimetype, "audio/wav");
      assert.equal(underLimit[0].bytes, wavBytes.length);

      // Over the limit: converts deterministically to MP3 and keeps inspectable transcript.
      const converted = resolveEmailAttachments(LOCAL_USER, chat.id, [wavId], "en", 50_000);
      assert.equal(converted[0].name, "Daily Briefing.mp3");
      assert.equal(converted[0].mimetype, "audio/mpeg");
      assert.ok(converted[0].bytes < 50_000);
      assert.match(converted[0].inspectableText ?? "", /today's briefing/);
      const mp3Bytes = converted[0].readBytes();
      assert.equal(mp3Bytes[0], 0xff);
      assert.equal(createHash("sha256").update(mp3Bytes).digest("hex"), converted[0].sha256);

      // Re-resolving hits identical SHA-256; tampering on disk fails closed.
      const convertedAgain = resolveEmailAttachments(LOCAL_USER, chat.id, [wavId], "en", 50_000);
      assert.equal(convertedAgain[0].sha256, converted[0].sha256);
      writeAudioFile(wavId, "wav", encodeWav(sineTone(2, 24_000, 660), 24_000));
      assert.throws(() => converted[0].readBytes(), /attachment changed/i);

      // Malformed oversized WAV falls back cleanly without crashing so caller enforces size cap.
      const corrupt = resolveEmailAttachments(LOCAL_USER, chat.id, [badWavId], "en", 50_000);
      assert.equal(corrupt[0].mimetype, "audio/wav");
      assert.equal(corrupt[0].bytes, badWavBytes.length);
    } finally {
      await artifactRoutes.request(`/artifacts/${wavId}`, { method: "DELETE" });
      await artifactRoutes.request(`/artifacts/${badWavId}`, { method: "DELETE" });
      await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
    }
  });

  it("delivers an existing > 20 MiB legacy WAV podcast via Gmail after auto-converting to MP3", async (t) => {
    const state = user(LOCAL_USER);
    const conn = state.connections.find(c => c.app === "gmail")!;
    Object.assign(conn, {
      state: "ready",
      access: "ask",
      disclosurePolicy: "trust",
      uninstalled: false,
      disconnected: false,
      accounts: [{ id: "acc_mp3", composioId: "ca_mp3", label: "me@example.test", status: "active", connectedAt: 99 }],
      standing: [],
    });

    const delivered: Record<string, unknown>[] = [];
    const transfer: typeof callComposioTool = async (name, args) => {
      if (name === "COMPOSIO_SEARCH_TOOLS") return { text: "", structured: { data: { session: { id: "mp3_session" } } } };
      if (name === "COMPOSIO_REMOTE_WORKBENCH") {
        const code = String(args.code_to_execute);
        const marker = /USW_[0-9a-f]{32}=/.exec(code);
        return { text: marker ? marker[0] + "mp3-s3-key=END" : "", structured: { successful: true } };
      }
      delivered.push(args);
      return { text: "Sent", structured: { data: { results: [{ tool_slug: "GMAIL_SEND_EMAIL", response: { successful: true } }] } } };
    };
    t.mock.method(BrokerComposio.prototype as unknown as { callProvider: typeof transfer }, "callProvider", transfer);
    const harness = startTestBroker({ providerFetch: (input, init) => globalThis.fetch(input, init) });
    t.after(() => harness.close());

    const chat = await (await chatRoutes.request("/chats", { method: "POST" })).json() as Chat;
    const wavId = newId("art");
    // 7.4 minutes at 24 kHz mono 16-bit PCM = ~20.3 MiB (> 20 MiB Gmail limit), compresses to ~5.1 MiB MP3.
    const legacyWav = encodeWav(new Float32Array(24_000 * 444), 24_000);
    assert.ok(legacyWav.length > MAX_EMAIL_ATTACHMENT_BYTES);
    writeAudioFile(wavId, "wav", legacyWav);
    state.artifacts.unshift({
      id: wavId,
      chatId: chat.id,
      projectId: null,
      kind: "audio",
      title: "Morning Digest",
      createdAt: Date.now(),
      audio: {
        seconds: 444,
        bytes: legacyWav.length,
        format: "wav",
        voice: "local",
        transcript: [{ speaker: "Alex", text: "Good morning!" }],
      },
    });

    const tool = fileTransfer("gmail", transfer, "connected_account_id");
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, [tool]);
    try {
      const pending = session.callTool("oversized-wav", tool.name, {
        file_id: wavId,
        to: ["me@example.test"],
        subject: "Morning Digest",
        body: "Podcast attached.",
      }, AbortSignal.timeout(15_000));
      assert.ok(await waitsForApproval(session, pending), "Gmail approval is required before delivery");
      const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
      assert.ok(card && card.type === "approval", "oversized legacy WAV should convert to MP3 and present approval card");
      const details = JSON.parse(card.details!) as { attachments: { name: string; mimetype: string; bytes: number }[] };
      assert.equal(details.attachments[0].name, "Morning Digest.mp3");
      assert.equal(details.attachments[0].mimetype, "audio/mpeg");
      assert.ok(details.attachments[0].bytes < MAX_EMAIL_ATTACHMENT_BYTES);

      assert.equal(session.decide({ partId: card.id, decision: "approve", via: "click" }), true);
      const res = await pending;
      assert.equal(res.isError, false, res.text);
      assert.equal(delivered.length, 1);
      const stepArgs = (delivered[0].tools as { arguments: { attachment: unknown } }[])[0].arguments;
      assert.deepEqual(stepArgs.attachment, { name: "Morning Digest.mp3", mimetype: "audio/mpeg", s3key: "mp3-s3-key" });
    } finally {
      session.stop();
      await artifactRoutes.request(`/artifacts/${wavId}`, { method: "DELETE" });
      await chatRoutes.request(`/chats/${chat.id}`, { method: "DELETE" });
    }
  });
});
