// Shared child-process host for OS-sandboxed local-model workers (voice, semantic memory search).
//
// The runtime streams pinned model assets through the outside Vault Broker (`models.openPinned` /
// `models.readPinned`), verifies every file's SHA-256 into the local cache, and then asks the broker
// to start offline OS-sandboxed inference workers that re-validate each file before loading it.

import { ensureModel } from "../models/pinned.mjs";
import { openPinnedDownload } from "../models/download-client.ts";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PINNED, pinnedSize } from "../models/pinned.mjs";
import { type BrokerChildHandle, getBrokerClient } from "../broker/client.ts";
import { attachJsonLineReader } from "./framing.mjs";
import { privateDir, scrubLogMessage, writePrivate } from "../store/private.ts";
import { decodeWorkerFrame as decodeWorkerFrameRaw, encodeWorkerFrame, MAX_WORKER_FRAME_BYTES } from "./worker-frame.mjs";

function decodeWorkerFrame(line: string): Record<string, unknown> | null {
  try {
    const parsed = decodeWorkerFrameRaw(line);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface WorkerHostOptions {
  /** Short log/error label, e.g. "voice" or "memory". */
  tag: string;
  /** Human-readable worker name for error messages, e.g. "voice engine". */
  label: string;
  /** Absolute path to the `.mjs` worker script. */
  scriptPath: string;
  /** Folder where pinned model files are cached. */
  modelsDir: string;
  modelIds: readonly string[];
  /** Optional read-only directory of pre-bundled models shipped inside an installer package. */
  bundledModelsDir?: string;
  /** Extra writable directories needed by the worker (e.g. `<DATA_DIR>/memory-index`). */
  extraWriteDirs?: string[];
  /** JSON marker recording which model config is verified on disk. */
  markerFile: string;
  /** Cache key written to the marker file. */
  configKey: string;
  /** Estimated one-time download size in MB, used for overall progress. */
  downloadMb: number;
  /** Unload worker after this many idle milliseconds. */
  idleMs: number;
  /** Called when the worker exits unexpectedly or on idle timeout. */
  onStopped?: () => void;
}

export interface PrepareCallbacks {
  onProgress?: (progress: number) => void;
  onLoaded?: () => void;
}

export class WorkerHost {
  private child: BrokerChildHandle | null = null;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private idleTimer: NodeJS.Timeout | null = null;
  private onProgressMsg: ((file: string, loaded: number) => void) | null = null;
  private onLoadedMsg: (() => void) | null = null;
  private workerGeneration = 0;
  private busyPreparing = false;
  private downloadAbort?: AbortController;

  constructor(private readonly opts: WorkerHostOptions) {
    process.on("exit", () => this.stop());
  }

  get running(): boolean {
    return this.child !== null;
  }

  private markerMatches(file: string, expectedKey = this.opts.configKey): boolean {
    try {
      return existsSync(file) && (JSON.parse(readFileSync(file, "utf8")) as { config?: string }).config === expectedKey;
    } catch {
      return false;
    }
  }

  /** True when the expected model config is pre-bundled read-only inside the app package. */
  hasBundledModels(expectedKey = this.opts.configKey): boolean {
    if (!this.opts.bundledModelsDir) return false;
    return this.markerMatches(join(this.opts.bundledModelsDir, basename(this.opts.markerFile)), expectedKey);
  }

  /** True when a specific marker config (e.g. bundled Whisper-only) is present in user cache or app bundle. */
  hasMarkerForConfig(expectedKey: string): boolean {
    return this.markerMatches(this.opts.markerFile, expectedKey) || this.hasBundledModels(expectedKey);
  }

  /** Resolves the directory containing a verified marker for `expectedKey`, preferring the read-only bundle. */
  cacheTargetForConfig(expectedKey: string): { dir: string; bundled: boolean } | null {
    if (this.hasBundledModels(expectedKey) && this.opts.bundledModelsDir) {
      return { dir: this.opts.bundledModelsDir, bundled: true };
    }
    if (this.markerMatches(this.opts.markerFile, expectedKey)) {
      return { dir: this.opts.modelsDir, bundled: false };
    }
    return null;
  }

  /** True when the expected model config has been downloaded or bundled and verified on disk. */
  onDisk(): boolean {
    return this.markerMatches(this.opts.markerFile) || this.hasBundledModels();
  }

  private resolveCacheTarget(): { dir: string; bundled: boolean } {
    if (this.hasBundledModels() && this.opts.bundledModelsDir) {
      return { dir: this.opts.bundledModelsDir, bundled: true };
    }
    return { dir: this.opts.modelsDir, bundled: false };
  }

  /** Megabytes of pinned files that are not on this computer yet. After an update, often only one new model. */
  missingMb(modelIds = this.opts.modelIds): number {
    let bytes = 0;
    for (const id of modelIds) {
      for (const [name, want] of Object.entries((PINNED as Record<string, { files: Record<string, { size: number }> }>)[id]?.files ?? {})) {
        const here = [this.opts.modelsDir, this.opts.bundledModelsDir].some((dir) => dir && statSync(join(dir, id, name), { throwIfNoEntry: false })?.size === want.size);
        if (!here) bytes += want.size;
      }
    }
    return Math.ceil(bytes / 1_000_000);
  }

  clearMarker(): void {
    rmSync(this.opts.markerFile, { force: true });
  }

  /** Stops the worker and deletes its downloaded models. */
  removeModels(): void {
    this.stop();
    this.clearMarker();
    for (const id of this.opts.modelIds) rmSync(join(this.opts.modelsDir, id), { recursive: true, force: true });
  }

  markOnDisk(configKey = this.opts.configKey): void {
    privateDir(this.opts.modelsDir);
    writePrivate(this.opts.markerFile, JSON.stringify({ config: configKey, at: new Date().toISOString() }));
  }

  private rejectAllPending(message: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.pending.clear();
  }

  private async spawnWorker(
    config: Record<string, unknown>,
    cacheDir: string,
    bundled: boolean,
  ): Promise<BrokerChildHandle> {
    const generation = this.workerGeneration;
    if (!bundled) privateDir(cacheDir);
    const extraWriteDirs = this.opts.extraWriteDirs;
    for (const dir of extraWriteDirs ?? []) privateDir(dir);

    const payload = JSON.stringify({ ...config, cacheDir });

    const worker = await getBrokerClient().spawnSandboxed({
      kind: "ml-worker",
      workerPath: this.opts.scriptPath,
      configJson: payload,
      cacheDir,
      ...(extraWriteDirs?.length ? { extraWriteDirs } : {}),
    });

    if (generation !== this.workerGeneration) {
      worker.kill("SIGKILL");
      throw new Error("The worker was stopped during startup.");
    }
    let lastWords = "";
    worker.stderr?.on("data", (chunk) => {
      lastWords = (lastWords + String(chunk)).slice(-600);
    });
    worker.stdin?.on("error", () => undefined);

    if (worker.stdout) {
      attachJsonLineReader(
        worker.stdout,
        (line) => {
          const message = decodeWorkerFrame(line);
          if (!message) return;
          if (message.type === "progress") {
            this.onProgressMsg?.(String(message.file ?? ""), Number(message.loaded ?? 0));
            return;
          }
          if (message.type === "loaded") {
            this.onLoadedMsg?.();
            return;
          }
          const id = typeof message.id === "number" ? message.id : undefined;
          const entry = id === undefined ? undefined : this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id!);
          clearTimeout(entry.timer);
          if (message.ok) entry.resolve(message.result);
          else entry.reject(new Error(String(message.error ?? `The ${this.opts.label} reported a problem.`)));
        },
        {
          maxFrameBytes: MAX_WORKER_FRAME_BYTES,
          onOverflow: () => {
            this.rejectAllPending(`The ${this.opts.label} sent an oversized response and was restarted.`);
            this.stop();
          },
        },
      );
    }

    const ended = () => {
      if (this.child !== worker) return;
      this.child = null;
      const said = lastWords
        .split("\n")
        .filter((line) => line.trim() && !/content-length/i.test(line))
        .pop();
      if (said) console.warn(`[${this.opts.tag}] the ${this.opts.label} stopped:`, scrubLogMessage(said));
      this.rejectAllPending(`The ${this.opts.label} stopped.`);
      this.opts.onStopped?.();
    };
    const events = worker as NodeJS.EventEmitter;
    events.on("exit", ended);
    events.on("error", ended);
    return worker;
  }

  /** Sends one RPC operation to the running worker process. */
  call<T>(op: string, args: object, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error("Cancelled"));
    const worker = this.child;
    if (!worker?.stdin || worker.stdin.destroyed) return Promise.reject(new Error(`The ${this.opts.label} is not running.`));
    const id = ++this.seq;
    const sendCancel = () => {
      try {
        if (worker.stdin && !worker.stdin.destroyed) worker.stdin.write(encodeWorkerFrame({ cancel: id }));
      } catch {
        // Worker already stopped.
      }
    };
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        sendCancel();
        finish(() => reject(new Error("Cancelled")));
      };
      const entry: Pending = {
        resolve: (v: unknown) => finish(() => resolve(v as T)),
        reject: (err: Error) => finish(() => reject(err)),
      };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          sendCancel();
          finish(() => reject(new Error("That took too long and was stopped.")));
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, entry);
      worker.stdin!.write(encodeWorkerFrame({ id, op, args }), (err) => {
        if (!err) return;
        finish(() => reject(new Error(`The ${this.opts.label} could not be reached.`)));
      });
    });
  }

  /** Verifies the pinned model cache before starting an offline worker. */
  async prepare(
    config: Record<string, unknown>,
    options: { offline: boolean; timeoutMs?: number; overrideTarget?: { dir: string; bundled: boolean }; /** Only some of the models, and the marker for just those. */ part?: { modelIds: readonly string[]; configKey: string } } & PrepareCallbacks,
  ): Promise<void> {
    const { modelIds, configKey } = options.part ?? this.opts;
    this.busyPreparing = true;
    const totalMb = options.part ? modelIds.reduce((sum, id) => sum + pinnedSize(id), 0) / 1_000_000 : this.opts.downloadMb;
    const files = new Map<string, number>();
    this.onProgressMsg = (file, loaded) => {
      if (options.offline) return;
      files.set(file, loaded);
      let total = 0;
      for (const bytes of files.values()) total += bytes;
      options.onProgress?.(Math.min(0.99, total / (totalMb * 1_000_000)));
    };
    this.onLoadedMsg = () => options.onLoaded?.();

    const target = options.overrideTarget ?? this.resolveCacheTarget();
    const needsDownload = !options.offline && !target.bundled;
    // Keep any already-running worker alive while downloading new assets (e.g. Whisper stays usable during Kokoro download).
    let swapped = !needsDownload;
    if (!needsDownload) this.stop();
    let generation = this.workerGeneration;
    try {
      if (needsDownload) {
        privateDir(target.dir);
        let totalPinnedBytes = 0;
        // Seed any already-bundled pinned model files (e.g. pre-bundled Whisper in the Mac app) before downloading.
        for (const id of modelIds) {
          const entry = (PINNED as Record<string, { files: Record<string, { size: number }> }>)[id];
          if (!entry) continue;
          for (const [name, want] of Object.entries(entry.files)) {
            totalPinnedBytes += want.size;
            if (!this.opts.bundledModelsDir || this.opts.bundledModelsDir === target.dir) continue;
            const src = join(this.opts.bundledModelsDir, id, name);
            const dst = join(target.dir, id, name);
            if (existsSync(dst) || !existsSync(src)) continue;
            try {
              if (statSync(src).size !== want.size) continue;
              mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
              copyFileSync(src, dst);
            } catch {
              // Fall back to verified download below.
            }
          }
        }
        const controller = new AbortController();
        this.downloadAbort = controller;
        // Scale download budget by total pinned model bytes (~250 KB/s floor, minimum 10 min) so 1+ GB models complete on slower links.
        const scaledTimeoutMs = Math.max(10 * 60_000, Math.ceil(totalPinnedBytes / 250_000) * 1000);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? scaledTimeoutMs)]);
        for (const id of modelIds) {
          await ensureModel(target.dir, id, { allowDownload: true, signal, openFile: openPinnedDownload, onProgress: this.onProgressMsg ?? undefined });
        }
        signal.throwIfAborted();
        if (generation !== this.workerGeneration) throw new Error("The worker was stopped during preparation.");
        this.markOnDisk(configKey);
        this.downloadAbort = undefined;
        // Now swap out any previous worker process before starting the upgraded worker.
        swapped = true;
        this.stop();
        this.busyPreparing = true;
        this.onLoadedMsg = () => options.onLoaded?.();
        generation = this.workerGeneration;
      }
      if (generation !== this.workerGeneration) throw new Error("The worker was stopped during preparation.");
      const worker = await this.spawnWorker(config, target.dir, target.bundled);
      if (generation !== this.workerGeneration) {
        worker.kill("SIGKILL");
        throw new Error("The worker was stopped during preparation.");
      }
      this.child = worker;
      await this.call<null>("prepare", {}, Math.min(options.timeoutMs ?? 60_000, 60_000));
      if (!target.bundled && !options.overrideTarget && !this.hasMarkerForConfig(configKey)) this.markOnDisk(configKey);
      this.touch();
    } catch (err) {
      if (generation === this.workerGeneration) {
        if (swapped) this.stop();
        else {
          this.downloadAbort = undefined;
          this.busyPreparing = false;
          this.onProgressMsg = null;
          this.onLoadedMsg = null;
        }
        if (!target.bundled && !options.overrideTarget && options.offline && /not found locally|model file/i.test(err instanceof Error ? err.message : String(err))) {
          this.clearMarker();
        }
      }
      throw err;
    } finally {
      if (generation === this.workerGeneration) {
        this.busyPreparing = false;
        this.onProgressMsg = null;
        this.onLoadedMsg = null;
      }
    }
  }

  touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.busyPreparing || this.pending.size) return this.touch();
      this.stop();
      this.opts.onStopped?.();
    }, this.opts.idleMs);
    this.idleTimer.unref();
  }

  stop(): void {
    this.workerGeneration++;
    this.busyPreparing = false;
    this.onProgressMsg = null;
    this.onLoadedMsg = null;
    this.downloadAbort?.abort();
    this.downloadAbort = undefined;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const worker = this.child;
    this.child = null;
    this.rejectAllPending(`The ${this.opts.label} stopped.`);
    // Ended abruptly on purpose: ONNX runtime prints a harmless crash line on graceful exit.
    worker?.kill("SIGKILL");
  }
}

/** Translates low-level download/worker errors into plain language. */
export function plainWorkerError(subject: string, modelNoun: string, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/stalled|ENOTFOUND|EAI_AGAIN|ECONN|fetch failed|network|getaddrinfo|socket|timed? ?out|Unauthorized access to file/i.test(text)) {
    return `The ${modelNoun} could not be downloaded. Check your internet connection and try again.`;
  }
  if (/not found locally/i.test(text)) return `The ${modelNoun} is missing from this computer. Try again to download it.`;
  if (/ENOSPC/i.test(text)) return `There is not enough free disk space for the ${modelNoun}.`;
  if (/stopped|could not be reached|not running/i.test(text)) return `${subject} stopped while starting. Try again.`;
  return `${subject} could not be started: ${(text.split("\n")[0] ?? text).slice(0, 200)}`;
}
