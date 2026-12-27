// Broker-hosted sandboxed local LLM inference manager (llama.cpp `llama-server` over a private Unix socket).

import { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
} from "@earendil-works/pi-ai";
import {
  assessLocalModelFit,
  findLocalLlmSpec,
  type HardwareProfile,
  LOCAL_LLM_CATALOG,
  type LocalLlmModelStatus,
  type LocalLlmSpec,
  type LocalLlmStatus,
} from "../../shared/local-llm.ts";
import { ensureModel } from "../models/pinned.mjs";
import { captureWeightsIdentity, verifyWeightsUnchanged, type WeightsIdentity } from "../models/weights-lock.ts";
import { openModelFile } from "../models/download-adapter.ts";
import { envName } from "../../shared/brand.ts";
import { resolveTrustedExecutable, verifyPackagedBinary } from "../security/sealed-binary.ts";
import { spawnWrapped, wrapLocalLlmCommand } from "../security/process-sandbox.ts";
import { scrubLogMessage, brokerDirectory } from "../store/private.ts";
import { hardwareForRunner, inspectLocalHardware, listRunnerDevices } from "./hardware.ts";
import {
  buildLocalOpenAiPayload,
  LocalLlmRequestError,
  resolveLocalContextSize,
} from "./openai-payload.ts";
import {
  completeLocalStreamWithError,
  createInitialAssistantMessage,
  streamLocalCompletionOverSocket,
} from "./sse-stream.ts";

export {
  LocalLlmRequestError,
  resolveLocalContextSize,
};

const GiB = 1024 ** 3;
const DEFAULT_IDLE_UNLOAD_MS = 15 * 60_000;
const EXTENDED_IDLE_UNLOAD_MS = 30 * 60_000;
const HEALTH_POLL_MS = 35;
const HEALTH_TIMEOUT_MS = 90_000;

/** Uses a longer idle timeout when the machine has generous RAM headroom for the loaded model. */
export function resolveLocalIdleUnloadMs(spec: LocalLlmSpec, hardware: HardwareProfile): number {
  const fit = assessLocalModelFit(spec, hardware, { downloaded: true });
  return fit.compatibility === "recommended" && hardware.totalRamBytes >= spec.recommendedMinRamBytes * 1.5
    ? EXTENDED_IDLE_UNLOAD_MS
    : DEFAULT_IDLE_UNLOAD_MS;
}

export interface LocalLlmTestServerHandle {
  socketPath: string;
  stderrTail?: string[];
  exited?: boolean;
  close?: () => Promise<void> | void;
}

export type LocalLlmTestServerFactory = (
  spec: LocalLlmSpec,
  hardware: HardwareProfile,
  signal: AbortSignal,
) => Promise<LocalLlmTestServerHandle>;

export interface LocalLlmServiceOptions {
  /** Test-only (NODE_ENV=test): local HTTP/Unix-socket server factory standing in for `llama-server`. */
  testServer?: LocalLlmTestServerFactory;
}

interface ActiveServer {
  spec: LocalLlmSpec;
  weightsPath: string;
  weightsIdentity: WeightsIdentity;
  socketPath: string;
  socketDir?: string;
  child?: ChildProcess;
  stderrTail: string[];
  exited: boolean;
  exitError?: Error;
  idleTimer: ReturnType<typeof setTimeout>;
  idleUnloadMs: number;
  testHandle?: LocalLlmTestServerHandle;
}

/** Resolves and validates the bundled `llama-server` binary built by `npm run build:local-llm`. */
export function locateLocalLlmBinary(): { path: string | null; hint?: string } {
  const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const appPath = process.platform === "darwin" ? process.env[envName("APP_PATH")]?.trim() : undefined;
  const sealed = appPath
    ? [path.join(appPath, "Contents", "Resources", "app", "server", "local-llm", "build", exe)]
    : [];
  const candidates = [
    ...sealed,
    fileURLToPath(new URL(`./build/${exe}`, import.meta.url)),
    fileURLToPath(new URL(`./build/bin/${exe}`, import.meta.url)),
    fileURLToPath(new URL(`./build/Release/${exe}`, import.meta.url)),
  ];
  // Keep the configured path so the enclosing app remains identifiable across symlinks.
  const allowedBasenames = new Set([exe]);
  for (const candidate of candidates) {
    if (resolveTrustedExecutable([candidate], { allowedBasenames })) return { path: candidate };
  }
  return {
    path: null,
    hint: "The local AI runner is not available in this build. If running from source, run `npm run build:local-llm`.",
  };
}

