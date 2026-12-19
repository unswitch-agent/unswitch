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
import {
  wasmEvaluateDesktopCommit,
  type WasmCommitRefuseCode,
  type WasmCommitTargetSource,
  type WasmDesktopCommitInput,
  type WasmPhraseKind,
} from "../security/policy-kernel.mjs";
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

function phraseKind(phrase: string | null | undefined): WasmPhraseKind {
  if (!phrase) return "none";
  return DELETE_PHRASES.has(phrase.toLowerCase()) ? "delete" : "send";
}

function refuseMessage(code: WasmCommitRefuseCode, blockedPhrase: string | null): string {
  switch (code) {
    case "invalid-input":
      return "Invalid desktop commit policy input.";
    case "secure-field-click":
      return "Refused clicking a password or secure field.";
    case "secure-field-submit":
      return "Refused submitting input in a password or secure field.";
    case "blocked-menu":
      return `Action "${blockedPhrase ?? "blocked"}" is blocked for safety.`;
    default: {
      const exhaustive: never = code;
      throw new Error(`Unexpected desktop commit refuse code: ${String(exhaustive)}`);
    }
  }
}

interface ConfirmContext {
  matchedPhrase?: string;
  elementRole?: string;
  targetLabel?: string;
  elementSignature: string;
  actionSignature: string;
}

