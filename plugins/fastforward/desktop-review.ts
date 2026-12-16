import { translator } from "../../shared/messages.ts";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { ownPorts } from "../../shared/brand.ts";
import type { ActionKind } from "../../shared/types.ts";
import { INVISIBLE } from "../../server/connectors/review-card.ts";
import { abortableDelay } from "../../server/core/delay.ts";
import type { DesktopCommitApprovalInput, Review, ToolContext, ToolImageBlock } from "../../server/core/tools.ts";
import type { CommitGateChallenge } from "../../server/broker/desktop-commit-gate.ts";
import { DELETE_PHRASES } from "../../server/desktop/action-phrases.ts";
import { recordDesktopStepTiming, type CaptureTimingBreakdown } from "../../server/desktop/telemetry.ts";
import { type ADNode, type ADResult, confirmResultTarget, DesktopCommandError, DesktopSessionManager, type DesktopTarget, type WindowBounds } from "./core/agent-desktop.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isUnswitchWindowTitle,
  normalizeAppName,
  scrubCardNumbers,
} from "../../server/desktop/guardrails.ts";
import { observerBridge, type RedactedCapture } from "./observer-bridge.ts";
import { type FastForwardSettings } from "./settings.ts";

export const OWN_PORTS: readonly number[] = ownPorts();

export function inferActionKind(destructivePhrase: string | null | undefined, fallback: ActionKind = "write"): ActionKind {
  if (!destructivePhrase) return fallback;
  return DELETE_PHRASES.has(destructivePhrase.toLowerCase()) ? "delete" : "send";
}

export interface DesktopActionJudgmentInput {
  title: string;
  actionKind?: ActionKind;
  destructivePhrase?: string | null;
  riskyReason?: string | null;
  /** Asks in `ask-risky` mode as well, without a safety note (typing, double-click). */
  alwaysAsk?: boolean;
  fields: { label: string; value: string }[];
  /** Shown on the card verbatim with whitespace preserved (the exact text to be typed). */
  body?: string;
  details?: string;
  partial?: boolean;
  locale?: string;
  /** Verified target app name for the click-only session auto-approve checkbox on action cards. */
  sessionApp?: string;
}

/**
 * Pure policy engine governing all mutating Computer Use tools.
 * Enforces the 3 access tiers (`read-only`, `full-control`, `ask-every`):
 *   - `read-only` refuses all desktop mutations.
 *   - `full-control` allows actions without per-step cards once the user approved Full Control for the chat.
 *   - `ask-every` shows an approval card before each individual action.
 */
export function judgeDesktopAction(
  settings: FastForwardSettings,
  input: DesktopActionJudgmentInput,
  opts?: { fullControlApproved?: boolean },
): Review {
  const t = translator(input.locale);
  if (settings.computerUseAccess === "read-only") {
    return {
      outcome: "refuse",
      reason: t("plugin.desktop.readOnly"),
    };
  }

  if (settings.computerUseAccess === "full-control" && opts?.fullControlApproved) {
    return { outcome: "allow" };
  }

  const isRisky = Boolean(input.destructivePhrase || input.riskyReason);
  if (isRisky || input.alwaysAsk || settings.computerUseAccess === "ask-every" || settings.computerUseAccess === "full-control") {
    const fields = [...input.fields];
    const safetyLabel = t("plugin.desktop.safetyCheck");
    if (input.destructivePhrase) {
      fields.push({
        label: safetyLabel,
        value: t("plugin.desktop.matched", { phrase: input.destructivePhrase }),
      });
    } else if (input.riskyReason) {
      fields.push({ label: safetyLabel, value: input.riskyReason });
    }
    const sessionApp = input.sessionApp ? cleanText(input.sessionApp, 60) : "";
    return {
      outcome: "ask",
      request: {
        kind: isRisky ? inferActionKind(input.destructivePhrase, input.actionKind ?? "send") : (input.actionKind ?? "write"),
        app: "desktop",
        title: input.title,
        fields,
        body: input.body,
        details: input.details,
        partial: input.partial,
        ...(sessionApp ? { desktopSession: { app: sessionApp, scope: "actions" as const } } : {}),
        noAlways: true,
        oneTimeReason: "desktop-action",
      },
    };
  }

  return { outcome: "allow" };
}

