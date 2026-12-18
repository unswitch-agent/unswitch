import { createHash, randomBytes } from "node:crypto";
import type { HostPlatform } from "../../shared/host-platform.ts";
import { DELETE_PHRASES } from "../desktop/action-phrases.ts";
import type { DesktopTarget, WindowBounds } from "../desktop/agent-desktop-parse.ts";
import {
  cleanText,
  isBrowserApp,
  matchBlockedMenuPhrase,
  matchDestructivePhrase,
  normalizeAppName,
} from "../desktop/guardrails.ts";
import type { DesktopCommand } from "./desktop-command.ts";
import { desktopTargetKey } from "./desktop-inventory.ts";

export interface CommitElementInspection {
  ok: boolean;
  errorCode?: string;
  role?: string;
  subrole?: string;
  label?: string;
  isSecure?: boolean;
  isButtonLike?: boolean;
  isCanvasLike?: boolean;
  focusedRole?: string;
  focusedSubrole?: string;
  focusedLabel?: string;
  focusedIsEditable?: boolean;
  defaultButtonLabel?: string;
  windowTitle?: string;
  pid?: number;
}

export interface InspectTargetRequest {
  pid: number;
  bundleId?: string;
  appName?: string;
  windowTitle?: string;
  bounds?: WindowBounds;
  x?: number;
  y?: number;
}

export type CommitGateReasonCode =
  | "destructive_label"
  | "unlabeled_button"
  | "commit_key"
  | "commit_newline"
  | "coordinate_uninspected"
  | "inspection_failed";

export interface CommitGateChallenge {
  kind: "commit_gate";
  token: string;
  expiresAt: number;
  actionKind: "send" | "delete" | "write";
  reasonCode: CommitGateReasonCode;
  matchedPhrase?: string;
  elementRole?: string;
  targetLabel?: string;
  app: string;
  windowTitle?: string;
  verb: string;
}

export type CommitGateDecision =
  | { outcome: "allow" }
  | { outcome: "refuse"; reason: string }
  | {
      outcome: "confirm";
      actionKind: "send" | "delete" | "write";
      reasonCode: CommitGateReasonCode;
      matchedPhrase?: string;
      elementRole?: string;
      targetLabel?: string;
      elementSignature: string;
      actionSignature: string;
    };

export interface CommitRefMetadata {
  role?: string;
  label?: string;
  tabSwitchOnly?: boolean;
}

export interface EvaluateDesktopCommitInput {
  cmd: DesktopCommand;
  target: DesktopTarget;
  hostPlatform: HostPlatform;
  refMeta?: CommitRefMetadata;
  toRefMeta?: CommitRefMetadata;
  stdinText?: string;
  inspection?: CommitElementInspection;
  screenPoint?: { x: number; y: number };
}

export const COMMIT_TOKEN_TTL_MS = 90_000;
const MAX_ACTIVE_COMMIT_TOKENS = 64;
const REF_ACTIVATIONS = new Set(["click", "double-click", "triple-click", "right-click", "select", "mouse-click"]);

const BUTTON_LIKE_ROLES = new Set([
  "button",
  "axbutton",
  "menuitem",
  "axmenuitem",
  "menubutton",
  "axmenubutton",
  "popupbutton",
  "axpopupbutton",
  "link",
  "axlink",
  "submit",
  "toolbarbutton",
]);

const MESSAGING_OR_MAIL_APPS = new Set([
  "mail",
  "apple mail",
  "messages",
  "slack",
  "discord",
  "whatsapp",
  "telegram",
  "signal",
  "microsoft teams",
  "teams",
  "microsoft outlook",
  "outlook",
  "spark",
  "mimestream",
  "thunderbird",
  "messenger",
  "front",
  "superhuman",
]);

const MESSAGING_OR_MAIL_BUNDLES = new Set([
  "com.apple.mail",
  "com.apple.mobilesms",
  "com.tinyspeck.slackmacgap",
  "com.hnc.discord",
  "net.whatsapp.whatsapp",
  "desktop.whatsapp",
  "ru.keepcoder.telegram",
  "org.whispersystems.signal-desktop",
  "com.microsoft.teams",
  "com.microsoft.teams2",
  "com.microsoft.outlook",
  "com.readdle.smartemail-macos",
  "com.readdle.sparkdesktop",
  "com.mimestream.mimestream",
  "org.mozilla.thunderbird",
  "com.facebook.archon",
]);

