import { ALLOWED_POINTER_MODIFIERS, ALLOWED_SURFACES, type PointerModifier } from "../../../server/broker/desktop-command.ts";
import { type PluginContext } from "../../../server/core/plugins.ts";
import type { Review, ToolSpec } from "../../../server/core/tools.ts";
import { user } from "../../../server/store/db.ts";
import { permissionRevision } from "../../../server/security/permission-revision.ts";
import { modelSelectionKey } from "../../../server/disclosure/model-transfer.ts";
import { brandCopy } from "../../../shared/brand.ts";
import { type ADResult, DesktopSessionManager, type DesktopTarget, type TargetPolicy, WINDOW_NOT_FOCUSED_ERROR } from "../core/agent-desktop.ts";
import { cleanText, isUnswitchWindowTitle } from "../../../server/desktop/guardrails.ts";
import { currentSettings, type FastForwardSettings } from "../settings.ts";
import {
  type DesktopToolDeps,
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
  const isPt = () => pluginCtx.locale === "pt-BR";
  const computerUseOffReason = "Computer Use is paused or turned off in Settings, so desktop tools cannot run.";

  const selfTabSwitchHint = (target: DesktopTarget) =>
    `${cleanText(target.app, 60)}${target.windowId ? ` window ${target.windowId}` : ""} is currently showing the ${brandCopy().name} tab, which is protected. Call desktop_snapshot with window_id "${target.windowId ?? ""}" and click one of the other open tabs first.`;

  const targetFields = (target: DesktopTarget): { label: string; value: string }[] => [
    { label: isPt() ? "Aplicativo" : "App", value: cleanText(target.app, 80) },
    ...(target.windowTitle ? [{ label: isPt() ? "Janela" : "Window", value: cleanText(target.windowTitle, 100) }] : []),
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
    if (focus.errorCode === "POLICY_DENIED") {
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
    if (["tab", "axtab", "radiobutton", "axradiobutton", "menuitem"].includes(meta.role.toLowerCase()) && isUnswitchWindowTitle(meta.label, OWN_PORTS)) {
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

  const reviewRead = (
    chatId: string,
    s: FastForwardSettings,
    args: Record<string, unknown>,
    opts: { allowSelfTabStrip?: boolean } = {},
  ): Review => {
    if (args.surface !== undefined && !ALLOWED_SURFACES.has(String(args.surface))) return { outcome: "refuse", reason: "Choose a supported window surface." };
    const resolved = sessions.resolveTarget(chatId, readTargetArgs(args), targetPolicy(s));
    if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason };
    const target = resolved.target;
    if (
      target.selfTabActive &&
      (!opts.allowSelfTabStrip || Boolean(textArg(args.root)) || (args.surface !== undefined && String(args.surface) !== "window"))
    ) {
      return { outcome: "refuse", reason: selfTabSwitchHint(target) };
    }
    if (
      sessions.hasReadConsent(chatId, target.app, target.bundleId) ||
      (s.computerUseAccess === "full-control" && (sessions.hasFullControlConsent?.(chatId) ?? false))
    ) {
      return { outcome: "allow" };
    }
    const pt = isPt();
    return {
      outcome: "ask",
      request: {
        kind: "share",
        app: "desktop",
        title: pt
          ? `Permitir que o assistente leia janelas de ${cleanText(target.app, 50)} nesta conversa?`
          : `Let the assistant read ${cleanText(target.app, 50)} windows in this chat?`,
        fields: [
          ...targetFields(target),
          {
            label: pt ? "Aviso de privacidade" : "Privacy note",
            value: pt
              ? "Textos e controles das janelas deste aplicativo (e capturas de tela, quando solicitadas) são enviados ao provedor do modelo de IA e salvos no histórico desta conversa. Você confirma uma vez por aplicativo em cada conversa."
              : "Text and controls from this app's windows (and screenshots of it, when requested) are sent to your AI model provider and kept in this chat's history. You are asked once per app in each chat.",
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
    isPt,
    computerUseOffReason,
    selfTabSwitchHint,
    targetFields,
    verifyOpts,
    ensureWindowFocused,
    focusBeforePhysicalInput,
    checkRefBlocked,
    verifyRefTarget,
    reviewRead,
    recordReadApproval,
    authorizeRead,
  };
}

export type DesktopToolRuntime = ReturnType<typeof createDesktopToolRuntime>;

const MUTATING_DESKTOP_TOOLS = new Set([
  "desktop_click",
  "desktop_type",
  "desktop_press",
  "desktop_select",
  "desktop_switch_app",
]);

export function applyComputerUseGuard(rt: DesktopToolRuntime, specs: ToolSpec[]): ToolSpec[] {
  const { sessions, getSettings, isPt, computerUseOffReason } = rt;

  const reviewFullControlStart = (ctx: Parameters<NonNullable<ToolSpec["review"]>>[1], s: FastForwardSettings): Review | null => {
    if (s.computerUseAccess !== "full-control" || (sessions.hasFullControlConsent?.(ctx.chatId) &&
        (!ctx.model || sessions.fullControlGrant(ctx.chatId)?.destination === modelSelectionKey(ctx.model)))) return null;
    const pt = isPt();
    const brandName = brandCopy().name;
    return {
      outcome: "ask",
      request: {
        kind: "share",
        app: "desktop",
        title: pt
          ? "Permitir controle total do Uso do Computador nesta conversa?"
          : "Allow Computer Use full control for this chat?",
        fields: [
          ...(ctx.model ? [{ label: pt ? "Modelo que receberá os resultados de tela" : "Model receiving desktop results", value: ctx.model.provider + " / " + ctx.model.id }] : []),
          {
            label: pt ? "Escopo" : "Scope",
            value: pt
              ? `Inspecionar janelas, clicar, digitar, usar atalhos, capturar telas e alternar entre aplicativos abertos nesta conversa (aplicativos bloqueados, campos de senha, atalhos perigosos e o próprio ${brandName} continuam protegidos).`
              : `Inspect windows, click, type, press shortcuts, capture screenshots, and switch open apps in this chat (blocked apps, password fields, dangerous shortcuts, and ${brandName} itself remain protected).`,
          },
          {
            label: pt ? "Modo" : "Mode",
            value: pt
              ? "Controle total — não haverá mais solicitações de permissão durante esta tarefa. Acompanhe sua tela e pressione Esc a qualquer momento para parar."
              : "Full control — there will be no further permission prompts from here. Watch your screen and press Esc anytime to stop.",
          },
        ],
        noAlways: true,
        oneTimeReason: "desktop-action",
      },
    };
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
        s.allowPhysicalInput,
        s.extraBlockedBundleIds,
        owner ? permissionRevision(owner) : 0,
      ]);
    },
    review: (args, ctx) => {
      const s = getSettings();
      if (!s.computerUseEnabled || s.paused) return { outcome: "refuse", reason: computerUseOffReason };
      const inner = spec.review ? spec.review(args, ctx) : ({ outcome: "allow" } as const);
      if (inner.outcome === "refuse") return inner;
      if (s.computerUseAccess === "full-control") {
        const fullControlCard = reviewFullControlStart(ctx, s);
        if (fullControlCard) return fullControlCard;
        return { outcome: "allow" };
      }
      return inner;
    },
    onApprove: (args, ctx) => {
      const s = getSettings();
      if (s.computerUseAccess === "full-control") {
        sessions.grantFullControlConsent?.(ctx.chatId, ctx.model && modelSelectionKey(ctx.model));
      }
      spec.onApprove?.(args, ctx);
    },
    run: async (args, ctx, signal) => {
      const s = getSettings();
      if (!s.computerUseEnabled || s.paused) throw new Error(computerUseOffReason);
      if (MUTATING_DESKTOP_TOOLS.has(spec.name) && s.computerUseAccess === "read-only") {
        throw new Error("Computer Use is set to Read only in Settings, so desktop actions cannot run.");
      }
      return spec.run(args, ctx, signal);
    },
  }));
}
