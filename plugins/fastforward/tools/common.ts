import { translator } from "../../../shared/messages.ts";
import { ALLOWED_POINTER_MODIFIERS, ALLOWED_SURFACES, type PointerModifier } from "../../../server/broker/desktop-command.ts";
import { GEMINI_LIVE_MODEL_ID } from "../../../server/broker/gemini-live-protocol.ts";
import { type PluginContext } from "../../../server/core/plugins.ts";
import type { Review, ToolSpec } from "../../../server/core/tools.ts";
import { user } from "../../../server/store/db.ts";
import { permissionRevision } from "../../../server/security/permission-revision.ts";
import { modelSelectionKey } from "../../../server/disclosure/model-transfer.ts";
import { liveChatReserved } from "../../../server/desktop/live-eligibility.ts";
import { isLocalOnlyProvider } from "../../../server/core/providers.ts";
import { brandCopy } from "../../../shared/brand.ts";
import { type ADResult, DesktopSessionManager, type DesktopTarget, isBrowserTabRole, LIVE_PROTECTED_BROWSER, type TargetPolicy, WINDOW_NOT_FOCUSED_ERROR } from "../core/agent-desktop.ts";
import { cleanText, isUnswitchWindowTitle } from "../../../server/desktop/guardrails.ts";
import { currentSettings, type FastForwardSettings } from "../settings.ts";
import {
  type DesktopToolDeps,
  formatActionOutcome,
  OWN_PORTS,
  sleepAbortable,
  textArg,
} from "../desktop-review.ts";

export { OWN_PORTS };

export const SELECT_ACTIONS = new Set([
  "select",
  "check",
  "uncheck",
  "toggle",
  "scroll",
  "scroll_to",
  "expand",
  "collapse",
  "focus",
]);
export const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

export function targetPolicy(settings: FastForwardSettings): TargetPolicy {
  return { extraBlocked: settings.extraBlockedBundleIds, ownPorts: OWN_PORTS };
}

export function rejectFlagLike(value: string, label: string): string | null {
  return value.startsWith("-") ? `${label} cannot start with "-".` : null;
}

export function validateNonFlagFields(entries: readonly (readonly [string | undefined, string])[]): string | null {
  for (const [val, label] of entries) {
    if (!val) continue;
    const err = rejectFlagLike(val, label);
    if (err) return err;
  }
  return null;
}

export function formatNorm(n: number): string {
  return n.toFixed(6).replace(/\.?0+$/, "") || "0";
}

export function parseNormalizedPair(
  rawX: unknown,
  rawY: unknown,
  label = "Coordinates",
): { ok: true; present: false } | { ok: true; present: true; x: number; y: number } | { ok: false; reason: string } {
  if (rawX === undefined && rawY === undefined) return { ok: true, present: false };
  if (rawX === undefined || rawY === undefined) return { ok: false, reason: `${label} require both x and y values.` };
  if (typeof rawX !== "number" || typeof rawY !== "number" || !Number.isFinite(rawX) || !Number.isFinite(rawY)) {
    return { ok: false, reason: `${label} must be finite numbers between 0.0 and 1.0.` };
  }
  if (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1) {
    return { ok: false, reason: `${label} must be normalized values between 0.0 and 1.0 within the target window.` };
  }
  return { ok: true, present: true, x: rawX, y: rawY };
}

export function parsePointerModifiers(raw: unknown): { ok: true; modifiers: PointerModifier[] } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, modifiers: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "Modifiers must be an array of cmd, shift, alt, or ctrl." };
  const out: PointerModifier[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, reason: "Modifiers must be strings (cmd, shift, alt, ctrl)." };
    const mod = item.trim().toLowerCase();
    if (!ALLOWED_POINTER_MODIFIERS.has(mod)) {
      return { ok: false, reason: `Unsupported modifier "${cleanText(item, 24)}". Use cmd, shift, alt, or ctrl.` };
    }
    if (!out.includes(mod as PointerModifier)) out.push(mod as PointerModifier);
  }
  return { ok: true, modifiers: out };
}

