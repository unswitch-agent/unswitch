import type { RuntimeMessageKey } from "./messages.ts";
import localModelPins from "./local-model-pins.json" with { type: "json" };

// Shared catalog, hardware capability types, and fit assessment for bundled local GGUF models.

export interface LocalLlmSpec {
  readonly id: string;
  readonly name: string;
  readonly family: "qwen3.5" | "qwen3" | "qwen3-moe";
  readonly repo: string;
  readonly filename: string;
  readonly revision: string;
  readonly size: number;
  readonly sha256: string;
  readonly contextWindow: number;
  readonly maxContextWindow?: number;
  readonly maxContextMinRamBytes?: number;
  readonly maxTokens: number;
  readonly recommendedMinRamBytes: number;
  readonly minRamBytes: number;
  readonly runtimeOverheadBytes: number;
  readonly supportsToolCalls: boolean;
  readonly supportsThinking: boolean;
  readonly summaryKey: Extract<RuntimeMessageKey, `model.${string}`>;
  readonly recommended?: boolean;
}

const GiB = 1024 ** 3;

export const LOCAL_LLM_CATALOG: readonly LocalLlmSpec[] = [
  {
    id: "qwen3.5-4b",
    name: "Qwen 3.5 4B (Q4_K_M)",
    family: "qwen3.5",
    ...localModelPins["qwen3.5-4b"],
    contextWindow: 32_768,
    maxContextWindow: 65_536,
    maxContextMinRamBytes: 16 * GiB,
    maxTokens: 8_192,
    recommendedMinRamBytes: 8 * GiB,
    minRamBytes: 6 * GiB,
    runtimeOverheadBytes: 1.5 * GiB,
    supportsToolCalls: true,
    supportsThinking: true,
    recommended: true,
    summaryKey: "model.qwen3.5-4b",
  },
  {
    id: "qwen3-8b",
    name: "Qwen 3 8B (Q4_K_M)",
    family: "qwen3",
    ...localModelPins["qwen3-8b"],
    contextWindow: 32_768,
    maxTokens: 8_192,
    recommendedMinRamBytes: 12 * GiB,
    minRamBytes: 8 * GiB,
    runtimeOverheadBytes: 2 * GiB,
    supportsToolCalls: true,
    supportsThinking: true,
    summaryKey: "model.qwen3-8b",
  },
  {
    id: "qwen3-30b-a3b",
    name: "Qwen 3 30B-A3B MoE (Q4_K_M)",
    family: "qwen3-moe",
    ...localModelPins["qwen3-30b-a3b"],
    contextWindow: 32_768,
    maxTokens: 8_192,
    recommendedMinRamBytes: 32 * GiB,
    minRamBytes: 24 * GiB,
    runtimeOverheadBytes: 3.5 * GiB,
    supportsToolCalls: true,
    supportsThinking: true,
    summaryKey: "model.qwen3-30b-a3b",
  },
];

export type HardwareAccelerator = "metal" | "cuda" | "vulkan" | "cpu";

/**
 * Why a card is not used: the program for it is not installed (`setup`), the card or its driver is too old (`old`),
 * it did not start (`failed`), or no program for it exists (`unsupported`).
 */
export type UnusedGpuReason = "setup" | "old" | "failed" | "unsupported";

export interface HardwareProfile {
  platform: NodeJS.Platform;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalRamBytes: number;
  freeRamBytes: number;
  freeDiskBytes: number;
  accelerator: HardwareAccelerator;
  gpuName?: string;
  /** The runner's own name for the card it uses, when it has to be told which one. */
  gpuDevice?: string;
  /** A graphics card this computer has and local models do not use. */
  unusedGpu?: { name: string; reason: UnusedGpuReason };
  vramBytes?: number;
  unifiedMemory: boolean;
}

export type LocalModelCompatibility = "recommended" | "tight" | "too-large" | "insufficient-disk";

export interface LocalLlmFit {
  compatibility: LocalModelCompatibility;
  canRun: boolean;
  acceleratorLabel: string;
  estimatedMemoryBytes: number;
  reason?: string;
}

