// Speaks French, German, Italian and Spanish with Supertonic 3, offline in a process of its own.

import { ensureModel } from "../models/pinned.mjs";
import { installOfflineFence, sendToHost, serveWorker } from "../workers/runtime.mjs";
import { SupertonicTTS } from "./supertonic.mjs";

const config = JSON.parse(process.argv[2]);
installOfflineFence("voice engine");
const { InferenceSession, Tensor } = await import("onnxruntime-node");

let speaker = null;

serveWorker({
  async prepare() {
    if (speaker) return;
    await ensureModel(config.cacheDir, config.model, { allowDownload: false });
    speaker = await SupertonicTTS.load(config.cacheDir, { InferenceSession, Tensor });
    sendToHost({ type: "loaded" });
    // The first sentence is slower, so it is one that nobody waits for.
    await speaker.generate("Oui.", "fr_f1");
  },
  async speak({ text, voice }, { signal } = {}) {
    if (!speaker) throw new Error("Voice is not ready yet.");
    return speaker.generate(text, voice, signal);
  },
});
