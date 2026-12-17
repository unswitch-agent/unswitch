// Strictly local, zero-PII timing telemetry for Computer Use steps and model turns.
// Records durations and tool/stage identifiers only — never window titles, text, URLs, or app names.

export type DesktopTimingStage =
  | "reviewMs"
  | "brokerPrepareMs"
  | "inventoryMs"
  | "focusCheckMs"
  | "dispatchMs"
  | "captureMs"
  | "captureShareableMs"
  | "capturePreScanMs"
  | "captureImageMs"
  | "capturePostScanMs"
  | "captureEncodeMs"
  | "disclosureMs"
  | "modelTtftMs"
  | "modelTotalMs"
  | "liveSetupMs"
  | "liveQueueMs"
  | "liveToolMs"
  | "liveResultMs"
  | "liveActionIntervalMs"
  | "liveActionToFrameMs"
  | "liveFrameIntervalMs"
  | "liveTurnMs"
  | "totalMs";

export const DESKTOP_TIMING_STAGES: readonly DesktopTimingStage[] = [
  "reviewMs",
  "brokerPrepareMs",
  "inventoryMs",
  "focusCheckMs",
  "dispatchMs",
  "captureMs",
  "captureShareableMs",
  "capturePreScanMs",
  "captureImageMs",
  "capturePostScanMs",
  "captureEncodeMs",
  "disclosureMs",
  "modelTtftMs",
  "modelTotalMs",
  "liveSetupMs",
  "liveQueueMs",
  "liveToolMs",
  "liveResultMs",
  "liveActionIntervalMs",
  "liveActionToFrameMs",
  "liveFrameIntervalMs",
  "liveTurnMs",
  "totalMs",
];

export type DesktopStageDurations = Partial<Record<DesktopTimingStage, number>>;

export interface CaptureTimingBreakdown {
  shareableMs?: number;
  preScanMs?: number;
  captureMs?: number;
  postScanMs?: number;
  encodeMs?: number;
}

export interface BrokerTimingBreakdown {
  prepareMs?: number;
  inventoryMs?: number;
}

export interface DesktopStepTiming {
  ts: number;
  kind: "tool" | "model";
  tool: string;
  outcome: "ok" | "error" | "paused" | "refused";
  commitPaused?: boolean;
  screenshotAttached?: boolean;
  durations: DesktopStageDurations;
}

export interface StageStats {
  count: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
}

const MAX_RECORDS = 500;
const TOOL_NAME_RE = /^[a-z0-9_.-]{1,64}$/i;
const records: DesktopStepTiming[] = [];

function cleanDuration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100) / 100;
}

function cleanToolName(tool: string): string {
  const trimmed = tool.trim();
  return TOOL_NAME_RE.test(trimmed) ? trimmed : "desktop_unknown";
}

function sanitizeDurations(raw: DesktopStageDurations): DesktopStageDurations {
  const out: DesktopStageDurations = {};
  for (const stage of DESKTOP_TIMING_STAGES) {
    const ms = cleanDuration(raw[stage]);
    if (ms !== undefined) out[stage] = ms;
  }
  return out;
}

/** Extracts strictly numeric broker timing fields from an untrusted JSON object. */
export function parseBrokerTimings(raw: unknown): BrokerTimingBreakdown | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const prepareMs = cleanDuration(obj.prepareMs);
  const inventoryMs = cleanDuration(obj.inventoryMs);
  if (prepareMs === undefined && inventoryMs === undefined) return undefined;
  return {
    ...(prepareMs !== undefined ? { prepareMs } : {}),
    ...(inventoryMs !== undefined ? { inventoryMs } : {}),
  };
}

/** Extracts strictly numeric native capture timing fields from a redacted capture payload. */
export function parseCaptureTimings(raw: unknown): CaptureTimingBreakdown | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const shareableMs = cleanDuration(obj.shareableMs);
  const preScanMs = cleanDuration(obj.preScanMs);
  const captureMs = cleanDuration(obj.captureMs);
  const postScanMs = cleanDuration(obj.postScanMs);
  const encodeMs = cleanDuration(obj.encodeMs);
  if (
    shareableMs === undefined &&
    preScanMs === undefined &&
    captureMs === undefined &&
    postScanMs === undefined &&
    encodeMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(shareableMs !== undefined ? { shareableMs } : {}),
    ...(preScanMs !== undefined ? { preScanMs } : {}),
    ...(captureMs !== undefined ? { captureMs } : {}),
    ...(postScanMs !== undefined ? { postScanMs } : {}),
    ...(encodeMs !== undefined ? { encodeMs } : {}),
  };
}

function pushRecord(entry: DesktopStepTiming): void {
  records.push(entry);
  if (records.length > MAX_RECORDS) {
    records.splice(0, records.length - MAX_RECORDS);
  }
}

export function recordDesktopStepTiming(input: {
  tool: string;
  outcome: DesktopStepTiming["outcome"];
  commitPaused?: boolean;
  screenshotAttached?: boolean;
  durations: DesktopStageDurations;
}): void {
  pushRecord({
    ts: Date.now(),
    kind: "tool",
    tool: cleanToolName(input.tool),
    outcome: input.outcome,
    ...(input.commitPaused ? { commitPaused: true } : {}),
    ...(input.screenshotAttached ? { screenshotAttached: true } : {}),
    durations: sanitizeDurations(input.durations),
  });
}

export function recordDesktopModelTiming(input: {
  outcome: "ok" | "error";
  modelTtftMs?: number;
  modelTotalMs?: number;
  disclosureMs?: number;
}): void {
  pushRecord({
    ts: Date.now(),
    kind: "model",
    tool: "model_step",
    outcome: input.outcome,
    durations: sanitizeDurations({
      modelTtftMs: input.modelTtftMs,
      modelTotalMs: input.modelTotalMs,
      disclosureMs: input.disclosureMs,
    }),
  });
}

export function getDesktopTimings(): readonly DesktopStepTiming[] {
  return records.slice();
}

export function clearDesktopTimings(): void {
  records.length = 0;
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/** Summarizes local desktop timing records into per-stage median, p95, and max durations. */
export function summarizeDesktopTimings(
  entries: readonly DesktopStepTiming[] = records,
): Partial<Record<DesktopTimingStage, StageStats>> {
  const buckets = new Map<DesktopTimingStage, number[]>();
  for (const entry of entries) {
    for (const stage of DESKTOP_TIMING_STAGES) {
      const value = entry.durations[stage];
      if (value === undefined) continue;
      let list = buckets.get(stage);
      if (!list) {
        list = [];
        buckets.set(stage, list);
      }
      list.push(value);
    }
  }
  const summary: Partial<Record<DesktopTimingStage, StageStats>> = {};
  for (const [stage, values] of buckets) {
    values.sort((a, b) => a - b);
    summary[stage] = {
      count: values.length,
      medianMs: percentile(values, 50),
      p95Ms: percentile(values, 95),
      maxMs: values[values.length - 1]!,
    };
  }
  return summary;
}