function escapeInvisible(text: string): string {
  return text.replace(INVISIBLE, (ch) =>
    ch === "\r" ? "\\r" : `\\u{${ch.codePointAt(0)!.toString(16)}}`,
  ).replace(/\n/g, "\\n\n").replace(/\t/g, "\\t");
}

/**
 * How text that is about to be typed goes on the approval card: exactly as it will be typed, never
 * scrubbed or shortened (scrubbing is for what is sent to the model, not for what the user approves).
 * Short plain text fits in a field; anything longer, multi-line or with characters that cannot be
 * seen goes in the card body with whitespace preserved, plus an escaped copy of invisible characters.
 */
export function typedTextCard(
  text: string,
  locale?: string,
): { fields: { label: string; value: string }[]; body?: string; details?: string; partial?: boolean } {
  const t = translator(locale);
  const fieldLabel = t("plugin.desktop.text");
  const lineBreaks = (text.match(/\r\n|\r|\n/g) ?? []).length;
  const invisible = (text.match(INVISIBLE) ?? []).length;
  // A field collapses runs of whitespace, so it is exact only for short single-spaced text.
  if (text.length <= 140 && invisible === 0 && !/[^\S ]|^ | $| {2}/.test(text)) {
    return { fields: [{ label: fieldLabel, value: text }] };
  }
  const summary = [
    t("plugin.desktop.characters", { count: text.length }),
    lineBreaks ? t("plugin.desktop.lineBreaks", { count: lineBreaks }) : "",
    invisible ? t("plugin.desktop.invisible", { count: invisible }) : "",
  ].filter(Boolean).join(", ");
  return {
    fields: [
      {
        label: fieldLabel,
        value: t("plugin.desktop.shownInFull", { summary }),
      },
    ],
    body: text,
    partial: true,
    details: invisible
      ? `${t("plugin.desktop.escapedCopy")}:\n${escapeInvisible(text)}`
      : undefined,
  };
}

export async function withSuppressedSyntheticInput<T>(estimatedMs: number, fn: () => Promise<T>): Promise<T> {
  const leaseId = randomUUID();
  await observerBridge.expectExternalInput(Date.now() + estimatedMs + 1_500, leaseId);
  try {
    return await fn();
  } finally {
    await observerBridge.expectExternalInput(undefined, leaseId);
  }
}

export function formatActionOutcome(verb: string, target: string, res: ADResult, live = false): { text: string; summary: string } {
  if (!res.ok) {
    const code = res.errorCode ? ` (${res.errorCode})` : "";
    const suggestion = res.error?.suggestion ? ` ${res.error.suggestion}` : "";
    const hint = res.needsFreshSnapshot
      ? " Take a fresh desktop_snapshot before retrying with updated qualified refs."
      : !live && res.errorCode === "POLICY_DENIED"
        ? ' Do not repeat the same call — check that "Allow pointer & keyboard control" is enabled in Skills → Computer Use & Fast-Forward or explain the blocker to the user.'
        : "";
    const msg = res.error?.message ?? "The desktop action did not succeed.";
    throw new DesktopCommandError(`${msg}${code}.${suggestion}${hint}`.trim(), res.errorCode);
  }
  const delivery = res.delivery ? ` [delivery: ${res.delivery}]` : "";
  const surfaces = Array.isArray(res.data?.surfaces) && res.data!.surfaces.length ? ` Open overlays: ${res.data!.surfaces.join(", ")}.` : "";
  const post = res.data?.post_state;
  const value = live && post && typeof post === "object" && "value" in post && typeof post.value === "string"
    ? ` Value now: "${scrubCardNumbers(cleanText(post.value, 120))}".`
    : "";
  // Live adds what the window shows now, or how to verify it, once the action has settled.
  const verifyHint = live
    ? value
    : res.delivery === "delivered_unverified"
      ? " Delivery was unverified — take a fresh desktop_snapshot to confirm the effect actually happened."
      : " Continue with other visible refs from the same snapshot, then take one desktop_snapshot to verify before submitting or declaring done.";
  return {
    text: `${verb} ${target}${live ? "" : " succeeded"}${delivery}.${surfaces}${verifyHint}`,
    summary: `${verb} ${cleanText(target, 50)}`,
  };
}

export type WindowCaptureTarget = { windowId?: string; app?: string; bundleId?: string };
export type RedactedCaptureOutcome = RedactedCapture | { errorCode: string; message: string } | null;