function removeSocketDir({ socketDir }: ActiveServer): void {
  if (!socketDir) return;
  try {
    fs.rmSync(socketDir, { recursive: true, force: true });
  } catch {
    // Best-effort socket cleanup.
  }
}

function isWeightsPresentQuick(weightsPath: string, expectedSize: number): boolean {
  return captureWeightsIdentity(weightsPath)?.size === expectedSize;
}

function cacheDirectory(dir: string): string {
  if (process.platform !== "win32") return brokerDirectory(dir);
  try { fs.mkdirSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Untrusted local model directory.");
  return dir;
}

/** Builds CLI flags for `llama-server` with safe context sizing, tuned GPU batching, KV quantization, and prompt cache reuse. */
export function buildLlamaServerArgs(
  spec: LocalLlmSpec,
  weightsPath: string,
  socketPath: string,
  hardware: HardwareProfile,
): string[] {
  const ctxSize = resolveLocalContextSize(spec, hardware);
  const gpuLayers = hardware.accelerator === "cpu" ? "0" : "99";
  const kvFlags = hardware.accelerator !== "cpu"
    ? ["-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0"]
    : ["-fa", "auto"];
  const batchFlags = hardware.accelerator !== "cpu"
    ? [
        "-b",
        "2048",
        "-ub",
        String(
          (hardware.unifiedMemory ? hardware.totalRamBytes >= 16 * GiB : (hardware.vramBytes ?? 0) >= 12 * GiB)
            ? 2048
            : 1024,
        ),
      ]
    : [];
  const cacheRamMiB = hardware.totalRamBytes <= 12 * GiB
    ? 512
    : hardware.totalRamBytes < 32 * GiB
      ? 1024
      : 2048;
  return [
    "-m", weightsPath,
    "--host", socketPath,
    "-c", String(ctxSize),
    "-ngl", gpuLayers,
    "-np", "1",
    ...kvFlags,
    ...batchFlags,
    "--cache-ram", String(cacheRamMiB),
    "--jinja",
    "--no-webui",
  ];
}

export class LocalLlmService {
  private readonly cacheDir: string;
  private readonly downloading = new Map<string, { controller: AbortController; loadedBytes: number; done: Promise<void> }>();
  private readonly verifiedWeights = new Map<string, WeightsIdentity>();
  private readonly errors = new Map<string, string>();
  private active: ActiveServer | null = null;
  private startPromise: Promise<ActiveServer> | null = null;
  private runnerDevices?: { binary: string; listed: Promise<string> };
  private readonly highQueue: Array<() => void> = [];
  private readonly lowQueue: Array<() => void> = [];
  private queueRunning = false;
  private warmupController: AbortController | null = null;
  private warmupModelId: string | null = null;
  private warmupTask: Promise<void> | null = null;
  private runningWarmup = false;
  private activeLowController: AbortController | null = null;
  private shutdownRequested = false;
  private inferenceLifetimes = new Map<string, AbortController>();
  private readonly testServer?: LocalLlmTestServerFactory;

  private enqueue<T>(priority: "high" | "low", fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task = () => {
        this.queueRunning = true;
        fn().then(resolve, reject).finally(() => {
          this.queueRunning = false;
          const next = this.highQueue.shift() ?? this.lowQueue.shift();
          if (next) next();
        });
      };
      if (!this.queueRunning) {
        task();
      } else if (priority === "high") {
        this.highQueue.push(task);
      } else {
        this.lowQueue.push(task);
      }
    });
  }

  constructor(
    private readonly dataDir: string,
    private readonly checkModelDestination: (url: URL) => void,
    private readonly openWeights = openModelFile,
    opts?: LocalLlmServiceOptions,
  ) {
    if (opts?.testServer !== undefined && process.env.NODE_ENV !== "test") {
      throw new Error("LocalLlmService testServer option is available only when NODE_ENV is test.");
    }
    this.testServer = opts?.testServer;
    const privateRoot = cacheDirectory(path.join(dataDir, "broker-private"));
    this.cacheDir = cacheDirectory(path.join(privateRoot, "local-models"));
  }

  private weightsPath(spec: LocalLlmSpec): string {
    const repo = spec.repo.split("/").reduce((parent, component) => cacheDirectory(path.join(parent, component)), this.cacheDir);
    return path.join(repo, spec.filename);
  }

  /** This computer as the runner can use it. A runner built without support for the graphics card works on the processor. */
  private async hardware(): Promise<HardwareProfile> {
    const found = await inspectLocalHardware(this.cacheDir);
    // On a Mac the runner is always built with Metal.
    if (found.accelerator === "cpu" || found.accelerator === "metal") return found;
    const { path: binary } = locateLocalLlmBinary();
    if (binary && this.runnerDevices?.binary !== binary) {
      this.runnerDevices = { binary, listed: listRunnerDevices(binary, this.dataDir).catch((err) => {
        console.warn("[local-llm] could not ask the runner for its devices:", scrubLogMessage(err));
        return "";
      }) };
    }
    return hardwareForRunner(found, binary ? await this.runnerDevices!.listed : "");
  }

  async status(): Promise<LocalLlmStatus> {
    const binary = locateLocalLlmBinary();
    const hardware = await this.hardware();
    const models: LocalLlmModelStatus[] = LOCAL_LLM_CATALOG.map((spec) => {
      const weightsFile = this.weightsPath(spec);
      const downloaded = isWeightsPresentQuick(weightsFile, spec.size);
      const activeDownload = this.downloading.get(spec.id);
      const fit = assessLocalModelFit(spec, hardware, { downloaded });
      return {
        spec,
        downloaded,
        downloading: Boolean(activeDownload),
        downloadedBytes: downloaded ? spec.size : (activeDownload?.loadedBytes ?? 0),
        active: this.active?.spec.id === spec.id && !this.active.exited && !this.active.testHandle?.exited,
        fit,
        error: this.errors.get(spec.id),
      };
    });
    return {
      binaryAvailable: Boolean(binary.path),
      binaryPath: binary.path,
      binaryHint: binary.hint,
      hardware,
      models,
    };
  }

  downloadModel(modelId: string): Promise<LocalLlmStatus> {
    return this.enqueue("high", async () => {
      const spec = findLocalLlmSpec(modelId);
      if (!spec) throw new Error(`Unknown local model: ${modelId}`);
      if (this.shutdownRequested) throw new Error("Local LLM service is shutting down.");
      const hardware = await this.hardware();
      const downloaded = isWeightsPresentQuick(this.weightsPath(spec), spec.size);
      if (this.shutdownRequested) throw new Error("Local LLM service is shutting down.");
      const fit = assessLocalModelFit(spec, hardware, { downloaded });
      if (!downloaded && (fit.compatibility === "insufficient-disk" || fit.compatibility === "too-large")) {
        throw new Error(fit.reason ?? `This device cannot fit ${spec.name}.`);
      }
      if (!downloaded && !this.downloading.has(spec.id)) {
        this.errors.delete(spec.id);
        const controller = new AbortController();
        const entry = { controller, loadedBytes: 0, done: Promise.resolve() };
        this.downloading.set(spec.id, entry);
        entry.done = ensureModel(this.cacheDir, spec.repo, {
          allowDownload: true,
          openFile: (url: URL, sig: AbortSignal) => this.openWeights(url, sig, this.checkModelDestination, this.dataDir),
          onProgress: (_file: string, loaded: number) => { entry.loadedBytes = Math.min(spec.size, loaded); },
          signal: controller.signal,
        }).then(() => {
          if (!controller.signal.aborted) {
            const identity = captureWeightsIdentity(this.weightsPath(spec));
            if (identity) this.verifiedWeights.set(spec.id, identity);
          }
        }).catch(error => {
          if (!controller.signal.aborted) this.errors.set(spec.id, error instanceof Error ? error.message : String(error));
        }).finally(() => { this.downloading.delete(spec.id); });
      }
      return this.status();
    });
  }

  cancelDownload(modelId: string): Promise<LocalLlmStatus> {
    this.downloading.get(modelId)?.controller.abort();
    return this.changeModel(modelId, false);
  }

  deleteModel(modelId: string): Promise<LocalLlmStatus> {
    this.downloading.get(modelId)?.controller.abort();
    this.inferenceLifetimes.get(modelId)?.abort();
    this.inferenceLifetimes.delete(modelId);
    if (this.warmupModelId === modelId) this.warmupController?.abort();
    return this.changeModel(modelId, true);
  }

  private changeModel(modelId: string, remove: boolean): Promise<LocalLlmStatus> {
    return this.enqueue("high", async () => {
      const spec = findLocalLlmSpec(modelId);
      if (!spec) throw new Error(`Unknown local model: ${modelId}`);
      const entry = this.downloading.get(spec.id);
      entry?.controller.abort();
      await entry?.done;
      this.errors.delete(spec.id);
      if (remove) {
        if (this.warmupModelId === spec.id) this.warmupController?.abort();
        this.verifiedWeights.delete(spec.id);
        if (this.active?.spec.id === spec.id) await this.stopActiveServer();
        fs.rmSync(this.weightsPath(spec), { force: true });
      }
      return this.status();
    });
  }

  async warmupModel(modelId: string): Promise<{ started: boolean; active: boolean }> {
    const spec = findLocalLlmSpec(modelId);
    if (!spec || this.shutdownRequested) return { started: false, active: false };
    if (this.active?.spec.id === spec.id && !this.active.exited && !this.active.testHandle?.exited) {
      this.touchIdle(this.active);
      return { started: false, active: true };
    }
    if (!this.testServer) {
      if (!locateLocalLlmBinary().path) return { started: false, active: false };
      if (!isWeightsPresentQuick(this.weightsPath(spec), spec.size)) return { started: false, active: false };
    }
    const hardware = await this.hardware();
    if (this.shutdownRequested) return { started: false, active: false };
    if (!assessLocalModelFit(spec, hardware, { downloaded: true }).canRun) {
      return { started: false, active: false };
    }
    if (this.warmupTask && this.warmupModelId === spec.id) {
      return { started: true, active: false };
    }
    this.warmupController?.abort();
    const controller = new AbortController();
    this.warmupController = controller;
    this.warmupModelId = spec.id;
    const task = this.enqueue("low", async () => {
      this.runningWarmup = true;
      try {
        if (controller.signal.aborted || this.shutdownRequested) return;
        const freshHw = await this.hardware();
        await this.ensureRunning(spec, freshHw, controller.signal);
      } catch (err) {
        if (!controller.signal.aborted && !this.shutdownRequested) {
          console.warn(`[local-llm] warmup failed (model=${spec.id}):`, scrubLogMessage(err));
        }
      } finally {
        this.runningWarmup = false;
        if (this.warmupController === controller) {
          this.warmupController = null;
          this.warmupModelId = null;
          this.warmupTask = null;
        }
      }
    });
    this.warmupTask = task;
    return { started: true, active: false };
  }

  private async stopActiveServer(): Promise<void> {
    const current = this.active;
    this.active = null;
    if (!current) return;
    clearTimeout(current.idleTimer);
    await this.stopProcess(current);
  }

  async unload(): Promise<void> {
    this.warmupController?.abort();
    if (!this.runningWarmup) await this.warmupTask?.catch(() => undefined);
    await this.startPromise?.catch(() => undefined);
    await this.stopActiveServer();
  }

  async shutdown(): Promise<void> {
    this.shutdownRequested = true;
    for (const lifetime of this.inferenceLifetimes.values()) lifetime.abort();
    this.inferenceLifetimes.clear();
    for (const entry of this.downloading.values()) {
      entry.controller.abort();
    }
    this.warmupController?.abort();
    await Promise.all([
      ...[...this.downloading.values()].map(entry => entry.done),
      this.warmupTask?.catch(() => undefined),
    ]);
    await this.startPromise?.catch(() => undefined);
    await this.stopActiveServer();
  }

  private async stopProcess(server: ActiveServer): Promise<void> {
    if (server.testHandle) {
      try {
        await server.testHandle.close?.();
      } catch {
        // Best-effort test server cleanup.
      }
      return;
    }
    const child = server.child;
    if (child && !server.exited) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const forceTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
          done();
        }, 2_000);
        forceTimer.unref();
        child.once("exit", () => {
          clearTimeout(forceTimer);
          done();
        });
        try { child.kill("SIGTERM"); } catch { clearTimeout(forceTimer); done(); }
      });
    }
    removeSocketDir(server);
  }

  /** Keeps the last of what the runner says, how it ended, and removes its socket folder once it is gone. */
  private followRunner(server: ActiveServer, child: ChildProcess): void {
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      server.stderrTail.push(chunk);
      if (server.stderrTail.length > 24) server.stderrTail.shift();
    });
    child.once("error", (err) => {
      server.exited = true;
      server.exitError = err;
    });
    child.once("exit", (code, sig) => {
      server.exited = true;
      if (!server.exitError && code !== 0) {
        server.exitError = new Error(`Local LLM server ${sig ? `was ended by ${sig}` : `exited with status ${code}`}.`);
      }
      clearTimeout(server.idleTimer);
      removeSocketDir(server);
      if (this.active === server) this.active = null;
    });
  }

  private touchIdle(server: ActiveServer): void {
    clearTimeout(server.idleTimer);
    server.idleTimer = setTimeout(() => {
      if (this.active !== server) return;
      // A long reply is not idle time.
      if (this.queueRunning) this.touchIdle(server);
      else void this.unload();
    }, server.idleUnloadMs);
    server.idleTimer.unref();
  }

  private async ensureVerifiedWeights(
    spec: LocalLlmSpec,
    signal: AbortSignal,
  ): Promise<{ weightsPath: string; weightsIdentity: WeightsIdentity }> {
    const weightsPath = this.weightsPath(spec);
    const cached = this.verifiedWeights.get(spec.id);
    if (cached && verifyWeightsUnchanged(weightsPath, cached)) {
      return { weightsPath, weightsIdentity: cached };
    }
    this.verifiedWeights.delete(spec.id);
    try {
      await ensureModel(this.cacheDir, spec.repo, { allowDownload: false, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[local-llm] weights unavailable (model=${spec.id}):`, scrubLogMessage(msg));
      throw new LocalLlmRequestError(msg, { errorType: "weights_unavailable", reasonCategory: "local_unavailable" });
    }
    signal.throwIfAborted();
    const weightsIdentity = captureWeightsIdentity(weightsPath);
    if (!weightsIdentity) {
      console.warn(`[local-llm] weights could not be stat-locked (model=${spec.id})`);
      throw new LocalLlmRequestError(`Local model weights could not be stat-locked (${spec.filename}).`, {
        errorType: "weights_unavailable",
        reasonCategory: "local_unavailable",
      });
    }
    this.verifiedWeights.set(spec.id, weightsIdentity);
    return { weightsPath, weightsIdentity };
  }

  private async waitHealthy(server: ActiveServer, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (server.exited) {
        const tail = server.stderrTail.join("").trim();
        const detail = server.exitError?.message || tail || "The local LLM server exited while starting.";
        console.warn("[local-llm] server exited during startup:", scrubLogMessage(detail));
        throw new LocalLlmRequestError(detail, { errorType: "server_exited", reasonCategory: "local_unavailable" });
      }
      const ok = await new Promise<boolean>((resolve) => {
        const req = http.request(
          { socketPath: server.socketPath, path: "/health", method: "GET", timeout: 1_500 },
          (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          },
        );
        req.on("timeout", () => { req.destroy(); resolve(false); });
        req.on("error", () => resolve(false));
        req.end();
      });
      if (ok) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, HEALTH_POLL_MS);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    console.warn("[local-llm] timed out waiting for server health check");
    throw new LocalLlmRequestError("Timed out waiting for the local LLM server to become ready.", {
      errorType: "startup_timeout",
      reasonCategory: "local_unavailable",
    });
  }

  private async ensureRunning(spec: LocalLlmSpec, hardware: HardwareProfile, signal: AbortSignal): Promise<ActiveServer> {
    if (this.shutdownRequested) {
      throw new LocalLlmRequestError("Local LLM service is shutting down.", {
        errorType: "service_shutting_down",
        reasonCategory: "local_unavailable",
      });
    }
    if (this.startPromise) await this.startPromise.catch(() => undefined);

    const existing = this.active;
    if (
      existing &&
      existing.spec.id === spec.id &&
      !existing.exited &&
      !existing.testHandle?.exited &&
      (existing.testHandle || verifyWeightsUnchanged(existing.weightsPath, existing.weightsIdentity))
    ) {
      this.touchIdle(existing);
      return existing;
    }

    const startWork = (async (): Promise<ActiveServer> => {
      if (this.active) await this.stopActiveServer();
      const idleUnloadMs = resolveLocalIdleUnloadMs(spec, hardware);

      if (this.testServer) {
        let handle: LocalLlmTestServerHandle;
        try {
          handle = await this.testServer(spec, hardware, signal);
        } catch (err) {
          if (signal.aborted || err instanceof LocalLlmRequestError) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[local-llm] server startup failed:", scrubLogMessage(msg));
          throw new LocalLlmRequestError(msg, { errorType: "server_exited", reasonCategory: "local_unavailable" });
        }
        const dummyTimer = setTimeout(() => undefined, idleUnloadMs);
        clearTimeout(dummyTimer);
        const server: ActiveServer = {
          spec,
          weightsPath: "",
          weightsIdentity: { dev: 0, ino: 0, size: 0, mtimeMs: 0, ctimeMs: 0, uid: 0 },
          socketPath: handle.socketPath,
          stderrTail: handle.stderrTail ?? [],
          exited: Boolean(handle.exited),
          idleTimer: dummyTimer,
          idleUnloadMs,
          testHandle: handle,
        };
        this.active = server;
        this.touchIdle(server);
        return server;
      }

      const binary = locateLocalLlmBinary();
      if (!binary.path) {
        console.warn(`[local-llm] inference binary unavailable (model=${spec.id})`);
        throw new LocalLlmRequestError(binary.hint ?? "The local LLM binary is unavailable.", {
          errorType: "binary_unavailable",
          reasonCategory: "local_unavailable",
        });
      }

      const { weightsPath, weightsIdentity } = await this.ensureVerifiedWeights(spec, signal);

      if (process.platform === "win32") {
        throw new LocalLlmRequestError("Local LLM sandboxed execution currently requires macOS or Linux.", {
          errorType: "local_sandbox_unsupported",
          reasonCategory: "local_unavailable",
        });
      }

      // Short private directory in /tmp keeps POSIX `sun_path` well below macOS's 104-byte limit.
      const socketDir = fs.mkdtempSync("/tmp/usw-llm-");
      fs.chmodSync(socketDir, 0o700);
      const socketPath = path.join(socketDir, "s.sock");

      const cmdArgs = buildLlamaServerArgs(spec, weightsPath, socketPath, hardware);

      let wrapped;
      try {
        const verifiedBinary = await verifyPackagedBinary(binary.path, "local-llm.sha256", "com.unswitch.local-llm");
        if (!verifiedBinary) throw new Error("Local LLM binary verification failed.");
        wrapped = wrapLocalLlmCommand(verifiedBinary, cmdArgs, {}, {
          weightsPath,
          socketDir,
          dataDir: this.dataDir,
        });
      } catch (err) {
        fs.rmSync(socketDir, { recursive: true, force: true });
        if (err instanceof LocalLlmRequestError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[local-llm] binary verification/sandbox failed (model=${spec.id}):`, scrubLogMessage(msg));
        throw new LocalLlmRequestError(msg, { errorType: "binary_verification_failed", reasonCategory: "local_unavailable" });
      }

      const child = spawnWrapped(wrapped, {
        cwd: socketDir,
        stdio: ["ignore", "ignore", "pipe"],
      });

      const server: ActiveServer = {
        spec,
        weightsPath,
        weightsIdentity,
        socketPath,
        socketDir,
        child,
        stderrTail: [],
        exited: false,
        idleTimer: setTimeout(() => undefined, idleUnloadMs),
        idleUnloadMs,
      };
      clearTimeout(server.idleTimer);

      this.followRunner(server, child);

      try {
        await this.waitHealthy(server, signal);
        signal.throwIfAborted();
        this.active = server;
        this.touchIdle(server);
        return server;
      } catch (err) {
        await this.stopProcess(server);
        throw err;
      }
    })();

    this.startPromise = startWork;
    try {
      return await startWork;
    } finally {
      if (this.startPromise === startWork) this.startPromise = null;
    }
  }

  async completeSimple(
    modelId: string,
    context: Context,
    options: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<AssistantMessage> {
    return this.runCompletion(modelId, context, options, () => undefined, signal, "low");
  }

  async streamSimple(
    modelId: string,
    context: Context,
    options: Record<string, unknown>,
    emitEvent: (event: AssistantMessageEvent) => void,
    requestSignal: AbortSignal,
  ): Promise<AssistantMessage> {
    return this.runCompletion(modelId, context, options, emitEvent, requestSignal, "high");
  }

  private async runCompletion(
    modelId: string,
    context: Context,
    options: Record<string, unknown>,
    emitEvent: (event: AssistantMessageEvent) => void,
    requestSignal: AbortSignal,
    priority: "high" | "low",
  ): Promise<AssistantMessage> {
    const spec = findLocalLlmSpec(modelId);
    if (!spec) throw new Error(`Unknown local model: ${modelId}`);

    if (priority === "high") {
      if (this.warmupModelId && this.warmupModelId !== spec.id) {
        this.warmupController?.abort();
      }
      this.activeLowController?.abort();
    }

    const lifetime = this.inferenceLifetimes.get(modelId) ?? new AbortController();
    this.inferenceLifetimes.set(modelId, lifetime);
    const signal = AbortSignal.any([requestSignal, lifetime.signal]);
    return this.enqueue(priority, async () => {
      const lowController = priority === "low" ? new AbortController() : null;
      if (lowController) this.activeLowController = lowController;
      const runSignal = lowController ? AbortSignal.any([signal, lowController.signal]) : signal;
      try {
        runSignal.throwIfAborted();
        if (this.shutdownRequested) {
          throw new LocalLlmRequestError("Local LLM service is shutting down.", {
            errorType: "service_shutting_down",
            reasonCategory: "local_unavailable",
          });
        }
        const hardware = await this.hardware();
        const server = await this.ensureRunning(spec, hardware, runSignal);
        this.touchIdle(server);

        const ctxSize = resolveLocalContextSize(spec, hardware);
        const built = buildLocalOpenAiPayload(spec, context, options, true, ctxSize);
        if (built.compacted) {
          console.warn(
            `[local-llm] compacted request context (model=${spec.id}, est_tokens=${built.estimatedTokensBefore}->${built.estimatedTokensAfter}, ctx=${ctxSize})`,
          );
        }
        const payload = JSON.stringify(built.payload);
        return await streamLocalCompletionOverSocket({
          modelId: spec.id,
          socketPath: server.socketPath,
          payload,
          signal: runSignal,
          emitEvent,
          getServerErrorContext: () => ({
            exited: server.exited || Boolean(server.testHandle?.exited),
            stderrTail: server.testHandle?.stderrTail ?? server.stderrTail,
          }),
          onCompleteSuccess: () => this.touchIdle(server),
        });
      } catch (err) {
        return completeLocalStreamWithError(
          createInitialAssistantMessage(spec.id),
          spec.id,
          err,
          runSignal.aborted,
          emitEvent,
        );
      } finally {
        if (lowController && this.activeLowController === lowController) {
          this.activeLowController = null;
        }
      }
    });
  }
}