export interface LocalLlmModelStatus {
  spec: LocalLlmSpec;
  downloaded: boolean;
  downloading: boolean;
  downloadedBytes: number;
  active: boolean;
  fit: LocalLlmFit;
  error?: string;
}

export interface LocalLlmStatus {
  binaryAvailable: boolean;
  binaryPath: string | null;
  binaryHint?: string;
  hardware: HardwareProfile;
  models: LocalLlmModelStatus[];
}

export function findLocalLlmSpec(modelId: string): LocalLlmSpec | undefined {
  return LOCAL_LLM_CATALOG.find((m) => m.id === modelId);
}

/** Selects the context window size (`>= spec.contextWindow`, or `spec.maxContextWindow` when hardware RAM permits). */
export function resolveLocalContextSize(spec: LocalLlmSpec, hardware: HardwareProfile): number {
  const extendedMinRam = spec.maxContextMinRamBytes ?? spec.recommendedMinRamBytes * 2;
  if (spec.maxContextWindow && spec.maxContextWindow > spec.contextWindow && hardware.totalRamBytes >= extendedMinRam) {
    return spec.maxContextWindow;
  }
  return spec.contextWindow;
}

/**
 * Assesses whether a pinned GGUF model can run safely and smoothly on the inspected hardware.
 * Considers unified memory (Apple Silicon Metal) vs discrete VRAM + host RAM, plus free disk
 * space when the weights have not yet been downloaded.
 */
export function assessLocalModelFit(
  spec: LocalLlmSpec,
  hw: HardwareProfile,
  opts: { downloaded?: boolean } = {},
): LocalLlmFit {
  const estimatedMemoryBytes = spec.size + spec.runtimeOverheadBytes;
  const acceleratorLabel = hw.accelerator === "metal"
    ? (hw.gpuName || "Apple Metal")
    : hw.accelerator === "cuda"
      ? (hw.gpuName || "NVIDIA CUDA")
      : hw.accelerator === "vulkan"
        ? (hw.gpuName || "Vulkan GPU")
        : "CPU";

  // Check disk first if not downloaded (keep at least 512 MiB headroom beyond model size).
  const diskRequired = spec.size + 512 * 1024 * 1024;
  if (!opts.downloaded && hw.freeDiskBytes > 0 && hw.freeDiskBytes < diskRequired) {
    return {
      compatibility: "insufficient-disk",
      canRun: false,
      acceleratorLabel,
      estimatedMemoryBytes,
      reason: `Needs ~${Math.ceil(diskRequired / GiB)} GB free disk space (${Math.floor(hw.freeDiskBytes / GiB)} GB free).`,
    };
  }

  // On Apple Silicon unified memory, Metal can address up to ~75% of physical RAM for GPU buffers.
  const effectiveMemoryBytes = hw.unifiedMemory
    ? Math.floor(hw.totalRamBytes * 0.78)
    : hw.vramBytes && hw.vramBytes > 0
      ? Math.max(hw.vramBytes, Math.floor(hw.totalRamBytes * 0.75))
      : Math.floor(hw.totalRamBytes * 0.75);

  if (hw.totalRamBytes < spec.minRamBytes || effectiveMemoryBytes < estimatedMemoryBytes * 0.85) {
    return {
      compatibility: "too-large",
      canRun: false,
      acceleratorLabel,
      estimatedMemoryBytes,
      reason: `Needs at least ${Math.round(spec.minRamBytes / GiB)} GB memory (~${Math.round(estimatedMemoryBytes / GiB * 10) / 10} GB with context).`,
    };
  }

  const fitsDiscreteVram = !hw.unifiedMemory && hw.vramBytes !== undefined && hw.vramBytes >= estimatedMemoryBytes;
  const exceedsDiscreteVram = !hw.unifiedMemory && hw.vramBytes !== undefined && hw.vramBytes < estimatedMemoryBytes;
  const fastAccelerator = hw.accelerator !== "cpu" && (hw.unifiedMemory || fitsDiscreteVram);
  if (hw.totalRamBytes >= spec.recommendedMinRamBytes && effectiveMemoryBytes >= estimatedMemoryBytes && fastAccelerator) {
    return {
      compatibility: "recommended",
      canRun: true,
      acceleratorLabel,
      estimatedMemoryBytes,
    };
  }

  return {
    compatibility: "tight",
    canRun: true,
    acceleratorLabel,
    estimatedMemoryBytes,
    reason:
      hw.accelerator === "cpu"
        ? "Runs on the processor, so answers are slower."
        : exceedsDiscreteVram
          ? "Exceeds GPU VRAM — partially offloads to system RAM (slower)."
          : "Fits with a smaller memory margin — close heavy apps for best speed.",
  };
}