export class RedactedCaptureError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RedactedCaptureError";
  }
}

export interface CapturedScreenshotResult {
  image: ToolImageBlock;
  app: string;
  windowTitle?: string;
  windowId?: string;
  bounds?: WindowBounds;
  imageWidth?: number;
  imageHeight?: number;
  timingsMs?: CaptureTimingBreakdown;
}

export interface DesktopToolDeps {
  /** True while the native helper is available to return redacted window captures. */
  nativeCaptureReady: () => boolean;
  /** Optional check for whether passive Fast-Forward observation is currently active. */
  isObserving?: () => boolean;
  /** One redacted capture of a window (or frontmost window during observation), or null/error when unavailable. */
  captureRedacted: (maxSide: number, target?: WindowCaptureTarget) => Promise<RedactedCaptureOutcome>;
  /** Short bounded UI settle delay before taking an automatic post-action screenshot (default 120 ms). */
  postActionSettleMs?: number;
  /** Live uses its own fresh frame loop. Only the Live adapter supplies this per-call context. */
  liveDesktop?: {
    selectedApps: readonly string[];
    onSingleMatch?: (node: ADNode, target: DesktopTarget) => void;
    onInspected: (target: DesktopTarget) => void;
    onDispatched: (target: DesktopTarget, completed: number) => void;
  };
}

export const defaultToolDeps: DesktopToolDeps = {
  nativeCaptureReady: () => observerBridge.isComputerUseCaptureReady || observerBridge.isObserving,
  isObserving: () => observerBridge.isObserving,
  captureRedacted: async (maxSide, target) => {
    if (observerBridge.isComputerUseCaptureReady || target) {
      const outcome = await observerBridge.captureWindowScreenshot({
        windowId: target?.windowId,
        app: target?.app,
        bundleId: target?.bundleId,
        maxSide,
      });
      if (outcome) {
        if (!outcome.ok && outcome.errorCode === "UNSUPPORTED" && observerBridge.isObserving && !target?.windowId) {
          return observerBridge.captureRedactedScreenshot(maxSide);
        }
        return outcome.ok ? outcome.capture : { errorCode: outcome.errorCode, message: outcome.message };
      }
    }
    if (observerBridge.isObserving && !target?.windowId) {
      return observerBridge.captureRedactedScreenshot(maxSide);
    }
    return null;
  },
};

/**
 * True when a capture cannot go through the native helper, so password fields would not be masked.
 * review() uses it to show the "unredacted" card and run() uses it to decide which path is allowed,
 * so an unredacted capture only ever follows that card.
 */
export function needsUnredactedCapture(_appArg: string | undefined, settings: FastForwardSettings, deps: DesktopToolDeps): boolean {
  return !deps.nativeCaptureReady() || !settings.computerUseEnabled || settings.paused;
}

/** Formats concise window geometry + normalized coordinate guidance alongside captured screenshot images. */
export function formatScreenshotSummary(opts: {
  app: string;
  windowTitle?: string;
  windowId?: string;
  bounds?: WindowBounds;
  imageWidth?: number;
  imageHeight?: number;
  redacted: boolean;
}): string {
  const winTag = opts.windowId ? ` [window_id: ${opts.windowId}]` : "";
  const titleTag = opts.windowTitle ? ` — ${cleanText(opts.windowTitle, 80)}` : "";
  const sizeParts: string[] = [];
  if (opts.bounds) sizeParts.push(`window: ${Math.round(opts.bounds.width)}×${Math.round(opts.bounds.height)} pt`);
  if (opts.imageWidth && opts.imageHeight) sizeParts.push(`image: ${opts.imageWidth}×${opts.imageHeight} px`);
  const sizeInfo = sizeParts.length ? ` (${sizeParts.join(", ")})` : "";
  const kind = opts.redacted ? "a redacted" : "an unredacted";
  const coordNote = opts.windowId
    ? ` Normalized (x, y) in 0.0..1.0 maps across this exact window image (0,0 top-left to 1,1 bottom-right). Use desktop_click with window_id "${opts.windowId}", x, y (and optional modifiers like ["cmd"] or action: "drag"/"double_click"/"right_click") to act on visible cells or canvas items.`
    : "";
  return `Captured ${kind} screenshot of ${opts.app}${titleTag}${winTag}${sizeInfo} (held in memory only, not saved to disk).${coordNote}`;
}

