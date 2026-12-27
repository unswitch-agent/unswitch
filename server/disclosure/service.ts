import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envName } from "../../shared/brand.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import type { DisclosureInput, Exposure, ReviewerStatus } from "../../shared/disclosure.ts";
import { ensureModel, PINNED } from "../models/pinned.mjs";
import { captureWeightsIdentity, verifyWeightsUnchanged, type WeightsIdentity } from "../models/weights-lock.ts";
import { openModelFile } from "../models/download-adapter.ts";
import { verifyPackagedBinary, verifyPackagedBinarySync } from "../security/sealed-binary.ts";
import { brokerDirectory, scrubLogMessage } from "../store/private.ts";
import { disclosureBeforeClassifier, MAX_ASSESS_JSON_BYTES } from "./precheck.ts";
import { classify } from "./worker.ts";

const model = "unsloth/Qwen3.5-4B-GGUF";
const moduleBinary = fileURLToPath(new URL("./build/disclosure-reviewer", import.meta.url));
const MAX_PENDING_REVIEWS = 8;
const REVIEWER_DIGEST = "disclosure-reviewer.sha256";

function defaultReviewerBinary(): string {
  const appPath = process.platform === "darwin" ? process.env[envName("APP_PATH")]?.trim() : undefined;
  if (appPath) {
    const sealed = path.join(appPath, "Contents", "Resources", "app", "server", "disclosure", "build", "disclosure-reviewer");
    if (fs.existsSync(sealed)) return sealed;
  }
  return moduleBinary;
}

export function verifySealedReviewerBinarySync(binaryPath: string) {
  return verifyPackagedBinarySync(binaryPath, REVIEWER_DIGEST);
}

export function verifySealedReviewerBinary(binaryPath: string, signal: AbortSignal): Promise<string | null> {
  return verifyPackagedBinary(binaryPath, REVIEWER_DIGEST, "com.unswitch.disclosure-reviewer", signal);
}

export interface AssessOptions {
  trusted?: boolean;
  skipClassifier?: boolean;
  opaque?: boolean;
  extraPrivateTokens?: readonly string[];
  trustIntent?: boolean;
}

export class DisclosureReviewer {
  private readonly cache: string;
  private weights: string;
  private readonly binaryPath: string;
  private preparation?: Promise<void>;
  private state: ReviewerStatus = "missing";
  private readonly runClassification = createAsyncQueue();
  private queued = 0;
  private readonly lifetime = new AbortController();
  private weightsIdentity?: WeightsIdentity;
  private readonly classifyOverride?: (input: string, signal: AbortSignal) => Promise<Exposure>;

  private lockWeightsIdentity(): boolean {
    const id = captureWeightsIdentity(this.weights);
    this.weightsIdentity = id ?? undefined;
    return Boolean(id);
  }

  constructor(
    privateDir: string,
    private readonly check: (url: URL) => void,
    private readonly dataDir?: string,
    binaryOverride?: string,
    classifyOverride?: (input: string, signal: AbortSignal) => Promise<Exposure>,
  ) {
    if (classifyOverride && process.env.NODE_ENV !== "test") {
      throw new Error("DisclosureReviewer classifyOverride is available only when NODE_ENV is test.");
    }
    this.cache = path.join(privateDir, "reviewer-models");
    this.weights = path.join(this.cache, model, "Qwen3.5-4B-Q4_K_M.gguf");
    this.binaryPath = binaryOverride ?? defaultReviewerBinary();
    this.classifyOverride = classifyOverride;
    if (classifyOverride) this.state = "ready";
    else if (!["darwin", "linux"].includes(process.platform) || !verifySealedReviewerBinarySync(this.binaryPath).ok) this.state = "unavailable";
    else if (fs.existsSync(this.weights)) this.prepare(false);
  }

  status() { return this.state; }
  close() { this.lifetime.abort(); }