const SPREADSHEET_OR_EDITOR_TITLE_RE =
  /\b(google\s+sheets|google\s+docs|google\s+slides|excel|spreadsheet|numbers|notion|obsidian|figma|miro|excalidraw|code\s+editor|playground)\b/i;

const COMMIT_WEB_TITLE_RE =
  /\b(gmail|inbox|mail|outlook|fastmail|proton\s*mail|slack|discord|whatsapp|telegram|messages|messenger|teams|checkout|check\s*out|cart|basket|payment|billing|place\s+order|order\s+summary|purchase|compose|reply|publish|pull\s+request|merge\s+request|deploy|transfer|wire|bank)\b/i;

export function isButtonLikeRole(role: string | undefined): boolean {
  if (!role) return false;
  const normalized = role.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return BUTTON_LIKE_ROLES.has(normalized);
}

export function isMessagingOrMailApp(app: string | undefined, bundleId?: string): boolean {
  if (bundleId && MESSAGING_OR_MAIL_BUNDLES.has(bundleId.trim().toLowerCase())) return true;
  const norm = normalizeAppName(app);
  if (!norm) return false;
  return MESSAGING_OR_MAIL_APPS.has(norm);
}

export function isCommitWebContext(windowTitle: string | undefined): boolean {
  if (!windowTitle) return false;
  if (SPREADSHEET_OR_EDITOR_TITLE_RE.test(windowTitle)) return false;
  return COMMIT_WEB_TITLE_RE.test(windowTitle);
}

function phraseActionKind(phrase: string): "send" | "delete" {
  return DELETE_PHRASES.has(phrase.toLowerCase()) ? "delete" : "send";
}

function digestParts(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

/** Whether broker AX inspection is needed before deciding this command in Full Control. */
export function needsCommitInspection(cmd: DesktopCommand, stdinText?: string, live = false): { needed: boolean; includePoint: boolean } {
  if (cmd.verb === "mouse-click" && !cmd.ref && cmd.relPoint) {
    return { needed: true, includePoint: true };
  }
  if (cmd.verb === "press") {
    const k = (cmd.normalizedKey ?? "").toLowerCase();
    const needed = k === "return" || k === "space" || (live && (k === "cmd+return" || k === "ctrl+return"));
    return { needed, includePoint: false };
  }
  if ((cmd.verb === "type" || cmd.verb === "type-text") && typeof stdinText === "string" && /[\r\n]/.test(stdinText)) {
    return { needed: true, includePoint: false };
  }
  return { needed: false, includePoint: false };
}

function missingLiveRole(role: string | undefined): boolean {
  const name = role?.trim();
  return !name || /^(?:ax)?(?:unknown|element)$/i.test(name);
}

/** A failed AX hit test can report a canvas without any role. A real cell or
 * drawing surface has a role, even when it has no text. Buttons also need a label. */
export function identifiedLiveControl(control: CommitRefMetadata & { isButtonLike?: boolean }): boolean {
  if (missingLiveRole(control.role)) return false;
  if (!control.isButtonLike && !isButtonLikeRole(control.role)) return true;
  return /[\p{L}\p{N}]/u.test(control.label ?? "");
}

/** Explain a refused click only. A commit warning or an ambiguous button stays blocked. */
export function unverifiedLiveClick(input: EvaluateDesktopCommitInput, decision: CommitGateDecision): boolean {
  if (decision.outcome !== "allow") return false;
  const { cmd, refMeta, inspection } = input;
  if (cmd.ref) return REF_ACTIVATIONS.has(cmd.verb) && !refMeta?.tabSwitchOnly && missingLiveRole(refMeta?.role);
  return cmd.verb === "mouse-click" && inspection?.ok === true && !inspection.isSecure &&
    !inspection.isButtonLike && missingLiveRole(inspection.role);
}

/** Live has no per-action card to resolve uncertainty. Even with commit consent,
 * a generic warning (including one inferred from the app title alone) stays manual. */
export function liveActionAllowed(input: EvaluateDesktopCommitInput, decision: CommitGateDecision, allowCommits: boolean): boolean {
  if (decision.outcome === "refuse") return false;
  if (decision.outcome === "confirm" && (!allowCommits || !decision.matchedPhrase ||
      (decision.reasonCode !== "destructive_label" && decision.reasonCode !== "commit_key" && decision.reasonCode !== "commit_newline"))) {
    return false;
  }
  const { cmd, refMeta, inspection, stdinText } = input;
  if (cmd.ref && REF_ACTIVATIONS.has(cmd.verb)) {
    return Boolean(refMeta && (refMeta.tabSwitchOnly || identifiedLiveControl(refMeta)));
  }
  const check = needsCommitInspection(cmd, stdinText, true);
  if (!check.needed) return true;
  if (!inspection?.ok || inspection.isSecure) return false;
  if (check.includePoint) return identifiedLiveControl(inspection);
  if (matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole) ||
      matchBlockedMenuPhrase(inspection.defaultButtonLabel, "AXButton")) return false;
  return identifiedLiveControl({ role: inspection.focusedRole, label: inspection.focusedLabel });
}

