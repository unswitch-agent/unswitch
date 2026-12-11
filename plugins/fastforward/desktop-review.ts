import { randomUUID } from "node:crypto";
import { ownPorts } from "../../shared/brand.ts";
import type { ActionKind } from "../../shared/types.ts";
import { INVISIBLE } from "../../server/connectors/review-card.ts";
import { abortableDelay } from "../../server/core/delay.ts";
import type { Review, ToolImageBlock } from "../../server/core/tools.ts";
import { type ADResult, confirmResultTarget, DesktopSessionManager, type DesktopTarget, type WindowBounds } from "./core/agent-desktop.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isUnswitchWindowTitle,
  normalizeAppName,
} from "../../server/desktop/guardrails.ts";
import { observerBridge, type RedactedCapture } from "./observer-bridge.ts";
import { type FastForwardSettings } from "./settings.ts";

export const OWN_PORTS: readonly number[] = ownPorts();

const DELETE_PHRASES = new Set([
  "delete",
  "remove",
  "erase",
  "empty trash",
  "don't save",
  "dont save",
  "discard",
  "uninstall",
  "move to trash",
  "overwrite",
  "reset",
  "revoke",
  "wipe",
  "force quit",
  // Localized (pt-BR) destructive delete-class phrases
  "excluir",
  "apagar",
  "remover",
  "esvaziar lixeira",
  "não salvar",
  "descartar",
  "desinstalar",
  "mover para lixeira",
  "sobrescrever",
  "redefinir",
  "revogar",
  "forçar encerramento",
]);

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
  const pt = input.locale === "pt-BR";
  if (settings.computerUseAccess === "read-only") {
    return {
      outcome: "refuse",
      reason: pt
        ? "O Uso do Computador está definido como Somente leitura em Habilidades e Plugins → Uso do Computador e Fast-Forward, então nada foi alterado."
        : "Computer Use is set to Read only in Skills & Plugins → Computer Use & Fast-Forward, so nothing was changed on your desktop.",
    };
  }

  if (settings.computerUseAccess === "full-control" && opts?.fullControlApproved) {
    return { outcome: "allow" };
  }

  const isRisky = Boolean(input.destructivePhrase || input.riskyReason);
  if (isRisky || input.alwaysAsk || settings.computerUseAccess === "ask-every" || settings.computerUseAccess === "full-control") {
    const fields = [...input.fields];
    const safetyLabel = pt ? "Verificação de segurança" : "Safety check";
    if (input.destructivePhrase) {
      fields.push({
        label: safetyLabel,
        value: pt
          ? `Correspondeu a "${input.destructivePhrase}" — confirmação obrigatória`
          : `Matched "${input.destructivePhrase}" — confirmation required`,
      });
    } else if (input.riskyReason) {
      fields.push({ label: safetyLabel, value: input.riskyReason });
    }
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
  const pt = locale === "pt-BR";
  const fieldLabel = pt ? "Texto" : "Text";
  const lineBreaks = (text.match(/\r\n|\r|\n/g) ?? []).length;
  const invisible = (text.match(INVISIBLE) ?? []).length;
  // A field collapses runs of whitespace, so it is exact only for short single-spaced text.
  if (text.length <= 140 && invisible === 0 && !/[^\S ]|^ | $| {2}/.test(text)) {
    return { fields: [{ label: fieldLabel, value: text }] };
  }
  const summary = pt
    ? [
        `${text.length} caracteres`,
        lineBreaks ? `${lineBreaks} quebra${lineBreaks === 1 ? "" : "s"} de linha` : "",
        invisible ? `${invisible} caractere${invisible === 1 ? "" : "s"} invisíve${invisible === 1 ? "l" : "is"} ou de controle` : "",
      ]
        .filter(Boolean)
        .join(", ")
    : [
        `${text.length} characters`,
        lineBreaks ? `${lineBreaks} line break${lineBreaks === 1 ? "" : "s"}` : "",
        invisible ? `${invisible} invisible or control character${invisible === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(", ");
  return {
    fields: [
      {
        label: fieldLabel,
        value: pt
          ? `${summary} — mostrado por completo abaixo, exatamente como será digitado`
          : `${summary} — shown in full below, exactly as it will be typed`,
      },
    ],
    body: text,
    partial: true,
    details: invisible
      ? `${pt ? "Cópia escapada (mostra os caracteres que não podem ser vistos)" : "Escaped copy (shows the characters that cannot be seen)"}:\n${escapeInvisible(text)}`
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

export function formatActionOutcome(verb: string, target: string, res: ADResult): { text: string; summary: string } {
  if (!res.ok) {
    const code = res.errorCode ? ` (${res.errorCode})` : "";
    const suggestion = res.error?.suggestion ? ` ${res.error.suggestion}` : "";
    const hint = res.needsFreshSnapshot
      ? " Take a fresh desktop_snapshot before retrying with updated qualified refs."
      : res.errorCode === "POLICY_DENIED"
        ? ' Do not repeat the same call — check that "Allow pointer & keyboard control" is enabled in Skills → Computer Use & Fast-Forward or explain the blocker to the user.'
        : "";
    const msg = res.error?.message ?? "The desktop action did not succeed.";
    throw new Error(`${msg}${code}.${suggestion}${hint}`.trim());
  }
  const delivery = res.delivery ? ` [delivery: ${res.delivery}]` : "";
  const surfaces = Array.isArray(res.data?.surfaces) && res.data!.surfaces.length ? ` Open overlays: ${res.data!.surfaces.join(", ")}.` : "";
  const verifyHint =
    res.delivery === "delivered_unverified"
      ? " Delivery was unverified — take a fresh desktop_snapshot to confirm the effect actually happened."
      : " Continue with other visible refs from the same snapshot, then take one desktop_snapshot to verify before submitting or declaring done.";
  return {
    text: `${verb} ${target} succeeded${delivery}.${surfaces}${verifyHint}`,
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
}

export interface DesktopToolDeps {
  /** True while the native helper is available to return redacted window captures. */
  nativeCaptureReady: () => boolean;
  /** Optional check for whether passive Fast-Forward observation is currently active. */
  isObserving?: () => boolean;
  /** One redacted capture of a window (or frontmost window during observation), or null/error when unavailable. */
  captureRedacted: (maxSide: number, target?: WindowCaptureTarget) => Promise<RedactedCaptureOutcome>;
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
  const raw = await deps.captureRedacted(1600, expected ? { windowId: expected.windowId, app: expected.app, bundleId: expected.bundleId } : undefined);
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
    const sameWindow = !expected.windowId || !capture.windowId || capture.windowId === expected.windowId;
    if (!sameApp || !sameWindow) {
      throw new RedactedCaptureError(
        "WINDOW_MISMATCH",
        `${cleanText(app, 60)} was captured instead of ${cleanText(expected.app, 60)}, so the screenshot was discarded.`,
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
  return {
    image: { data: capture.jpegBase64, mimeType: "image/jpeg" },
    app,
    windowTitle: capture.windowTitle,
    windowId: capture.windowId ?? expected?.windowId,
    bounds: capture.bounds ?? expected?.bounds,
    imageWidth: capture.imageWidth,
    imageHeight: capture.imageHeight,
  };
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