export function createDesktopToolRuntime(
  pluginCtx: PluginContext,
  sessions: DesktopSessionManager,
  deps: DesktopToolDeps,
) {
  const getSettings = () => currentSettings(pluginCtx);
  const t = translator(pluginCtx.locale);
  const computerUseOffReason = "Computer Use is paused or turned off in Settings, so desktop tools cannot run.";

  const selfTabSwitchHint = (target: DesktopTarget) => deps.liveDesktop ? LIVE_PROTECTED_BROWSER :
    `${cleanText(target.app, 60)}${target.windowId ? ` window ${target.windowId}` : ""} is currently showing the ${brandCopy().name} tab, which is protected. Call desktop_snapshot with window_id "${target.windowId ?? ""}" and click one of the other open tabs first.`;

  const targetFields = (target: DesktopTarget): { label: string; value: string }[] => [
    { label: t("plugin.desktop.app"), value: cleanText(target.app, 80) },
    ...(target.windowTitle ? [{ label: t("plugin.desktop.window"), value: cleanText(target.windowTitle, 100) }] : []),
  ];

  const verifyOpts = (s: FastForwardSettings, signal?: AbortSignal) => ({
    policy: targetPolicy(s),
    signal,
  });

  const PHYSICAL_FOCUS_REQUIRED_ERROR =
    'Focusing another window requires physical input (--headed), which is turned off in Skills → Computer Use & Fast-Forward ("Allow pointer & keyboard control"). Focus the target window manually or ask the user to enable that toggle.';

  const formatFocusError = (focus: ADResult): Error => {
    const code = focus.errorCode ? ` (${focus.errorCode})` : "";
    const detail = focus.error?.message?.trim() || "window focus did not succeed";
    if (!deps.liveDesktop && focus.errorCode === "POLICY_DENIED") {
      return new Error(
        `Could not focus the selected window: ${detail}${code} Do not retry blindly — verify "Allow pointer & keyboard control" is enabled in Skills → Computer Use & Fast-Forward or ask the user to bring the window forward.`,
      );
    }
    return new Error(`Could not focus the selected window: ${detail}${code}`);
  };

  const ensureWindowFocused = async (
    chatId: string,
    target: DesktopTarget,
    s: FastForwardSettings,
    signal?: AbortSignal,
    opts?: { press?: boolean; forceFocus?: boolean },
  ): Promise<void> => {
    const policy = { ...verifyOpts(s, signal), ...(opts?.press ? { press: true } : {}) };
    const id = target.windowId;
    if (!id) throw new Error("Choose a listed window (window_id) before sending physical desktop input.");

    const verifyFocused = async (settleAfterFocus: boolean): Promise<void> => {
      const maxAttempts = settleAfterFocus ? 4 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          await sessions.verifyTarget(chatId, target, { ...policy, requireFocus: true });
          return;
        } catch (err) {
          const isUnfocused = err instanceof Error && err.message === WINDOW_NOT_FOCUSED_ERROR;
          if (!isUnfocused || attempt + 1 >= maxAttempts) throw err;
          await sleepAbortable(120, signal);
        }
      }
    };

    const runHeadedFocus = async (): Promise<void> => {
      if (!s.allowPhysicalInput) throw new Error(PHYSICAL_FOCUS_REQUIRED_ERROR);
      // agent-desktop v1.4+ requires `--headed` for `focus-window` because raising/activating
      // another window changes OS focus (headless `focus-window` always returns POLICY_DENIED).
      const focus = await sessions.run(chatId, ["--headed", "focus-window", "--window-id", id], { signal });
      if (!focus.ok) throw formatFocusError(focus);
    };

    const alreadyFocused = !opts?.forceFocus && (sessions.isWindowFocused?.(chatId, id) ?? false);
    if (!alreadyFocused) {
      if (!s.allowPhysicalInput) {
        // Without physical input, never emit `--headed focus-window`; allow only if the target is already focused right now.
        try {
          await verifyFocused(false);
          return;
        } catch (err) {
          if (err instanceof Error && err.message === WINDOW_NOT_FOCUSED_ERROR) {
            throw new Error(PHYSICAL_FOCUS_REQUIRED_ERROR);
          }
          throw err;
        }
      }
      await runHeadedFocus();
      await verifyFocused(true);
      return;
    }

    try {
      await verifyFocused(false);
    } catch (err) {
      const isUnfocused = err instanceof Error && err.message === WINDOW_NOT_FOCUSED_ERROR;
      if (!isUnfocused) throw err;
      await runHeadedFocus();
      await verifyFocused(true);
    }
  };

  const focusBeforePhysicalInput = (
    chatId: string,
    target: DesktopTarget,
    s: FastForwardSettings,
    signal?: AbortSignal,
    opts?: { press?: boolean },
  ) => async () => {
    await ensureWindowFocused(chatId, target, s, signal, opts);
  };

  const checkRefBlocked = (chatId: string, ref: string, s: FastForwardSettings) => {
    const meta = sessions.refInfo(chatId, ref);
    // Fail closed when ref metadata is missing so unverified refs can never bypass guardrails.
    if (!meta) {
      return {
        meta: undefined,
        target: undefined,
        blockedReason: `Element ${ref} was not recorded in a recent desktop_snapshot. Take a fresh desktop_snapshot before acting.`,
      };
    }
    if (meta.secure) {
      return { meta, target: undefined, blockedReason: "Password and secure fields are blocked for your security." };
    }
    if (meta.disabled) {
      return { meta, target: undefined, blockedReason: `Element ${ref} (${meta.label || meta.role}) is disabled and cannot be operated.` };
    }
    if ((isBrowserTabRole(meta.role) || meta.role.toLowerCase() === "menuitem") && isUnswitchWindowTitle(meta.label, OWN_PORTS)) {
      return { meta, target: undefined, blockedReason: `Computer Use cannot switch to or operate ${brandCopy().name}’s own browser tab.` };
    }
    // Blocklist and Unswitch-window checks run on what the harness recorded for the ref's window;
    // a ref whose app could not be established is refused.
    const resolved = sessions.resolveTarget(chatId, { ref }, targetPolicy(s));
    if (!resolved.ok) return { meta, target: undefined, blockedReason: resolved.reason };
    return { meta, target: resolved.target, blockedReason: null };
  };

  const verifyRefTarget = async (chatId: string, ref: string, s: FastForwardSettings, signal?: AbortSignal) => {
    const { meta, target, blockedReason } = checkRefBlocked(chatId, ref, s);
    if (blockedReason || !meta || !target) throw new Error(blockedReason ?? `Element ${ref} could not be verified.`);
    const verified = await sessions.verifyTarget(chatId, target, verifyOpts(s, signal));
    return { meta, target: verified };
  };

  const readTargetArgs = (args: Record<string, unknown>) => ({
    app: textArg(args.app),
    windowId: textArg(args.window_id),
    ref: textArg(args.root),
    allowLast: true,
  });

  const liveAppAllowed = (chatId: string, app: string) =>
    Boolean(deps.liveDesktop?.selectedApps.some((name) => name.toLowerCase() === app.toLowerCase())) &&
    sessions.hasLiveDesktopConsent(chatId, app);

  const reviewRead = (
    chatId: string,
    s: FastForwardSettings,
    args: Record<string, unknown>,
    opts: { allowSelfTabStrip?: boolean } = {},
  ): Review => {
    if (args.surface !== undefined && !ALLOWED_SURFACES.has(String(args.surface))) return { outcome: "refuse", reason: "Choose a supported window surface.", retryable: true };
    const resolved = sessions.resolveTarget(chatId, readTargetArgs(args), targetPolicy(s));
    if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
    const target = resolved.target;
    if (
      target.selfTabActive &&
      (!opts.allowSelfTabStrip || Boolean(textArg(args.root)) || (args.surface !== undefined && String(args.surface) !== "window"))
    ) {
      return { outcome: "refuse", reason: selfTabSwitchHint(target) };
    }
    if (deps.liveDesktop) {
      return liveAppAllowed(chatId, target.app)
        ? { outcome: "allow" }
        : { outcome: "refuse", reason: "Choose an app selected for this Live Desktop session." };
    }
    if (
      sessions.hasReadConsent(chatId, target.app, target.bundleId) ||
      (s.computerUseAccess === "full-control" && (sessions.hasFullControlConsent?.(chatId) ?? false))
    ) {
      return { outcome: "allow" };
    }
    return {
      outcome: "ask",
      request: {
        kind: "share",
        app: "desktop",
        title: t("plugin.desktop.readWindows", { app: cleanText(target.app, 50) }),
        fields: [
          ...targetFields(target),
          {
            label: t("plugin.desktop.privacyNote"),
            value: t("plugin.desktop.readPrivacy"),
          },
        ],
        noAlways: true,
        oneTimeReason: "desktop-action",
      },
    };
  };

  const recordReadApproval = (chatId: string, s: FastForwardSettings, args: Record<string, unknown>) => {
    if (!s.computerUseEnabled || s.paused) return;
    const resolved = sessions.resolveTarget(chatId, readTargetArgs(args), targetPolicy(s));
    if (resolved.ok) sessions.grantReadConsent(chatId, resolved.target.app, resolved.target.bundleId);
  };

  const authorizeRead = async (chatId: string, s: FastForwardSettings, args: Record<string, unknown>, signal?: AbortSignal): Promise<DesktopTarget> => {
    if (!s.computerUseEnabled || s.paused) throw new Error(computerUseOffReason);
    if (args.surface !== undefined && !ALLOWED_SURFACES.has(String(args.surface))) throw new Error("Choose a supported window surface.");
    const resolved = sessions.resolveTarget(chatId, readTargetArgs(args), targetPolicy(s));
    if (!resolved.ok) throw new Error(resolved.reason);
    const verified = await sessions.verifyTarget(chatId, resolved.target, verifyOpts(s, signal));
    if (deps.liveDesktop) {
      if (!liveAppAllowed(chatId, verified.app)) throw new Error("The target is outside this Live Desktop session.");
      return verified;
    }
    const hasFullControl = s.computerUseAccess === "full-control" && (sessions.hasFullControlConsent?.(chatId) ?? false);
    if (!hasFullControl && !sessions.hasReadConsent(chatId, verified.app, verified.bundleId) && !sessions.hasReadConsent(chatId, resolved.target.app, resolved.target.bundleId)) {
      throw new Error(`Read permission for ${cleanText(verified.app, 60)} is no longer active. Review the request again.`);
    }
    return verified;
  };

  return {
    pluginCtx,
    sessions,
    deps,
    getSettings,
    t,
    computerUseOffReason,
    selfTabSwitchHint,
    targetFields,
    verifyOpts,
    ensureWindowFocused,
    focusBeforePhysicalInput,
    formatActionOutcome: (verb: string, target: string, res: ADResult) => formatActionOutcome(verb, target, res, Boolean(deps.liveDesktop)),
    checkRefBlocked,
    verifyRefTarget,
    liveAppAllowed,
    reviewRead,
    recordReadApproval,
    authorizeRead,
  };
}