function evaluateReturnCommit(
  cmd: DesktopCommand,
  target: DesktopTarget,
  inspection: CommitElementInspection | undefined,
  reasonCode: "commit_key" | "commit_newline",
  stdinDigest?: string,
): CommitGateDecision {
  const effectiveTitle = inspection?.windowTitle || target.windowTitle;
  const baseActionSig = digestParts([cmd.verb, cmd.normalizedKey ?? "", cmd.ref ?? "", stdinDigest ?? ""]);

  if (inspection?.ok) {
    if (inspection.isSecure) {
      return { outcome: "refuse", reason: "Refused submitting input in a password or secure field." };
    }
    const blockedFocused = matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole);
    if (blockedFocused) {
      return { outcome: "refuse", reason: `Action "${blockedFocused}" is blocked for safety.` };
    }
    const focusedPhrase = matchDestructivePhrase(inspection.focusedLabel);
    if (focusedPhrase) {
      return {
        outcome: "confirm",
        actionKind: phraseActionKind(focusedPhrase),
        reasonCode,
        matchedPhrase: focusedPhrase,
        elementRole: inspection.focusedRole,
        targetLabel: inspection.focusedLabel,
        elementSignature: digestParts(["focused", inspection.focusedRole ?? "", inspection.focusedLabel ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    }
    const defaultBtnPhrase = matchDestructivePhrase(inspection.defaultButtonLabel);
    if (defaultBtnPhrase) {
      return {
        outcome: "confirm",
        actionKind: phraseActionKind(defaultBtnPhrase),
        reasonCode,
        matchedPhrase: defaultBtnPhrase,
        elementRole: "AXButton",
        targetLabel: inspection.defaultButtonLabel,
        elementSignature: digestParts(["default-button", inspection.defaultButtonLabel ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    }
    if (isButtonLikeRole(inspection.focusedRole) && !inspection.focusedLabel?.trim()) {
      return {
        outcome: "confirm",
        actionKind: "write",
        reasonCode: "unlabeled_button",
        elementRole: inspection.focusedRole,
        elementSignature: digestParts(["focused-unlabeled", inspection.focusedRole ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    }
  }

  if (isMessagingOrMailApp(target.app, target.bundleId)) {
    return {
      outcome: "confirm",
      actionKind: "send",
      reasonCode,
      targetLabel: effectiveTitle || target.app,
      elementSignature: digestParts(["messaging-app", target.bundleId ?? target.app, effectiveTitle ?? ""]),
      actionSignature: baseActionSig,
    };
  }
  if (isBrowserApp(target.app, target.bundleId) && isCommitWebContext(effectiveTitle)) {
    return {
      outcome: "confirm",
      actionKind: "send",
      reasonCode,
      targetLabel: effectiveTitle || target.app,
      elementSignature: digestParts(["commit-web", target.bundleId ?? target.app, effectiveTitle ?? ""]),
      actionSignature: baseActionSig,
    };
  }
  return { outcome: "allow" };
}

/**
 * Broker-owned classifier for committing desktop actions in Full Control.
 * Never consumes model-supplied descriptions; evaluates only broker-owned snapshot metadata,
 * validated CLI arguments, live AX inspection output, and buffered stdin bytes.
 */
export function evaluateDesktopCommit(input: EvaluateDesktopCommitInput): CommitGateDecision {
  const { cmd, target, hostPlatform, refMeta, toRefMeta, stdinText, inspection, screenPoint } = input;

  // Browser tab-switching refs are read/navigation actions.
  if (refMeta?.tabSwitchOnly) return { outcome: "allow" };

  // 1) Ref-based pointer/select interactions (uses broker's own recorded snapshot ref metadata).
  if (cmd.ref && REF_ACTIVATIONS.has(cmd.verb)) {
    const role = refMeta?.role;
    const label = cleanText(refMeta?.label ?? "", Infinity);
    const optionText = cmd.verb === "select" ? cleanText(cmd.selectOption ?? "", Infinity) : "";
    const blocked = matchBlockedMenuPhrase(label, role) ?? (optionText ? matchBlockedMenuPhrase(optionText, "menuitem") : null);
    if (blocked) {
      return { outcome: "refuse", reason: `Action "${blocked}" is blocked for safety.` };
    }
    const phrase = matchDestructivePhrase(label) ?? (optionText ? matchDestructivePhrase(optionText) : null);
    const actionSig = digestParts([cmd.verb, cmd.ref, cmd.selectOption ?? "", cmd.button ?? "", cmd.count ?? 1, cmd.modifiers ?? []]);
    const elemSig = digestParts(["ref", cmd.ref, role ?? "", refMeta?.label ?? ""]);
    if (phrase) {
      return {
        outcome: "confirm",
        actionKind: phraseActionKind(phrase),
        reasonCode: "destructive_label",
        matchedPhrase: phrase,
        elementRole: role,
        targetLabel: refMeta?.label || cmd.selectOption || cmd.ref,
        elementSignature: elemSig,
        actionSignature: actionSig,
      };
    }
    if (isButtonLikeRole(role) && !label) {
      return {
        outcome: "confirm",
        actionKind: "write",
        reasonCode: "unlabeled_button",
        elementRole: role,
        targetLabel: cmd.ref,
        elementSignature: elemSig,
        actionSignature: actionSig,
      };
    }
    return { outcome: "allow" };
  }

  // 2) Coordinate clicks (`mouse-click` without `--ref`).
  if (cmd.verb === "mouse-click" && !cmd.ref) {
    const pt = screenPoint ?? { x: Math.round((cmd.relPoint?.x ?? 0) * 1000), y: Math.round((cmd.relPoint?.y ?? 0) * 1000) };
    const actionSig = digestParts([cmd.verb, cmd.window ?? "", pt.x, pt.y, cmd.button ?? "", cmd.count ?? 1, cmd.modifiers ?? []]);

    // Without a hit test, ask about every coordinate click: Linux, and Windows outside Live Desktop (Rule 7).
    if (hostPlatform !== "darwin" && !(hostPlatform === "win32" && inspection)) {
      return {
        outcome: "confirm",
        actionKind: "write",
        reasonCode: "coordinate_uninspected",
        targetLabel: `${target.app} (${cmd.relPoint ? `${cmd.relPoint.x.toFixed(2)}, ${cmd.relPoint.y.toFixed(2)}` : `${pt.x},${pt.y}`})`,
        elementSignature: digestParts(["coord-nonmac", target.windowId ?? "", pt.x, pt.y]),
        actionSignature: actionSig,
      };
    }
    if (!inspection || !inspection.ok) {
      return {
        outcome: "confirm",
        actionKind: "write",
        reasonCode: "inspection_failed",
        targetLabel: `${target.app} (${cmd.relPoint ? `${cmd.relPoint.x.toFixed(2)}, ${cmd.relPoint.y.toFixed(2)}` : `${pt.x},${pt.y}`})`,
        elementSignature: digestParts(["coord-failed", target.windowId ?? "", pt.x, pt.y, inspection?.errorCode ?? "unknown"]),
        actionSignature: actionSig,
      };
    }
    if (inspection.isSecure) {
      return { outcome: "refuse", reason: "Refused clicking a password or secure field." };
    }
    const label = cleanText(inspection.label ?? "", Infinity);
    const role = inspection.role;
    const blocked = matchBlockedMenuPhrase(label, role);
    if (blocked) {
      return { outcome: "refuse", reason: `Action "${blocked}" is blocked for safety.` };
    }
    const elemSig = digestParts(["coord-ax", target.windowId ?? "", pt.x, pt.y, role ?? "", inspection.label ?? ""]);
    const phrase = matchDestructivePhrase(label);
    if (phrase) {
      return {
        outcome: "confirm",
        actionKind: phraseActionKind(phrase),
        reasonCode: "destructive_label",
        matchedPhrase: phrase,
        elementRole: role,
        targetLabel: inspection.label,
        elementSignature: elemSig,
        actionSignature: actionSig,
      };
    }
    const buttonLike = inspection.isButtonLike === true || isButtonLikeRole(role);
    if (buttonLike && !label) {
      return {
        outcome: "confirm",
        actionKind: "write",
        reasonCode: "unlabeled_button",
        elementRole: role,
        elementSignature: elemSig,
        actionSignature: actionSig,
      };
    }
    // Open canvas / non-button / benign labeled controls proceed without pausing.
    return { outcome: "allow" };
  }

  // 3) Drag onto a destructive target ref (e.g. Trash / Delete drop target).
  if (cmd.verb === "drag" && cmd.toRef && toRefMeta) {
    const label = cleanText(toRefMeta.label ?? "", Infinity);
    const phrase = matchDestructivePhrase(label);
    if (phrase) {
      return {
        outcome: "confirm",
        actionKind: phraseActionKind(phrase),
        reasonCode: "destructive_label",
        matchedPhrase: phrase,
        elementRole: toRefMeta.role,
        targetLabel: toRefMeta.label || cmd.toRef,
        elementSignature: digestParts(["drag-to", cmd.toRef, toRefMeta.role ?? "", toRefMeta.label ?? ""]),
        actionSignature: digestParts(["drag", cmd.ref ?? cmd.fromRelPoint ?? "", cmd.toRef]),
      };
    }
    return { outcome: "allow" };
  }

  // 4) Keyboard presses (`press`).
  if (cmd.verb === "press") {
    const keyNorm = (cmd.normalizedKey ?? "").toLowerCase();
    if (keyNorm === "cmd+return" || keyNorm === "ctrl+return") {
      return {
        outcome: "confirm",
        actionKind: "send",
        reasonCode: "commit_key",
        matchedPhrase: keyNorm,
        targetLabel: target.windowTitle || target.app,
        elementSignature: digestParts(["chord", target.windowId ?? "", target.windowTitle ?? ""]),
        actionSignature: digestParts(["press", keyNorm, cmd.window ?? ""]),
      };
    }
    if (keyNorm === "return") {
      return evaluateReturnCommit(cmd, target, inspection, "commit_key");
    }
    if (keyNorm === "space") {
      if (inspection?.ok) {
        const blocked = matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole);
        if (blocked) {
          return { outcome: "refuse", reason: `Action "${blocked}" is blocked for safety.` };
        }
        if (isButtonLikeRole(inspection.focusedRole)) {
          const label = cleanText(inspection.focusedLabel ?? "", Infinity);
          const phrase = matchDestructivePhrase(label);
          const actionSig = digestParts(["press", "space", cmd.window ?? ""]);
          if (phrase) {
            return {
              outcome: "confirm",
              actionKind: phraseActionKind(phrase),
              reasonCode: "commit_key",
              matchedPhrase: phrase,
              elementRole: inspection.focusedRole,
              targetLabel: inspection.focusedLabel,
              elementSignature: digestParts(["space-focused", inspection.focusedRole ?? "", inspection.focusedLabel ?? ""]),
              actionSignature: actionSig,
            };
          }
          if (!label) {
            return {
              outcome: "confirm",
              actionKind: "write",
              reasonCode: "unlabeled_button",
              elementRole: inspection.focusedRole,
              elementSignature: digestParts(["space-unlabeled", inspection.focusedRole ?? ""]),
              actionSignature: actionSig,
            };
          }
        }
      }
      return { outcome: "allow" };
    }
    return { outcome: "allow" };
  }

  // 5) Typed text, including keystrokes sent directly by the Windows Live launcher.
  if ((cmd.verb === "type" || cmd.verb === "type-text") && typeof stdinText === "string" && /[\r\n]/.test(stdinText)) {
    const stdinDigest = digestParts([stdinText]);
    return evaluateReturnCommit(cmd, target, inspection, "commit_newline", stdinDigest);
  }

  return { outcome: "allow" };
}

interface StoredCommitToken {
  scopeId: string;
  windowKey: string;
  elementSignature: string;
  actionSignature: string;
  expiresAt: number;
}

/** Single-use broker-issued tokens bound to scope, live window identity, element signature, and action. */
export class CommitTokenStore {
  private readonly tokens = new Map<string, StoredCommitToken>();

  private prune(now: number): void {
    for (const [token, rec] of this.tokens) {
      if (rec.expiresAt <= now) this.tokens.delete(token);
    }
    while (this.tokens.size >= MAX_ACTIVE_COMMIT_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest === undefined) break;
      this.tokens.delete(oldest);
    }
  }

  issue(
    binding: Omit<StoredCommitToken, "expiresAt">,
    ttlMs = COMMIT_TOKEN_TTL_MS,
    now = Date.now(),
  ): { token: string; expiresAt: number } {
    this.prune(now);
    const token = randomBytes(24).toString("hex");
    const expiresAt = now + ttlMs;
    this.tokens.set(token, { ...binding, expiresAt });
    return { token, expiresAt };
  }

  consume(
    token: string | undefined,
    expected: Omit<StoredCommitToken, "expiresAt">,
    now = Date.now(),
  ): boolean {
    if (!token || !/^[a-f0-9]{48}$/.test(token)) return false;
    const rec = this.tokens.get(token);
    if (!rec) return false;
    if (rec.expiresAt <= now) {
      this.tokens.delete(token);
      return false;
    }
    if (
      rec.scopeId !== expected.scopeId ||
      rec.windowKey !== expected.windowKey ||
      rec.elementSignature !== expected.elementSignature ||
      rec.actionSignature !== expected.actionSignature
    ) {
      return false;
    }
    // Single-use: consume atomically before allowing dispatch.
    this.tokens.delete(token);
    return true;
  }

  eraseScope(scopeId: string): void {
    for (const [token, rec] of this.tokens) {
      if (rec.scopeId === scopeId) this.tokens.delete(token);
    }
  }

  clear(): void {
    this.tokens.clear();
  }
}

export function buildCommitGateChallenge(
  decision: Extract<CommitGateDecision, { outcome: "confirm" }>,
  issued: { token: string; expiresAt: number },
  target: DesktopTarget,
  verb: string,
): CommitGateChallenge {
  return {
    kind: "commit_gate",
    token: issued.token,
    expiresAt: issued.expiresAt,
    actionKind: decision.actionKind,
    reasonCode: decision.reasonCode,
    ...(decision.matchedPhrase ? { matchedPhrase: decision.matchedPhrase } : {}),
    ...(decision.elementRole ? { elementRole: decision.elementRole } : {}),
    ...(decision.targetLabel ? { targetLabel: decision.targetLabel } : {}),
    app: target.app,
    ...(target.windowTitle ? { windowTitle: target.windowTitle } : {}),
    verb,
  };
}

export function parseCommitGateChallenge(details: unknown): CommitGateChallenge | null {
  if (!details || typeof details !== "object") return null;
  const d = details as Record<string, unknown>;
  if (d.kind !== "commit_gate") return null;
  if (typeof d.token !== "string" || !/^[a-f0-9]{48}$/.test(d.token)) return null;
  if (typeof d.expiresAt !== "number" || !Number.isFinite(d.expiresAt)) return null;
  if (d.actionKind !== "send" && d.actionKind !== "delete" && d.actionKind !== "write") return null;
  if (
    d.reasonCode !== "destructive_label" &&
    d.reasonCode !== "unlabeled_button" &&
    d.reasonCode !== "commit_key" &&
    d.reasonCode !== "commit_newline" &&
    d.reasonCode !== "coordinate_uninspected" &&
    d.reasonCode !== "inspection_failed"
  ) {
    return null;
  }
  if (typeof d.app !== "string" || !d.app.trim() || typeof d.verb !== "string" || !d.verb.trim()) return null;
  return {
    kind: "commit_gate",
    token: d.token,
    expiresAt: d.expiresAt,
    actionKind: d.actionKind,
    reasonCode: d.reasonCode,
    ...(typeof d.matchedPhrase === "string" ? { matchedPhrase: d.matchedPhrase } : {}),
    ...(typeof d.elementRole === "string" ? { elementRole: d.elementRole } : {}),
    ...(typeof d.targetLabel === "string" ? { targetLabel: d.targetLabel } : {}),
    app: d.app,
    ...(typeof d.windowTitle === "string" ? { windowTitle: d.windowTitle } : {}),
    verb: d.verb,
  };
}

export function commitWindowKey(target: DesktopTarget): string {
  return desktopTargetKey({ ...target, bounds: undefined });
}