/**
 * Redacted single-window capture through the native helper, held in RAM only. Fails closed with
 * a clear message instead of falling back to an unredacted capture when Screen Recording is missing,
 * a blocked app or terminal is targeted, Secure Input is active, an AXSecureTextField lacks bounds,
 * or the user has not allowed reading that app in this chat.
 */
export async function captureRedactedWindow(
  sessions: DesktopSessionManager,
  deps: DesktopToolDeps,
  chatId: string,
  settings: FastForwardSettings,
  expected?: DesktopTarget,
): Promise<CapturedScreenshotResult> {
  if (needsUnredactedCapture(undefined, settings, deps)) {
    throw new RedactedCaptureError(
      "UNAVAILABLE",
      "A redacted native capture is not available right now, so no screenshot was taken.",
    );
  }
  const captureStart = performance.now();
  const raw = await deps.captureRedacted(1600, expected ? { windowId: expected.windowId, app: expected.app, bundleId: expected.bundleId } : undefined);
  const captureMs = performance.now() - captureStart;
  if (!raw) {
    throw new RedactedCaptureError(
      "UNAVAILABLE",
      "A redacted capture is not available right now (Screen Recording may be off, Secure Input is on, or the window could not be matched), so no screenshot was taken.",
    );
  }
  if ("errorCode" in raw) {
    throw new RedactedCaptureError(raw.errorCode || "CAPTURE_FAILED", raw.message);
  }
  const capture = raw;
  if (!capture.jpegBase64) {
    throw new RedactedCaptureError("CAPTURE_FAILED", "No redacted screenshot data was returned.");
  }
  const app = capture.app?.trim();
  if (!app || typeof capture.windowTitle !== "string") {
    throw new RedactedCaptureError("UNIDENTIFIED", "The captured window could not be identified, so the screenshot was discarded.");
  }
  if (isBlockedBundleId(capture.bundleId, settings.extraBlockedBundleIds) || isBlockedAppName(app, settings.extraBlockedBundleIds)) {
    throw new RedactedCaptureError("BLOCKED", `Access to ${cleanText(app, 60)} is blocked for security and privacy, so the screenshot was discarded.`);
  }
  if (isUnswitchWindowTitle(capture.windowTitle, OWN_PORTS)) {
    throw new RedactedCaptureError("UNSWITCH_WINDOW", "Unswitch's own window is shown, so the screenshot was discarded. Bring the target app forward with desktop_switch_app first.");
  }
  if (expected) {
    const sameApp =
      expected.bundleId && capture.bundleId
        ? expected.bundleId.toLowerCase() === capture.bundleId.toLowerCase()
        : normalizeAppName(app) === normalizeAppName(expected.app);
    const normWinId = (id: string) => id.trim().replace(/^w-/, "");
    const sameWindow = !expected.windowId || !capture.windowId || normWinId(capture.windowId) === normWinId(expected.windowId);
    if (!sameApp || !sameWindow) {
      throw new RedactedCaptureError(
        "WINDOW_MISMATCH",
        sameApp
          ? `A different ${cleanText(app, 60)} window was captured instead of the requested window, so the screenshot was discarded.`
          : `${cleanText(app, 60)} was captured instead of ${cleanText(expected.app, 60)}, so the screenshot was discarded.`,
      );
    }
  }
  if (
    !sessions.hasReadConsent(chatId, app, capture.bundleId) &&
    !(settings.computerUseAccess === "full-control" && sessions.hasFullControlConsent?.(chatId))
  ) {
    throw new RedactedCaptureError(
      "NO_CONSENT",
      `${cleanText(app, 60)} has not been approved for reading in this chat, so the screenshot was discarded. Inspect it with desktop_snapshot (app or window_id) first so they can be asked.`,
    );
  }
  recordDesktopStepTiming({
    tool: "desktop_capture",
    outcome: "ok",
    screenshotAttached: true,
    durations: {
      captureMs,
      captureShareableMs: capture.timingsMs?.shareableMs,
      capturePreScanMs: capture.timingsMs?.preScanMs,
      captureImageMs: capture.timingsMs?.captureMs,
      capturePostScanMs: capture.timingsMs?.postScanMs,
      captureEncodeMs: capture.timingsMs?.encodeMs,
    },
  });
  return {
    image: { data: capture.jpegBase64, mimeType: "image/jpeg" },
    app,
    windowTitle: capture.windowTitle,
    windowId: capture.windowId ?? expected?.windowId,
    bounds: capture.bounds ?? expected?.bounds,
    imageWidth: capture.imageWidth,
    imageHeight: capture.imageHeight,
    ...(capture.timingsMs ? { timingsMs: capture.timingsMs } : {}),
  };
}