function buildConfirmContext(
  targetSource: WasmCommitTargetSource,
  data: {
    cmd: DesktopCommand;
    target: DesktopTarget;
    refMeta?: CommitRefMetadata;
    toRefMeta?: CommitRefMetadata;
    inspection?: CommitElementInspection;
    screenPoint?: { x: number; y: number };
    stdinDigest?: string;
    label?: string;
    role?: string;
    blocked?: string | null;
    phrase?: string | null;
    focusedPhrase?: string | null;
    defaultBtnPhrase?: string | null;
    keyNorm?: string;
  },
): ConfirmContext {
  const { cmd, target, refMeta, toRefMeta, inspection, screenPoint, stdinDigest, phrase, focusedPhrase, defaultBtnPhrase, keyNorm } = data;
  const effectiveTitle = inspection?.windowTitle || target.windowTitle;
  const baseActionSig = digestParts([cmd.verb, cmd.normalizedKey ?? "", cmd.ref ?? "", stdinDigest ?? ""]);
  const pt = screenPoint ?? { x: Math.round((cmd.relPoint?.x ?? 0) * 1000), y: Math.round((cmd.relPoint?.y ?? 0) * 1000) };
  const coordActionSig = digestParts([cmd.verb, cmd.window ?? "", pt.x, pt.y, cmd.button ?? "", cmd.count ?? 1, cmd.modifiers ?? []]);
  const coordLabel = `${target.app} (${cmd.relPoint ? `${cmd.relPoint.x.toFixed(2)}, ${cmd.relPoint.y.toFixed(2)}` : `${pt.x},${pt.y}`})`;

  switch (targetSource) {
    case "ref": {
      const refActionSig = digestParts([cmd.verb, cmd.ref, cmd.selectOption ?? "", cmd.button ?? "", cmd.count ?? 1, cmd.modifiers ?? []]);
      const elemSig = digestParts(["ref", cmd.ref, data.role ?? "", refMeta?.label ?? ""]);
      return {
        ...(phrase ? { matchedPhrase: phrase } : {}),
        elementRole: data.role,
        targetLabel: phrase ? (refMeta?.label || cmd.selectOption || cmd.ref) : cmd.ref,
        elementSignature: elemSig,
        actionSignature: refActionSig,
      };
    }
    case "coord-nonmac":
      return {
        targetLabel: coordLabel,
        elementSignature: digestParts(["coord-nonmac", target.windowId ?? "", pt.x, pt.y]),
        actionSignature: coordActionSig,
      };
    case "coord-failed":
      return {
        targetLabel: coordLabel,
        elementSignature: digestParts(["coord-failed", target.windowId ?? "", pt.x, pt.y, inspection?.errorCode ?? "unknown"]),
        actionSignature: coordActionSig,
      };
    case "coord-ax":
      return {
        ...(phrase ? { matchedPhrase: phrase } : {}),
        elementRole: data.role,
        ...(phrase ? { targetLabel: inspection?.label } : {}),
        elementSignature: digestParts(["coord-ax", target.windowId ?? "", pt.x, pt.y, data.role ?? "", inspection?.label ?? ""]),
        actionSignature: coordActionSig,
      };
    case "drag-to":
      return {
        ...(phrase ? { matchedPhrase: phrase } : {}),
        elementRole: toRefMeta?.role,
        targetLabel: toRefMeta?.label || cmd.toRef,
        elementSignature: digestParts(["drag-to", cmd.toRef, toRefMeta?.role ?? "", toRefMeta?.label ?? ""]),
        actionSignature: digestParts(["drag", cmd.ref ?? cmd.fromRelPoint ?? "", cmd.toRef]),
      };
    case "chord":
      return {
        matchedPhrase: keyNorm,
        targetLabel: target.windowTitle || target.app,
        elementSignature: digestParts(["chord", target.windowId ?? "", target.windowTitle ?? ""]),
        actionSignature: digestParts(["press", keyNorm, cmd.window ?? ""]),
      };
    case "focused":
      return {
        ...(focusedPhrase ? { matchedPhrase: focusedPhrase } : {}),
        elementRole: inspection?.focusedRole,
        targetLabel: inspection?.focusedLabel,
        elementSignature: digestParts(["focused", inspection?.focusedRole ?? "", inspection?.focusedLabel ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    case "default-button":
      return {
        ...(defaultBtnPhrase ? { matchedPhrase: defaultBtnPhrase } : {}),
        elementRole: "AXButton",
        targetLabel: inspection?.defaultButtonLabel,
        elementSignature: digestParts(["default-button", inspection?.defaultButtonLabel ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    case "focused-unlabeled":
      return {
        elementRole: inspection?.focusedRole,
        elementSignature: digestParts(["focused-unlabeled", inspection?.focusedRole ?? "", effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    case "messaging-app":
      return {
        targetLabel: effectiveTitle || target.app,
        elementSignature: digestParts(["messaging-app", target.bundleId ?? target.app, effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    case "commit-web":
      return {
        targetLabel: effectiveTitle || target.app,
        elementSignature: digestParts(["commit-web", target.bundleId ?? target.app, effectiveTitle ?? ""]),
        actionSignature: baseActionSig,
      };
    case "space-focused":
      return {
        ...(focusedPhrase ? { matchedPhrase: focusedPhrase } : {}),
        elementRole: inspection?.focusedRole,
        targetLabel: inspection?.focusedLabel,
        elementSignature: digestParts(["space-focused", inspection?.focusedRole ?? "", inspection?.focusedLabel ?? ""]),
        actionSignature: digestParts(["press", "space", cmd.window ?? ""]),
      };
    case "space-unlabeled":
      return {
        elementRole: inspection?.focusedRole,
        elementSignature: digestParts(["space-unlabeled", inspection?.focusedRole ?? ""]),
        actionSignature: digestParts(["press", "space", cmd.window ?? ""]),
      };
    default: {
      const exhaustive: never = targetSource;
      throw new Error(`Unexpected desktop commit target source: ${String(exhaustive)}`);
    }
  }
}

function classifyDesktopCommit(input: EvaluateDesktopCommitInput): {
  kernelInput: WasmDesktopCommitInput;
  role?: string;
  blocked?: string | null;
  phrase?: string | null;
  focusedPhrase?: string | null;
  defaultBtnPhrase?: string | null;
  keyNorm?: string;
  stdinDigest?: string;
} {
  const { cmd, target, hostPlatform, refMeta, toRefMeta, stdinText, inspection } = input;
  if (refMeta?.tabSwitchOnly) return { kernelInput: { kind: "tab-switch-only" } };

  if (cmd.ref && REF_ACTIVATIONS.has(cmd.verb)) {
    const role = refMeta?.role;
    const label = cleanText(refMeta?.label ?? "", Infinity);
    const optionText = cmd.verb === "select" ? cleanText(cmd.selectOption ?? "", Infinity) : "";
    const blocked = matchBlockedMenuPhrase(label, role) ?? (optionText ? matchBlockedMenuPhrase(optionText, "menuitem") : null);
    const phrase = matchDestructivePhrase(label) ?? (optionText ? matchDestructivePhrase(optionText) : null);
    return {
      kernelInput: {
        kind: "ref-activation",
        blocked: Boolean(blocked),
        phrase_kind: phraseKind(phrase),
        button_like: isButtonLikeRole(role),
        label_empty: !label,
      },
      role,
      blocked,
      phrase,
    };
  }

  if (cmd.verb === "mouse-click" && !cmd.ref) {
    const label = cleanText(inspection?.label ?? "", Infinity);
    const role = inspection?.role;
    const blocked = inspection?.ok ? matchBlockedMenuPhrase(label, role) : null;
    const phrase = inspection?.ok ? matchDestructivePhrase(label) : null;
    return {
      kernelInput: {
        kind: "coordinate-click",
        host_platform: hostPlatform,
        has_inspection: Boolean(inspection),
        inspection_ok: Boolean(inspection?.ok),
        is_secure: Boolean(inspection?.isSecure),
        blocked: Boolean(blocked),
        phrase_kind: phraseKind(phrase),
        button_like: Boolean(inspection?.isButtonLike === true || isButtonLikeRole(role)),
        label_empty: !label,
      },
      role,
      blocked,
      phrase,
    };
  }

  if (cmd.verb === "drag" && cmd.toRef && toRefMeta) {
    const label = cleanText(toRefMeta.label ?? "", Infinity);
    const phrase = matchDestructivePhrase(label);
    return {
      kernelInput: { kind: "drag-to-ref", phrase_kind: phraseKind(phrase) },
      phrase,
    };
  }

  if (cmd.verb === "press") {
    const keyNorm = (cmd.normalizedKey ?? "").toLowerCase();
    if (keyNorm === "cmd+return" || keyNorm === "ctrl+return") {
      return { kernelInput: { kind: "press-commit-chord" }, keyNorm };
    }
    if (keyNorm === "return") {
      const effectiveTitle = inspection?.windowTitle || target.windowTitle;
      const blocked = inspection?.ok ? matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole) : null;
      const focusedPhrase = inspection?.ok ? matchDestructivePhrase(inspection.focusedLabel) : null;
      const defaultBtnPhrase = inspection?.ok ? matchDestructivePhrase(inspection.defaultButtonLabel) : null;
      return {
        kernelInput: {
          kind: "return-or-newline",
          is_newline: false,
          inspection_ok: Boolean(inspection?.ok),
          is_secure: Boolean(inspection?.isSecure),
          blocked_focused: Boolean(blocked),
          focused_phrase: phraseKind(focusedPhrase),
          default_btn_phrase: phraseKind(defaultBtnPhrase),
          focused_button_like: isButtonLikeRole(inspection?.focusedRole),
          focused_label_empty: !inspection?.focusedLabel?.trim(),
          is_messaging_or_mail: isMessagingOrMailApp(target.app, target.bundleId),
          is_browser_commit_web: isBrowserApp(target.app, target.bundleId) && isCommitWebContext(effectiveTitle),
        },
        blocked,
        focusedPhrase,
        defaultBtnPhrase,
      };
    }
    if (keyNorm === "space") {
      const blocked = inspection?.ok ? matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole) : null;
      const focusedButtonLike = Boolean(inspection?.ok && isButtonLikeRole(inspection.focusedRole));
      const label = focusedButtonLike ? cleanText(inspection?.focusedLabel ?? "", Infinity) : "";
      const focusedPhrase = focusedButtonLike ? matchDestructivePhrase(label) : null;
      return {
        kernelInput: {
          kind: "press-space",
          inspection_ok: Boolean(inspection?.ok),
          blocked_focused: Boolean(blocked),
          focused_button_like: focusedButtonLike,
          focused_phrase: phraseKind(focusedPhrase),
          focused_label_empty: !label,
        },
        blocked,
        focusedPhrase,
      };
    }
    return { kernelInput: { kind: "other" } };
  }

  if ((cmd.verb === "type" || cmd.verb === "type-text") && typeof stdinText === "string" && /[\r\n]/.test(stdinText)) {
    const effectiveTitle = inspection?.windowTitle || target.windowTitle;
    const blocked = inspection?.ok ? matchBlockedMenuPhrase(inspection.focusedLabel, inspection.focusedRole) : null;
    const focusedPhrase = inspection?.ok ? matchDestructivePhrase(inspection.focusedLabel) : null;
    const defaultBtnPhrase = inspection?.ok ? matchDestructivePhrase(inspection.defaultButtonLabel) : null;
    return {
      kernelInput: {
        kind: "return-or-newline",
        is_newline: true,
        inspection_ok: Boolean(inspection?.ok),
        is_secure: Boolean(inspection?.isSecure),
        blocked_focused: Boolean(blocked),
        focused_phrase: phraseKind(focusedPhrase),
        default_btn_phrase: phraseKind(defaultBtnPhrase),
        focused_button_like: isButtonLikeRole(inspection?.focusedRole),
        focused_label_empty: !inspection?.focusedLabel?.trim(),
        is_messaging_or_mail: isMessagingOrMailApp(target.app, target.bundleId),
        is_browser_commit_web: isBrowserApp(target.app, target.bundleId) && isCommitWebContext(effectiveTitle),
      },
      blocked,
      focusedPhrase,
      defaultBtnPhrase,
      stdinDigest: digestParts([stdinText]),
    };
  }

  return { kernelInput: { kind: "other" } };
}

/**
 * Broker-owned classifier for committing desktop actions in Full Control.
 * Never consumes model-supplied descriptions; evaluates only broker-owned snapshot metadata,
 * validated CLI arguments, live AX inspection output, and buffered stdin bytes.
 */
export function evaluateDesktopCommit(input: EvaluateDesktopCommitInput): CommitGateDecision {
  const classified = classifyDesktopCommit(input);
  const verdict = wasmEvaluateDesktopCommit(classified.kernelInput);
  switch (verdict.outcome) {
    case "allow":
      return { outcome: "allow" };
    case "refuse":
      return { outcome: "refuse", reason: refuseMessage(verdict.code, classified.blocked ?? null) };
    case "confirm": {
      const ctx = buildConfirmContext(verdict.target_source, { ...input, ...classified });
      return {
        outcome: "confirm",
        actionKind: verdict.action_kind,
        reasonCode: verdict.reason_code,
        ...ctx,
      };
    }
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected desktop commit decision: ${String(exhaustive)}`);
    }
  }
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