  /**
   * Verifies a caller-supplied local weights file against the pinned SHA-256 and stat-locks it
   * so offline release benchmarks exercise the exact DisclosureReviewer.assess() / classify() path (F25).
   */
  async useVerifiedLocalWeights(weightsPath: string): Promise<void> {
    if (this.state === "unavailable") throw new Error("Disclosure reviewer binary is unavailable.");
    const real = fs.realpathSync(weightsPath);
    const expected = PINNED[model]?.files["Qwen3.5-4B-Q4_K_M.gguf"]?.sha256;
    if (!expected) {
      throw new Error("Pinned reviewer weights manifest is unavailable.");
    }
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(real)) hash.update(chunk);
    if (hash.digest("hex") !== expected) {
      throw new Error("The reviewer qualification requires the pinned weights.");
    }
    this.weights = real;
    if (!this.lockWeightsIdentity()) {
      throw new Error("Verified reviewer weights could not be stat-locked.");
    }
    this.state = "ready";
  }

  prepare(download: boolean) {
    if (this.preparation || this.state === "ready" || this.state === "unavailable") return;
    this.state = "preparing";
    this.preparation = (async () => {
      brokerDirectory(this.cache);
      await ensureModel(this.cache, model, {
        allowDownload: download,
        openFile: (url: URL, signal: AbortSignal) => openModelFile(url, signal, this.check, this.dataDir),
        signal: this.lifetime.signal,
      });
      if (!this.lockWeightsIdentity()) throw new Error("Verified reviewer weights could not be stat-locked.");
      this.state = "ready";
    })().catch((err) => {
      this.state = "error";
      console.warn("[disclosure] reviewer prepare failed:", scrubLogMessage(err));
    }).finally(() => { this.preparation = undefined; });
  }

  async assess(input: unknown, signal: AbortSignal, opts: AssessOptions = {}): Promise<Exposure> {
    if (typeof input !== "string" || signal.aborted || this.lifetime.signal.aborted) {
      return "uncertain";
    }
    if (Buffer.byteLength(input) > MAX_ASSESS_JSON_BYTES) return "high";
    // Always run deterministic pre-checks BEFORE any opaque / bodyBase64 / >8 KiB short-circuit
    // so high-risk secrets, injections, and private tokens never degrade from "high" to "uncertain".
    try {
      const parsed = JSON.parse(input) as Partial<DisclosureInput>;
      if (!parsed || typeof parsed !== "object") return "uncertain";
      const early = disclosureBeforeClassifier({
        operation: typeof parsed.operation === "string" ? parsed.operation : "",
        destination: typeof parsed.destination === "string"
          ? parsed.destination
          : Array.isArray(parsed.destination)
            ? parsed.destination.map(String)
            : [],
        outgoing: parsed.outgoing,
        intent: typeof parsed.intent === "string" ? parsed.intent : "",
        sources: Array.isArray(parsed.sources) ? parsed.sources.map(String) : [],
        recentPrivateResult: typeof parsed.recentPrivateResult === "string" ? parsed.recentPrivateResult : undefined,
      }, Buffer.byteLength(input), opts);
      if (early) return early;
    } catch {
      return "uncertain";
    }
    if (this.state !== "ready" || this.queued >= MAX_PENDING_REVIEWS) return "uncertain";
    this.queued++;
    try {
      return await this.runClassification(async (): Promise<Exposure> => {
        if (this.state !== "ready" || signal.aborted || this.lifetime.signal.aborted) return "uncertain";
        try {
          if (this.classifyOverride) {
            return await this.classifyOverride(
              input,
              AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(45_000)]),
            );
          }
          // A check that did not finish throws and leaves the state alone, so the next review checks again.
          const verifiedBinary = await verifySealedReviewerBinary(this.binaryPath, AbortSignal.any([signal, this.lifetime.signal]));
          if (!verifiedBinary) {
            this.state = "unavailable";
            return "uncertain";
          }
          if (!verifyWeightsUnchanged(this.weights, this.weightsIdentity)) {
            this.state = "error";
            return "uncertain";
          }
          return await classify(
            verifiedBinary,
            this.weights,
            input,
            AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(45_000)]),
          );
        } catch {
          return "uncertain";
        }
      });
    } finally {
      this.queued--;
    }
  }
}