const DEFAULT_POST_ACTION_SETTLE_MS = 120;

/**
 * Attaches one redacted post-action screenshot to a successful desktop mutation result (Phase 1).
 * Uses strictly the redacted native path (never falls back to unredacted capture), requires read or
 * Full Control consent, and reports clearly when omitted.
 */
export async function attachPostActionScreenshot(
  sessions: DesktopSessionManager,
  deps: DesktopToolDeps,
  chatId: string,
  settings: FastForwardSettings,
  target: DesktopTarget,
  outcome: { text: string; summary: string; isError?: boolean },
  signal?: AbortSignal,
): Promise<{ text: string; summary: string; isError?: boolean; images?: ToolImageBlock[] }> {
  if (outcome.isError) return outcome;
  if (deps.liveDesktop) {
    // Report dispatch immediately. The next eligible Live frame verifies the effect.
    deps.liveDesktop.onDispatched(target, 1);
    return outcome;
  }
  const hasConsent =
    (sessions.hasReadConsent?.(chatId, target.app, target.bundleId) ?? false) ||
    (settings.computerUseAccess === "full-control" && (sessions.hasFullControlConsent?.(chatId) ?? false));
  if (!hasConsent) {
    return {
      ...outcome,
      text: `${outcome.text}\n\n[Post-action screenshot omitted: no read consent for ${cleanText(target.app, 60)}.]`,
    };
  }
  if (needsUnredactedCapture(undefined, settings, deps)) {
    return {
      ...outcome,
      text: `${outcome.text}\n\n[Post-action screenshot omitted: redacted capture is unavailable.]`,
    };
  }
  const settleMs = Math.max(0, Math.min(500, Math.round(deps.postActionSettleMs ?? DEFAULT_POST_ACTION_SETTLE_MS)));
  if (settleMs > 0) {
    try {
      await sleepAbortable(settleMs, signal);
    } catch {
      return outcome;
    }
  }
  if (signal?.aborted) return outcome;
  try {
    const shot = await captureRedactedWindow(sessions, deps, chatId, settings, target);
    return {
      ...outcome,
      text: `${outcome.text}\n\n${formatScreenshotSummary({ ...shot, redacted: true })}`,
      images: [shot.image],
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "redacted capture is unavailable.";
    return {
      ...outcome,
      text: `${outcome.text}\n\n[Post-action screenshot omitted: ${reason}]`,
    };
  }
}

/** Backwards-compatible wrapper used by desktop_snapshot(include_screenshot) and frontmost redacted captures. */
export async function captureRedactedFrontmost(
  sessions: DesktopSessionManager,
  deps: DesktopToolDeps,
  chatId: string,
  settings: FastForwardSettings,
  expected?: DesktopTarget,
): Promise<CapturedScreenshotResult> {
  return captureRedactedWindow(sessions, deps, chatId, settings, expected);
}

/**
 * Unredacted capture through agent-desktop, returned inline as base64 and never written to disk.
 * Only called after the user approved a card that said the capture is unredacted.
 */
export async function captureUnredactedScreenshot(
  sessions: DesktopSessionManager,
  chatId: string,
  settings: FastForwardSettings,
  opts: { app?: string; bundleId?: string; windowId?: string; signal?: AbortSignal } = {},
): Promise<{ image: ToolImageBlock; imageWidth?: number; imageHeight?: number }> {
  const res = await sessions.run(chatId, ["screenshot", ...(opts.windowId ? ["--window-id", opts.windowId] : opts.app ? ["--app", opts.app] : [])], {
    timeoutMs: 20_000,
    signal: opts.signal,
    activityLabel: opts.app ? `Capturing ${cleanText(opts.app, 28)}` : "Capturing screenshot",
  });
  const data = res.ok ? res.data : undefined;
  if (data && (opts.app || opts.windowId)) {
    confirmResultTarget(data, { app: opts.app, bundleId: opts.bundleId, windowId: opts.windowId }, { extraBlocked: settings.extraBlockedBundleIds, ownPorts: OWN_PORTS });
  }
  const b64 =
    (typeof data?.base64 === "string" && data.base64) ||
    (typeof data?.image === "string" && data.image) ||
    (typeof data?.png === "string" && data.png) ||
    (typeof data?.data === "string" && data.data) ||
    "";
  if (!b64) throw new Error(res.error?.message ?? "Could not capture a desktop screenshot. Nothing was saved to disk.");
  const width = typeof data?.width === "number" && Number.isFinite(data.width) && data.width > 0 ? data.width : undefined;
  const height = typeof data?.height === "number" && Number.isFinite(data.height) && data.height > 0 ? data.height : undefined;
  return {
    image: { data: b64.replace(/^data:image\/[a-z]+;base64,/, ""), mimeType: "image/png" },
    ...(width ? { imageWidth: width } : {}),
    ...(height ? { imageHeight: height } : {}),
  };
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableDelay(ms, signal, () => new Error("Desktop wait was stopped."));
}

export function textArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Formats a broker-issued commit-gate challenge into an approval card input using ONLY
 * broker-verified metadata (never model-supplied labels).
 */
export function buildCommitGateApproval(
  challenge: CommitGateChallenge,
  locale?: string,
): DesktopCommitApprovalInput {
  const t = translator(locale);
  const app = challenge.app;
  const label = challenge.targetLabel ?? "";
  const title =
    label && (challenge.reasonCode === "destructive_label" || challenge.reasonCode === "unlabeled_button")
      ? t("plugin.desktop.commitConfirmButton", { label, app })
      : t("plugin.desktop.commitConfirmTitle", { action: challenge.verb, app });

  let reasonText: string;
  switch (challenge.reasonCode) {
    case "destructive_label":
      reasonText = t("plugin.desktop.commitReasonDestructive", { phrase: challenge.matchedPhrase ?? label });
      break;
    case "unlabeled_button":
      reasonText = t("plugin.desktop.commitReasonUnlabeled");
      break;
    case "commit_key":
      reasonText = t("plugin.desktop.commitReasonKey", { app });
      break;
    case "commit_newline":
      reasonText = t("plugin.desktop.commitReasonNewline", { app });
      break;
    case "coordinate_uninspected":
      reasonText = t("plugin.desktop.commitReasonCoordinate");
      break;
    case "inspection_failed":
      reasonText = t("plugin.desktop.commitReasonInspectFailed");
      break;
  }

  const fields: DesktopCommitApprovalInput["fields"] = [
    { label: t("plugin.desktop.app"), value: app, source: "server" },
    ...(challenge.windowTitle ? [{ label: t("plugin.desktop.window"), value: challenge.windowTitle, source: "server" as const }] : []),
    ...(label ? [{ label: t("plugin.desktop.target"), value: challenge.elementRole ? `${label} (${challenge.elementRole})` : label, source: "server" as const }] : []),
    { label: t("plugin.desktop.action"), value: challenge.verb, source: "server" },
    { label: t("plugin.desktop.safetyCheck"), value: reasonText, source: "server" },
  ];

  return {
    kind: challenge.actionKind,
    title,
    fields,
    expiresAt: challenge.expiresAt,
    ...(app ? { desktopSession: { app, scope: "commit-gate" as const } } : {}),
  };
}

/** Attach the actual input for the ephemeral Live card, including one field of a multi-field fill. */
export function makeCommitConfirmer(
  ctx: ToolContext,
  locale?: string,
  signal?: AbortSignal,
  liveInput?: { keys: string } | { text: string; ref: string },
): ((challenge: CommitGateChallenge) => Promise<{ approved: true; allowSession?: boolean } | { approved: false; reason: string }>) | undefined {
  const requestApproval = ctx.requestDesktopCommitApproval;
  if (!requestApproval) return undefined;
  return (challenge) => {
    const card = buildCommitGateApproval(challenge, locale);
    if (liveInput) {
      const t = translator(locale);
      if ("keys" in liveInput) {
        card.fields.push({ label: t("plugin.desktop.keys"), value: liveInput.keys });
      } else {
        const text = typedTextCard(liveInput.text, locale);
        card.fields.push({ label: t("plugin.desktop.field"), value: liveInput.ref }, ...text.fields);
        card.body = text.body;
        card.details = text.details;
      }
    }
    return requestApproval(card, signal);
  };
}