const RECOMMENDED_PREFERENCE_ORDER = ["qwen3-30b-a3b", "qwen3-8b", "qwen3.5-4b"] as const;

export type LocalHardwareTier = "strong" | "balanced" | "light" | "cpu-only" | "unsupported";

export interface LocalHardwareGuidance {
  recommendedId: string | null;
  tier: LocalHardwareTier;
}

/** Picks the most capable local model that comfortably fits the detected hardware, or the lightest runnable fallback. */
export function recommendedLocalModelId(
  hw: HardwareProfile,
  opts: { downloadedIds?: ReadonlySet<string>; onlyDownloaded?: boolean } = {},
): string | null {
  const allowed = (spec: LocalLlmSpec) => !opts.onlyDownloaded || Boolean(opts.downloadedIds?.has(spec.id));
  const fitFor = (spec: LocalLlmSpec) =>
    assessLocalModelFit(spec, hw, { downloaded: Boolean(opts.downloadedIds?.has(spec.id)) });

  for (const id of RECOMMENDED_PREFERENCE_ORDER) {
    const spec = findLocalLlmSpec(id);
    if (!spec || !allowed(spec)) continue;
    if (fitFor(spec).compatibility === "recommended") return spec.id;
  }
  for (const spec of LOCAL_LLM_CATALOG) {
    if (!allowed(spec)) continue;
    if (fitFor(spec).canRun) return spec.id;
  }
  return null;
}

/** Classifies overall local-inference suitability and selects the best matching model for the UI. */
export function assessLocalHardwareRecommendation(
  hw: HardwareProfile,
  opts: { downloadedIds?: ReadonlySet<string> } = {},
): LocalHardwareGuidance {
  const recommendedId = recommendedLocalModelId(hw, opts);
  if (!recommendedId) return { recommendedId: null, tier: "unsupported" };
  if (hw.accelerator === "cpu") return { recommendedId, tier: "cpu-only" };
  if (recommendedId === "qwen3-30b-a3b") return { recommendedId, tier: "strong" };
  if (recommendedId === "qwen3-8b") return { recommendedId, tier: "balanced" };
  return { recommendedId, tier: "light" };
}

/** Orders local model entries so the realistic best match appears first, followed by runnable and oversized options. */
export function orderLocalModelsForHardware(
  models: readonly LocalLlmModelStatus[],
  hw: HardwareProfile,
): LocalLlmModelStatus[] {
  const downloadedIds = new Set(models.filter((m) => m.downloaded).map((m) => m.spec.id));
  const recommendedId = recommendedLocalModelId(hw, { downloadedIds });
  const catalogIndex = new Map(LOCAL_LLM_CATALOG.map((s, i) => [s.id, i]));
  const capabilityIndex = new Map<string, number>(RECOMMENDED_PREFERENCE_ORDER.map((id, i) => [id, i]));

  const rank = (m: LocalLlmModelStatus): number => {
    if (m.spec.id === recommendedId) return 0;
    if (m.fit.compatibility === "recommended") return 1;
    if (m.fit.compatibility === "tight") return 2;
    if (m.fit.compatibility === "insufficient-disk") return 3;
    return 4;
  };

  return [...models].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if ((ra === 1 || ra === 2) && a.downloaded !== b.downloaded) {
      return a.downloaded ? -1 : 1;
    }
    if (ra === 1) {
      return (capabilityIndex.get(a.spec.id) ?? 99) - (capabilityIndex.get(b.spec.id) ?? 99);
    }
    return (catalogIndex.get(a.spec.id) ?? 99) - (catalogIndex.get(b.spec.id) ?? 99);
  });
}
