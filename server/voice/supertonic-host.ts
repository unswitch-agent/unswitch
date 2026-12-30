// Supertonic's own worker: it speaks French, German, Italian and Spanish. It is separate from the shared voice worker, so its
// models are only downloaded, and only take memory, for people who use one of these languages.

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "../../shared/brand.ts";
import type { VoiceStage } from "../../shared/voice.ts";
import { DATA_DIR } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { plainWorkerError, WorkerHost } from "../workers/host.ts";
import { pinnedSize } from "../models/pinned.mjs";
import { SUPERTONIC_CONFIG_KEY, SUPERTONIC_MARKER_FILE, SUPERTONIC_MODEL } from "./config.mjs";

export interface PartStatus {
  stage: VoiceStage;
  progress: number;
  onDisk: boolean;
  /** What is still to download, or what the running download fetches. */
  mb: number;
  error?: string;
}

const MODELS_DIR = join(DATA_DIR, "models");
let stage: VoiceStage = "not-downloaded";
let progress = 0;
let failure: string | undefined;
let downloadMb = 0;
let preparing: Promise<void> | null = null;

export const host = new WorkerHost({
  tag: "voice",
  label: "voice engine",
  scriptPath: fileURLToPath(new URL("./supertonic-worker.mjs", import.meta.url)),
  modelsDir: MODELS_DIR,
  modelIds: [SUPERTONIC_MODEL],
  markerFile: join(MODELS_DIR, SUPERTONIC_MARKER_FILE),
  configKey: SUPERTONIC_CONFIG_KEY,
  downloadMb: pinnedSize(SUPERTONIC_MODEL) / 1_000_000,
  idleMs: Number(process.env[envName("VOICE_IDLE_MS")]) || 10 * 60_000,
  onStopped: () => {
    if (stage === "ready") stage = "not-downloaded";
  },
});

export function status(): PartStatus {
  const onDisk = host.onDisk();
  const current = stage === "not-downloaded" && onDisk ? "idle" : stage;
  return { stage: current, progress, onDisk, mb: current === "downloading" ? downloadMb : onDisk ? 0 : host.missingMb(), error: failure };
}

/** Downloads the voice if it is missing, then loads it. Concurrent calls share one run. */
export function prepare(): Promise<void> {
  if (stage === "ready" && host.running) {
    host.touch();
    return Promise.resolve();
  }
  if (preparing) return preparing;
  const offline = host.onDisk();
  downloadMb = offline ? 0 : host.missingMb();
  stage = offline ? "loading" : "downloading";
  progress = 0;
  failure = undefined;
  preparing = host
    .prepare({ model: SUPERTONIC_MODEL }, {
      offline,
      ...(offline ? { timeoutMs: 60_000 } : {}),
      onProgress: (p) => {
        progress = p;
      },
      onLoaded: () => {
        stage = "loading";
        progress = 0.9;
      },
    })
    .then(() => {
      stage = "ready";
      progress = 1;
    })
    .catch((err) => {
      failure = plainWorkerError("Voice", "voice models", err);
      console.warn("[voice]", scrubLogMessage(err));
      host.stop();
      stage = "error";
    })
    .finally(() => {
      preparing = null;
    });
  return preparing;
}