export type DesktopToolRuntime = ReturnType<typeof createDesktopToolRuntime>;

const MUTATING_DESKTOP_TOOLS = new Set([
  "desktop_click",
  "desktop_act_batch",
  "desktop_type",
  "desktop_press",
  "desktop_select",
  "desktop_switch_app",
]);

export function applyComputerUseGuard(rt: DesktopToolRuntime, specs: ToolSpec[]): ToolSpec[] {
  const { sessions, getSettings, t, computerUseOffReason } = rt;

  const liveTargetError = (
    name: string,
    args: Record<string, unknown>,
    ctx: Parameters<NonNullable<ToolSpec["review"]>>[1],
    s: FastForwardSettings,
  ): string | undefined => {
    const live = rt.deps.liveDesktop;
    if (!live) {
      if (liveChatReserved(ctx.chatId) || sessions.hasLiveDesktopConsent(ctx.chatId)) {
        return "Stop Live Desktop before using ordinary Computer Use in this chat.";
      }
      return;
    }
    if (
      ctx.model?.provider !== "google" || ctx.model.id !== GEMINI_LIVE_MODEL_ID ||
      !s.liveStreamingEnabled || s.computerUseAccess !== "full-control" ||
      !live.selectedApps.length || !live.selectedApps.every((app) => sessions.hasLiveDesktopConsent(ctx.chatId, app))
    ) return "The Live Desktop session is no longer authorized.";
    if (name === "desktop_list_windows") return;

    // Resolve all supplied identifiers together. A ref or implicit last target must
    // not inherit permission from an unrelated app argument or earlier chat grant.
    const app = textArg(args.app);
    const resolved = sessions.resolveTarget(
      ctx.chatId,
      {
        app,
        windowId: textArg(args.window_id),
        ref: textArg(args.ref) ?? textArg(args.root),
        allowLast: true,
        allowNoWindow: name === "desktop_switch_app",
        press: name === "desktop_press" || (name === "desktop_type" && !textArg(args.ref)),
      },
      targetPolicy(s),
    );
    if (!resolved.ok && resolved.reason === LIVE_PROTECTED_BROWSER) return LIVE_PROTECTED_BROWSER;
    if (!resolved.ok || (app && !rt.liveAppAllowed(ctx.chatId, app)) || !rt.liveAppAllowed(ctx.chatId, resolved.target.app)) {
      return "Choose a matching selected app and window or ref from desktop_list_windows or desktop_snapshot.";
    }
  };

  const activeEscalationModel = (
    ctx: Parameters<NonNullable<ToolSpec["review"]>>[1],
    s: FastForwardSettings,
  ) => {
    const esc = s.computerUseEscalationModel;
    if (!ctx.model || !esc) return null;
    if (ctx.model.provider === "google" && ctx.model.id === GEMINI_LIVE_MODEL_ID) return null;
    // Local-only chats stay strictly offline and never pair with a cloud escalation model.
    if (
      ctx.model.provider === "local" ||
      esc.provider === "local" ||
      isLocalOnlyProvider(ctx.model.provider) ||
      isLocalOnlyProvider(esc.provider)
    ) {
      return null;
    }
    if (esc.provider === ctx.model.provider && esc.id === ctx.model.id) return null;
    return esc;
  };

  const fullControlGrantMatches = (
    ctx: Parameters<NonNullable<ToolSpec["review"]>>[1],
    s: FastForwardSettings,
  ): boolean => {
    if (!sessions.hasFullControlConsent?.(ctx.chatId)) return false;
    if (!ctx.model) return true;
    const grant = sessions.fullControlGrant(ctx.chatId);
    if (!grant) return false;
    const activeKey = modelSelectionKey(ctx.model);
    const esc = activeEscalationModel(ctx, s);
    if (esc) {
      const escKey = modelSelectionKey(esc);
      return Boolean(
        grant.destinations?.length === 2 &&
          grant.destinations.includes(activeKey) &&
          grant.destinations.includes(escKey),
      );
    }
    return grant.destination === activeKey || Boolean(grant.destinations?.includes(activeKey));
  };

  const reviewFullControlStart = (ctx: Parameters<NonNullable<ToolSpec["review"]>>[1], s: FastForwardSettings): Review | null => {
    if (s.computerUseAccess !== "full-control" || fullControlGrantMatches(ctx, s)) return null;
    const escalation = activeEscalationModel(ctx, s);
    return {
      outcome: "ask",
      request: {
        kind: "share",
        app: "desktop",
        title: t("plugin.desktop.fullControl"),
        fields: [
          ...(ctx.model ? [{ label: t("plugin.desktop.model"), value: ctx.model.provider + " / " + ctx.model.id }] : []),
          ...(escalation ? [{ label: t("plugin.desktop.escalationModel"), value: escalation.provider + " / " + escalation.id }] : []),
          {
            label: t("plugin.desktop.scope"),
            value: t("plugin.desktop.scopeDetails"),
          },
          {
            label: t("plugin.desktop.mode"),
            value: s.fullControlCommitGate
              ? t("plugin.desktop.fullControlDetails")
              : t("plugin.desktop.fullControlUnpausedDetails"),
          },
        ],
        noAlways: true,
        oneTimeReason: "desktop-action",
      },
    };
  };

  const resolveActionSessionTarget = (
    chatId: string,
    toolName: string,
    args: Record<string, unknown>,
    s: FastForwardSettings,
  ): DesktopTarget | undefined => {
    const ref = textArg(args.ref);
    if (ref) {
      const resolved = sessions.resolveTarget(chatId, { ref }, targetPolicy(s));
      return resolved.ok ? resolved.target : undefined;
    }
    const windowId = textArg(args.window_id);
    const app = textArg(args.app);
    const resolved = sessions.resolveTarget(
      chatId,
      {
        windowId,
        app,
        allowLast: toolName === "desktop_press" || (!windowId && !app && toolName !== "desktop_switch_app"),
        press: toolName === "desktop_press",
        allowNoWindow: toolName === "desktop_switch_app" && args.action === "open_app",
      },
      targetPolicy(s),
    );
    return resolved.ok ? resolved.target : undefined;
  };

  return specs.map((spec) => ({
    ...spec,
    dispatchPolicyKey: (ctx) => {
      const s = getSettings();
      const owner = user(ctx.userId).pluginSettings.fastforward;
      return JSON.stringify([
        s.computerUseEnabled,
        s.paused,
        s.computerUseAccess,
        s.liveStreamingEnabled,
        s.fullControlCommitGate,
        s.allowPhysicalInput,
        s.extraBlockedBundleIds,
        owner ? permissionRevision(owner) : 0,
      ]);
    },
    review: (args, ctx) => {
      const s = getSettings();
      if (!s.computerUseEnabled || s.paused) return { outcome: "refuse", reason: computerUseOffReason };
      const liveError = liveTargetError(spec.name, args, ctx, s);
      if (liveError) return { outcome: "refuse", reason: liveError };
      const inner = spec.review ? spec.review(args, ctx) : ({ outcome: "allow" } as const);
      if (inner.outcome === "refuse") return inner;
      // A Live session covers ordinary actions in selected apps. An unexpected review
      // requirement cannot be turned into an allow or into an ordinary chat grant.
      if (rt.deps.liveDesktop) {
        if (inner.outcome === "ask" && (!MUTATING_DESKTOP_TOOLS.has(spec.name) || inner.request.oneTimeReason !== "desktop-action")) {
          return { outcome: "refuse", reason: "This action is outside the Live Desktop approval." };
        }
        return { outcome: "allow" };
      }
      if (s.computerUseAccess === "full-control") {
        const fullControlCard = reviewFullControlStart(ctx, s);
        if (fullControlCard) return fullControlCard;
        return { outcome: "allow" };
      }
      if (
        s.computerUseAccess === "ask-every" &&
        inner.outcome === "ask" &&
        MUTATING_DESKTOP_TOOLS.has(spec.name) &&
        inner.request.desktopSession?.scope === "actions"
      ) {
        const target = resolveActionSessionTarget(ctx.chatId, spec.name, (args ?? {}) as Record<string, unknown>, s);
        if (sessions.hasSessionActionConsent?.(ctx.chatId, target?.app ?? inner.request.desktopSession.app, target?.bundleId)) {
          return { outcome: "allow" };
        }
      }
      return inner;
    },
    onApprove: (args, ctx) => {
      const s = getSettings();
      if (s.computerUseAccess === "full-control") {
        const escalation = activeEscalationModel(ctx, s);
        sessions.grantFullControlConsent?.(
          ctx.chatId,
          ctx.model && modelSelectionKey(ctx.model),
          escalation ? modelSelectionKey(escalation) : undefined,
        );
      } else if (s.computerUseAccess === "ask-every" && ctx.desktopSessionApproved && MUTATING_DESKTOP_TOOLS.has(spec.name)) {
        const target = resolveActionSessionTarget(ctx.chatId, spec.name, (args ?? {}) as Record<string, unknown>, s);
        if (target) sessions.grantSessionActionConsent?.(ctx.chatId, target.app, target.bundleId);
      }
      spec.onApprove?.(args, ctx);
    },
    run: async (args, ctx, signal) => {
      const s = getSettings();
      if (!s.computerUseEnabled || s.paused) throw new Error(computerUseOffReason);
      const liveError = liveTargetError(spec.name, args, ctx, s);
      if (liveError) throw new Error(liveError);
      if (MUTATING_DESKTOP_TOOLS.has(spec.name) && s.computerUseAccess === "read-only") {
        throw new Error("Computer Use is set to Read only in Settings, so desktop actions cannot run.");
      }
      return spec.run(args, ctx, signal);
    },
  }));
}
