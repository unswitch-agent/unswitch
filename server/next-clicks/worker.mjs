// Ranks controls with Beveridge, offline in a process of its own, for the experiment in plugins/next-clicks.
// It is here because the sandbox of the model workers can read server/, and not plugins/.

import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { ensureModel } from "../models/pinned.mjs";
import { installOfflineFence, lockTransformersEnv, sendToHost, serveWorker } from "../workers/runtime.mjs";
import { Beveridge, BEVERIDGE_MODEL } from "./beveridge.mjs";

const { cacheDir } = JSON.parse(process.argv[2]);
installOfflineFence("next-click model");
const { InferenceSession, Tensor } = await import("onnxruntime-node");
const { PreTrainedTokenizer, env } = await import("@huggingface/transformers");
const { readFile } = await import("node:fs/promises");
lockTransformersEnv(env, cacheDir);

let model = null;

serveWorker({
  async prepare() {
    if (model) return;
    await ensureModel(cacheDir, BEVERIDGE_MODEL, { allowDownload: false });
    const dir = join(cacheDir, BEVERIDGE_MODEL), json = async name => JSON.parse(await readFile(join(dir, "encoder", name), "utf8"));
    const tokenizer = new PreTrainedTokenizer(await json("tokenizer.json"), await json("tokenizer_config.json"));
    const graph = gunzipSync(await readFile(new URL("./beveridge.onnx.gz", import.meta.url)));
    const session = await InferenceSession.create(graph, {
      enableCpuMemArena: false, enableMemPattern: false, extra: { session: { model_external_initializers_file_folder_path: dir } },
    });
    model = new Beveridge(session, text => tokenizer.encode(text, { add_special_tokens: false }), Tensor);
    sendToHost({ type: "loaded" });
  },
  async rank({ state, options }) {
    if (!model) throw new Error("The model is not ready yet.");
    return model.rank(state, options);
  },
});
