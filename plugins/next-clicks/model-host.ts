// Downloads Beveridge, and keeps it loaded while there are screens to rank.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pinnedSize } from "../../server/models/pinned.mjs";
import { DATA_DIR } from "../../server/store/data-dir.ts";
import { scrubLogMessage } from "../../server/store/private.ts";
import { plainWorkerError, WorkerHost } from "../../server/workers/host.ts";
import { BEVERIDGE_MODEL } from "../../server/next-clicks/beveridge.mjs";
import type { NextClicksStatus } from "./status.ts";

const MODELS_DIR = join(DATA_DIR, "models");
type Stage = NextClicksStatus["model"]["stage"];

let stage: Stage = "missing";
let progress = 0;
let failure: string | undefined;
let preparing: Promise<void> | null = null;
/** Turned off or removed while it was being prepared, which isn't a failure. */
let stopped = false;

const host = new WorkerHost({
  tag: "next-clicks",
  label: "next-click model",
  scriptPath: fileURLToPath(new URL("../../server/next-clicks/worker.mjs", import.meta.url)),
  modelsDir: MODELS_DIR,
  modelIds: [BEVERIDGE_MODEL],
  markerFile: join(MODELS_DIR, "next-clicks-ready.json"),
  configKey: BEVERIDGE_MODEL,
  downloadMb: pinnedSize(BEVERIDGE_MODEL) / 1_000_000,
  idleMs: 10 * 60_000,
  onStopped: () => {
    if (stage === "ready") stage = "missing";
  },
});

export const modelOnDisk = () => host.onDisk();
export const modelReady = () => stage === "ready" && host.running;

export function modelStatus(): NextClicksStatus["model"] {
  return {
    stage: stage === "missing" && host.onDisk() ? "idle" : stage, progress,
    mb: Math.round(pinnedSize(BEVERIDGE_MODEL) / 1_000_000), error: failure,
  };
}

/** Downloads the model if it is missing, then loads it. Concurrent calls share one run. */
export function prepareModel(): Promise<void> {
  if (modelReady()) return Promise.resolve();
  if (preparing) return preparing;
  const offline = host.onDisk();
  stage = offline ? "loading" : "downloading";
  progress = 0;
  failure = undefined;
  stopped = false;
  preparing = (async () => {
    try {
      await host.prepare({}, {
        offline,
        onProgress: part => { progress = part; },
        onLoaded: () => { stage = "loading"; },
      });
      stage = "ready";
    } catch (err) {
      if (stopped) return;
      failure = plainWorkerError("Next-click hints", "model", err);
      console.warn("[next-clicks]", scrubLogMessage(err));
      host.stop();
      stage = "error";
    } finally {
      preparing = null;
    }
  })();
  return preparing;
}

export async function rankWithModel(state: string, options: { name: string; kind: string }[]): Promise<number[]> {
  host.touch();
  return await host.call<number[]>("rank", { state, options }, 5_000);
}

export function stopModel(): void {
  stage = "missing";
  failure = undefined;
  stopped = true;
  host.stop();
}

export async function removeModel(): Promise<void> {
  stopModel();
  await preparing;
  host.removeModels();
}
