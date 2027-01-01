// The models Unswitch downloads, pinned.
//
// Voice and search by meaning run on models fetched once from Hugging Face. A model file is code
// in all but name: it is loaded and run on this computer. So each file is fixed here to one exact
// version, by the hash of its contents. A file is used only if it matches; a download comes only
// from the pinned version of the pinned repository, and is thrown away if it does not match. If
// the repository is changed or taken over later, nothing new reaches this computer.
//
// Verify the new revision, sizes and hashes before updating a pin. The chat catalog shares
// local-model-pins.json with the broker. Voice and search pins are declared below.

import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import localModelPins from "../../shared/local-model-pins.json" with { type: "json" };

export const PINNED = {
  ...Object.fromEntries(Object.values(localModelPins).map(({ repo, revision, filename, size, sha256 }) => [
    repo, { revision, files: { [filename]: { size, sha256 } } },
  ])),
  "onnx-community/whisper-base": {
    revision: "27a07b4b52b3a4c5886134bb4320e93e1a4bbc7c",
    files: {
      "config.json": { size: 2243, sha256: "f4d0608f7d918166da7edb3e188de5ef1bfe70d9802e785d271fd88111e9cf4b" },
      "generation_config.json": { size: 3832, sha256: "61070cf8de25b1e9256e8e102ded49d8d24a8369ed36ef84fdf21549e68125a0" },
      "onnx/decoder_model_merged_quantized.onnx": { size: 53693315, sha256: "fa3ef9902734ce5ae6f9ef2bdb2ba9a6c4b5785b09f4f420ce036573dc9d090b" },
      "onnx/encoder_model.onnx": { size: 82468078, sha256: "a9f3b752833b49e880dec91ee5b6d936112be7c3ea07c221024ba493439f46fe" },
      "preprocessor_config.json": { size: 339, sha256: "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d" },
      "tokenizer.json": { size: 2480466, sha256: "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566" },
      "tokenizer_config.json": { size: 282682, sha256: "2e036e4dbacfdeb7242c7d4ec4149f4a16e86026048f94d1637e3a8ee9c6a573" },
    },
  },
  "TelegramMessenger/TinyASR": {
    revision: "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239",
    files: {
      "models/bg-sr-hr-bs-sl-mk.tzf.gz": { size: 36792910, sha256: "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189" },
      "models/en-ru-uk.tzf.gz": { size: 33400935, sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53" },
      "models/fr-de.tzf.gz": { size: 32274593, sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226" },
      "models/silero_vad.onnx.gz": { size: 1936861, sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13" },
    },
  },
  "onnx-community/Kokoro-82M-v1.0-ONNX": {
    revision: "1939ad2a8e416c0acfeecc08a694d14ef25f2231",
    files: {
      "config.json": { size: 44, sha256: "df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f" },
      "onnx/model_quantized.onnx": { size: 92361116, sha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478" },
      "tokenizer.json": { size: 3497, sha256: "77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34" },
      "tokenizer_config.json": { size: 113, sha256: "be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20" },
      "voices/af_bella.bin": { size: 522240, sha256: "f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b" },
      "voices/af_heart.bin": { size: 522240, sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b" },
      "voices/af_nova.bin": { size: 522240, sha256: "18778272caa0d0eebaea251c35fd635f038434f9eee5e691d02a174bd328414f" },
      "voices/af_sarah.bin": { size: 522240, sha256: "4409fbc125afabacc615d94db5398d847006a737b0247d6892b7a9a0007a2f0a" },
      "voices/am_fenrir.bin": { size: 522240, sha256: "c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43" },
      "voices/am_michael.bin": { size: 522240, sha256: "1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1" },
      "voices/am_puck.bin": { size: 522240, sha256: "fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0" },
      "voices/bf_emma.bin": { size: 522240, sha256: "669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73" },
      "voices/bm_george.bin": { size: 522240, sha256: "c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc" },
      "voices/pf_dora.bin": { size: 522240, sha256: "3da7b5b2d91847ebf5646f57631af6ececae3c29a89cd300f06edf9aa6cfe9ee" },
      "voices/pm_alex.bin": { size: 522240, sha256: "0175c753f59c54e7fd5a995bedef0c5ff2fb67e0043dd3dcb2ae74ec2acbeb2a" },
      "voices/pm_santa.bin": { size: 522240, sha256: "8b012db3185778afe2e45a62cbad69db73021774fe68dda634bcc748a982eede" },
    },
  },
  "Supertone/supertonic-3": {
    revision: "3cadd1ee6394adea1bd021217a0e650ede09a323",
    files: {
      "LICENSE": { size: 15007, sha256: "0d944a9110fed9a9602d60e0423a272903e7bd21ab060490774efc77c2275e9f" },
      "onnx/duration_predictor.onnx": { size: 3700147, sha256: "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db" },
      "onnx/text_encoder.onnx": { size: 36416150, sha256: "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff" },
      "onnx/tts.json": { size: 8253, sha256: "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09" },
      "onnx/unicode_indexer.json": { size: 277676, sha256: "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f" },
      "onnx/vector_estimator.onnx": { size: 256534781, sha256: "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c" },
      "onnx/vocoder.onnx": { size: 101424195, sha256: "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba" },
      "voice_styles/F1.json": { size: 292046, sha256: "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2" },
      "voice_styles/M1.json": { size: 291748, sha256: "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b" },
    },
  },
  // Ranks buttons for the next-clicks experiment (plugins/next-clicks).
  "sathiskumarjothi0/Beveridge-Large-C": {
    revision: "7cb0d24cce8572b8803a738c083b2419cdc40a8a",
    files: {
      "encoder/tokenizer.json": { size: 2132967, sha256: "9fd55248d51d33976b324fc11592e28071da7d41e0e9401dfb7082e30574b7b1" },
      "encoder/tokenizer_config.json": { size: 20810, sha256: "3cd2017ff46d0a527e5d39cae39272eccfa1f19bb9f89b05d166aab2e38354e2" },
      "model.safetensors": { size: 1592939676, sha256: "f89e53122b39f0fe17652acc9033c6b3a1fc42b2b9e712d3a678ced82f7f6f44" },
    },
  },
  "Xenova/multilingual-e5-small": {
    revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    files: {
      "config.json": { size: 658, sha256: "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1" },
      "onnx/model_quantized.onnx": { size: 118308185, sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193" },
      "tokenizer.json": { size: 17082730, sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39" },
      "tokenizer_config.json": { size: 443, sha256: "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b" },
      "special_tokens_map.json": { size: 167, sha256: "d05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7" },
    },
  },
};

/** The only places a model file may come from: Hugging Face and the storage hosts it hands downloads to. */
export const DOWNLOAD_HOST = /(^|\.)(huggingface\.co|hf\.co)$/;

/** Megabytes a model takes on disk, for the progress shown while it downloads. */
export function pinnedSize(modelId) {
  const entry = PINNED[modelId];
  return entry ? Object.values(entry.files).reduce((sum, f) => sum + f.size, 0) : 0;
}

function hashOf(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export async function matchesPinnedFile(file, want) {
  try {
    if (statSync(file).size !== want.size) return false;
  } catch {
    return false;
  }
  return (await hashOf(file)) === want.sha256;
}

/** Follows redirects by hand, so every hop is checked: https only, and only the hosts above. */
export async function openPinnedUrl(url, openFile, signal, hops = 0) {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || target.port || !DOWNLOAD_HOST.test(target.hostname)) throw new Error(`A model download was sent to ${target.hostname}, which is not allowed.`);
  const res = openFile ? await openFile(target, signal) : await fetch(target, { redirect: "manual", signal });
  if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
    await res.body?.cancel().catch(() => undefined);
    if (hops >= 5) throw new Error("A model download was redirected too many times.");
    return openPinnedUrl(new URL(res.headers.get("location"), target).href, openFile, signal, hops + 1);
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`A model file could not be downloaded (${res.status}).`);
  }
  return res;
}

async function download(modelId, revision, name, want, file, onProgress, openFile, signal) {
  const parentDir = dirname(file);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  // Sweep stale interrupted .part-* files for this target before starting a fresh download.
  const stalePrefix = `${basename(file)}.part-`;
  try {
    for (const entry of readdirSync(parentDir)) {
      if (entry.startsWith(stalePrefix)) rmSync(join(parentDir, entry), { force: true });
    }
  } catch { /* Best-effort stale cleanup. */ }
  const part = `${file}.part-${process.pid}-${randomBytes(6).toString("hex")}`;
  // Per-chunk 60-second idle timeout instead of a fixed total timeout so large verified models
  // (such as Qwen3.5-4B ~2.7 GB) complete cleanly on slower broadband connections while stalled
  // connections still fail promptly.
  const IDLE_TIMEOUT_MS = 60_000;
  const idleController = new AbortController();
  let idleTimer;
  const bumpIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idleController.abort(new Error("Model download stalled.")), IDLE_TIMEOUT_MS);
  };
  bumpIdle();
  const reqSignal = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal;
  let res;
  try {
    res = await openPinnedUrl(`https://huggingface.co/${modelId}/resolve/${revision}/${name}`, openFile, reqSignal);
  } catch (err) {
    clearTimeout(idleTimer);
    throw err;
  }
  const hash = createHash("sha256");
  const out = createWriteStream(part, { flags: "wx", mode: 0o600 });
  let writeError = null;
  out.on("error", (err) => {
    writeError = err;
  });
  let loaded = 0;
  try {
    for await (const chunk of res.body) {
      bumpIdle();
      if (writeError) throw writeError;
      loaded += chunk.length;
      // More than the pinned size is already the wrong file: stop before it fills the disk.
      if (loaded > want.size) throw new Error("larger than expected");
      hash.update(chunk);
      if (!out.write(chunk)) {
        await new Promise((resolve, reject) => {
          if (writeError) return reject(writeError);
          const onDrain = () => {
            out.off("error", onErr);
            resolve();
          };
          const onErr = (err) => {
            out.off("drain", onDrain);
            reject(err);
          };
          out.once("drain", onDrain);
          out.once("error", onErr);
        });
      }
      onProgress?.(`${modelId}/${name}`, loaded);
    }
    if (writeError) throw writeError;
    await new Promise((resolve, reject) => {
      out.once("error", reject);
      out.end((err) => (err ? reject(err) : resolve()));
    });
    if (loaded !== want.size || hash.digest("hex") !== want.sha256) throw new Error("not the expected contents");
  } catch (err) {
    out.destroy();
    rmSync(part, { force: true });
    if (idleController.signal.aborted) {
      throw new Error("Model download stalled.");
    }
    if (signal?.aborted) {
      throw err instanceof Error ? err : new Error("Model download cancelled.");
    }
    const detail = err instanceof Error ? err.message : String(err);
    if (/stalled|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(detail)) {
      throw err instanceof Error ? err : new Error(detail);
    }
    throw new Error(`The download of ${name} did not match what this version expects (${detail}), so it was not kept.`);
  } finally {
    clearTimeout(idleTimer);
  }
  renameSync(part, file);
}

/**
 * Makes sure every file of a pinned model is in `cacheDir` and is exactly the pinned file.
 * With `allowDownload` off (or when the files are there already) nothing touches the network.
 */
export async function ensureModel(cacheDir, modelId, { allowDownload = false, onProgress, openFile, signal } = {}) {
  const entry = Object.hasOwn(PINNED, modelId) ? PINNED[modelId] : undefined;
  if (!entry) throw new Error(`"${modelId}" is not a model this version of Unswitch knows, so it was not loaded.`);
  for (const [name, want] of Object.entries(entry.files)) {
    signal?.throwIfAborted();
    const file = join(cacheDir, modelId, name);
    if (await matchesPinnedFile(file, want)) {
      onProgress?.(`${modelId}/${name}`, want.size);
      continue;
    }
    if (!allowDownload) {
      throw new Error(existsSync(file) ? `A model file on this computer is not the one Unswitch expects (${name}), so it was not used.` : `A model file is missing (${name}).`);
    }
    await download(modelId, entry.revision, name, want, file, onProgress, openFile, signal);
  }
}
