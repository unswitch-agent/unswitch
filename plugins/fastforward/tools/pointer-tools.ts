import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PointerModifier } from "../../../server/broker/desktop-command.ts";
import type { ToolSpec } from "../../../server/core/tools.ts";
import type { DesktopTarget } from "../core/agent-desktop.ts";
import { cleanText, matchBlockedMenuPhrase, matchConsentPhrase, matchDestructivePhrase, normalizeAppName } from "../../../server/desktop/guardrails.ts";
import {
  attachPostActionScreenshot,
  inferActionKind,
  judgeDesktopAction,
  makeCommitConfirmer,
  textArg,
  withSuppressedSyntheticInput,
} from "../desktop-review.ts";
import {
  type DesktopToolRuntime,
  formatNorm,
  parseNormalizedPair,
  parsePointerModifiers,
  rejectFlagLike,
  SCROLL_DIRECTIONS,
  SELECT_ACTIONS,
  targetPolicy,
} from "./common.ts";

interface ParsedClickRequest {
  action: string;
  modifiers: PointerModifier[];
  ref: string | undefined;
  toRef: string | undefined;
  winIdArg: string | undefined;
  appArg: string | undefined;
  fromXY?: { x: number; y: number };
  toXY?: { x: number; y: number };
}

function parseClickRequest(args: Record<string, unknown>):
  | { ok: true; value: ParsedClickRequest }
  | { ok: false; reason: string } {
  const action = typeof args.action === "string" ? args.action : "click";
  if (!["click", "double_click", "triple_click", "right_click", "drag", "hover"].includes(action)) {
    return { ok: false, reason: "Choose a supported pointer action." };
  }
  const modCheck = parsePointerModifiers(args.modifiers);
  if (!modCheck.ok) return modCheck;
  const modifiers = modCheck.modifiers;
  if (modifiers.length && (action === "drag" || action === "hover")) {
    return { ok: false, reason: `Modifiers cannot be combined with "${action}".` };
  }
  const ref = textArg(args.ref);
  const toRef = textArg(args.to_ref);
  const winIdArg = textArg(args.window_id);
  const appArg = textArg(args.app);
  const fromPair = parseNormalizedPair(args.x, args.y, "Source coordinates");
  if (!fromPair.ok) return fromPair;
  const toPair = parseNormalizedPair(args.to_x, args.to_y, "Destination coordinates");
  if (!toPair.ok) return toPair;

  if (ref && fromPair.present) {
    return { ok: false, reason: "Pass either `ref` or normalized `x`/`y` coordinates, not both." };
  }
  if (!ref && !fromPair.present) {
    return { ok: false, reason: "Provide a qualified `ref` or normalized window `x`/`y` coordinates (0.0..1.0)." };
  }
  if (action === "drag") {
    if (toRef && toPair.present) {
      return { ok: false, reason: "Pass either `to_ref` or `to_x`/`to_y` coordinates for drag, not both." };
    }
    if (!toRef && !toPair.present) {
      return { ok: false, reason: 'Action "drag" requires a destination (`to_x` & `to_y`, or `to_ref`).' };
    }
  } else if (toRef || toPair.present) {
    return { ok: false, reason: 'Destination coordinates (`to_x`/`to_y`/`to_ref`) are only used with action "drag".' };
  }

  return {
    ok: true,
    value: {
      action,
      modifiers,
      ref,
      toRef,
      winIdArg,
      appArg,
      fromXY: fromPair.present ? { x: fromPair.x, y: fromPair.y } : undefined,
      toXY: toPair.present ? { x: toPair.x, y: toPair.y } : undefined,
    },
  };
}

interface ParsedSelectRequest {
  ref: string;
  action: string;
  option: string;
  coord?: { x: number; y: number };
}

function parseSelectRequest(args: Record<string, unknown>):
  | { ok: true; value: ParsedSelectRequest }
  | { ok: false; reason: string } {
  const ref = textArg(args.ref) ?? "";
  const action = String(args.action ?? "");
  const option = typeof args.option === "string" ? args.option.trim() : "";
  if (!SELECT_ACTIONS.has(action)) return { ok: false, reason: "Choose a supported desktop control action." };
  if (args.direction !== undefined && !SCROLL_DIRECTIONS.has(String(args.direction))) {
    return { ok: false, reason: "Choose a supported scroll direction (up, down, left, or right)." };
  }
  if (action === "select" && !option) return { ok: false, reason: 'Action "select" requires an option value.' };
  if (option) {
    const flagErr = rejectFlagLike(option, "Option");
    if (flagErr) return { ok: false, reason: flagErr };
  }
  const coordPair = parseNormalizedPair(args.x, args.y, "Scroll coordinates");
  if (!coordPair.ok) return coordPair;
  if (!ref && action !== "scroll") {
    return { ok: false, reason: "Provide a qualified element ref from desktop_snapshot." };
  }
  if (ref && coordPair.present) {
    return { ok: false, reason: "Pass either `ref` or normalized `x`/`y` scroll coordinates, not both." };
  }
  return {
    ok: true,
    value: {
      ref,
      action,
      option,
      coord: coordPair.present ? { x: coordPair.x, y: coordPair.y } : undefined,
    },
  };
}

export function buildDesktopPointerTools(rt: DesktopToolRuntime): ToolSpec[] {
  const {
    pluginCtx,
    sessions,
    deps,
    getSettings,
    t,
    selfTabSwitchHint,
    targetFields,
    verifyOpts,
    focusBeforePhysicalInput,
    formatActionOutcome,
    checkRefBlocked,
    verifyRefTarget,
  } = rt;

  return [
    {
      name: "desktop_click",
      label: "Click or drag on desktop",
      app: "desktop",
      live: true,
      description:
        'Click, double-click, triple-click, right-click, modifier-click (Cmd+click, Shift+click, etc.), hover, or drag. Target either a qualified element `ref` (@<snap>:eN) OR normalized window coordinates (`x`, `y` in 0.0..1.0 across a window screenshot, with `window_id` or your last inspected window). Use `modifiers` (e.g. ["cmd"]) for multi-selection in spreadsheets/lists and `action: "drag"` for range selection or dragging items.',
      parameters: obj({
        ref: opt(str({ description: "Qualified element ref from desktop_snapshot/desktop_find (for example @s8f3k2p9:e5)." })),
        x: opt(num({ description: "Normalized horizontal coordinate in 0.0..1.0 inside the target window (0 = left edge, 1 = right edge)." })),
        y: opt(num({ description: "Normalized vertical coordinate in 0.0..1.0 inside the target window (0 = top edge, 1 = bottom edge)." })),
        window_id: opt(str({ description: "Window ID from desktop_list_windows when clicking/dragging by coordinates." })),
        app: opt(str({ description: "Optional matching app name when clicking/dragging by coordinates." })),
        action: opt(
          oneOf(["click", "double_click", "triple_click", "right_click", "drag", "hover"], {
            description: 'Pointer action: "click" (default), "double_click", "triple_click", "right_click", "drag", or "hover".',
          }),
        ),
        modifiers: opt(
          arr(
            oneOf(["cmd", "shift", "alt", "ctrl"], { description: 'Held modifier key: "cmd", "shift", "alt", or "ctrl".' }),
            { description: 'Optional modifier keys held during click (for example ["cmd"] for Cmd+click).' },
          ),
        ),
        to_x: opt(num({ description: 'Destination normalized X in 0.0..1.0 when action is "drag".' })),
        to_y: opt(num({ description: 'Destination normalized Y in 0.0..1.0 when action is "drag".' })),
        to_ref: opt(str({ description: 'Destination qualified ref (@<snap>:eN) when action is "drag".' })),
      }),
      running: (a) => {
        const act = String(a?.action ?? "click");
        if (act === "drag") return "Dragging pointer";
        if (act === "hover") return "Hovering pointer";
        return a?.ref ? `Clicking ${cleanText(String(a.ref), 24)}` : "Clicking window coordinate";
      },
      review: (args, ctx) => {
        const s = getSettings();
        const parsed = parseClickRequest(args);
        if (!parsed.ok) return { outcome: "refuse", reason: parsed.reason, retryable: true };
        const { action, modifiers, ref, toRef, winIdArg, appArg, fromXY, toXY } = parsed.value;

        let target: DesktopTarget | undefined;
        let meta: ReturnType<typeof sessions.refInfo> | undefined;
        let toMeta: ReturnType<typeof sessions.refInfo> | undefined;
        if (ref) {
          const check = checkRefBlocked(ctx.chatId, ref, s);
          if (check.blockedReason) return { outcome: "refuse", reason: check.blockedReason };
          meta = check.meta;
          target = check.target;
          if (winIdArg && target?.windowId && winIdArg !== target.windowId) {
            return { outcome: "refuse", reason: `Element ${cleanText(ref, 40)} belongs to another window.`, retryable: true };
          }
          if (appArg && target?.app && normalizeAppName(appArg) !== normalizeAppName(target.app)) {
            return { outcome: "refuse", reason: `Element ${cleanText(ref, 40)} belongs to ${cleanText(target.app, 60)}, not ${cleanText(appArg, 60)}.`, retryable: true };
          }
          const isTabRef = Boolean(meta?.tabLabel);
          if (target?.selfTabActive && (!isTabRef || action !== "click" || modifiers.length > 0)) {
            return { outcome: "refuse", reason: selfTabSwitchHint(target) };
          }
        } else {
          const resolved = sessions.resolveTarget(
            ctx.chatId,
            { windowId: winIdArg, app: appArg, allowLast: !winIdArg && !appArg },
            targetPolicy(s),
          );
          if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
          target = resolved.target;
          if (!target.windowId) {
            return { outcome: "refuse", reason: "Choose a listed window (window_id) from desktop_list_windows before acting by coordinates.", retryable: true };
          }
          if (target.selfTabActive) return { outcome: "refuse", reason: selfTabSwitchHint(target) };
        }

        if (toRef && target) {
          const toCheck = checkRefBlocked(ctx.chatId, toRef, s);
          if (toCheck.blockedReason) return { outcome: "refuse", reason: toCheck.blockedReason };
          toMeta = toCheck.meta;
          if (
            toCheck.target?.windowId !== target.windowId ||
            normalizeAppName(toCheck.target?.app) !== normalizeAppName(target.app)
          ) {
            return { outcome: "refuse", reason: "Drag source and destination must belong to the same target window.", retryable: true };
          }
        }

        const baseActionLabel =
          action === "double_click"
            ? t("plugin.desktop.doubleClick")
            : action === "triple_click"
              ? t("plugin.desktop.tripleClick")
              : action === "right_click"
                ? t("plugin.desktop.rightClick")
                : action === "drag"
                  ? t("plugin.desktop.drag")
                  : action === "hover"
                    ? t("plugin.desktop.hover")
                    : t("plugin.desktop.click");
        const modPrefix = modifiers.length ? `${modifiers.join("+")}+` : "";
        const actionLabel = modifiers.length ? `${modPrefix}${baseActionLabel}` : baseActionLabel;

        const blockedMenu = meta ? matchBlockedMenuPhrase(meta.label, meta.role) : null;
        if (blockedMenu) {
          return {
            outcome: "refuse",
            reason: t("plugin.desktop.blockedMenu", { action: blockedMenu }),
          };
        }
        const phrase = meta ? matchDestructivePhrase(meta.label) : null;
        const consent = phrase || !meta ? null : matchConsentPhrase(meta.label);
        const unlabeledReason =
          meta && !meta.label?.trim()
            ? t("plugin.desktop.unlabeled")
            : !meta && fromXY
              ? t("plugin.desktop.coordinatesAction")
              : null;
        const coordDesc = fromXY ? `x=${formatNorm(fromXY.x)}, y=${formatNorm(fromXY.y)}` : "";
        const toCoordDesc = toXY ? `x=${formatNorm(toXY.x)}, y=${formatNorm(toXY.y)}` : "";
        const targetLabel = meta
          ? (meta.label || ref!)
          : toCoordDesc
            ? `${coordDesc} → ${toCoordDesc}`
            : toRef
              ? `${coordDesc} → ${toMeta?.label || toRef}`
              : coordDesc;

        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: target?.app,
          title: `${actionLabel} "${cleanText(targetLabel, 60)}"`,
          actionKind: phrase ? inferActionKind(phrase) : "write",
          destructivePhrase: phrase,
          riskyReason: consent
            ? t("plugin.desktop.matchedConsent", { phrase: consent })
            : unlabeledReason,
          alwaysAsk: action === "double_click" || action === "triple_click" || action === "drag",
          fields: [
            { label: t("plugin.desktop.action"), value: actionLabel },
            ...(target ? targetFields(target) : []),
            {
              label: t("plugin.desktop.target"),
              value: meta
                ? (meta.label ? `${meta.label} (${meta.role}, ${ref})` : ref!)
                : targetLabel,
            },
            ...(modifiers.length ? [{ label: t("plugin.desktop.modifiers"), value: modifiers.join(" + ") }] : []),
          ],
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const parsed = parseClickRequest(args);
        if (!parsed.ok) throw new Error(parsed.reason);
        const { action, modifiers, ref, toRef, winIdArg, appArg, fromXY, toXY } = parsed.value;

        let target: DesktopTarget;
        let meta: ReturnType<typeof sessions.refInfo>;
        if (ref) {
          const verified = await verifyRefTarget(ctx.chatId, ref, s, signal);
          meta = verified.meta;
          target = verified.target;
          const blockedMenu = matchBlockedMenuPhrase(meta?.label, meta?.role);
          if (blockedMenu) throw new Error(`Action "${blockedMenu}" is blocked for safety.`);
        } else {
          const resolved = sessions.resolveTarget(
            ctx.chatId,
            { windowId: winIdArg, app: appArg, allowLast: !winIdArg && !appArg },
            targetPolicy(s),
          );
          if (!resolved.ok) throw new Error(resolved.reason);
          target = await sessions.verifyTarget(ctx.chatId, resolved.target, verifyOpts(s, signal));
          if (!target.windowId) throw new Error("Choose a listed window (window_id) before acting by coordinates.");
        }

        if (action === "drag") {
          if (!target.windowId) throw new Error("Choose a listed window (window_id) before dragging.");
          if (toRef) {
            const toVerified = await verifyRefTarget(ctx.chatId, toRef, s, signal);
            if (toVerified.target.windowId !== target.windowId) {
              throw new Error("Drag source and destination must belong to the same target window.");
            }
          }
          const dragArgs = [
            "drag",
            "--window-id",
            target.windowId,
            ...(ref ? ["--from", ref] : ["--from-rel-xy", `${formatNorm(fromXY!.x)},${formatNorm(fromXY!.y)}`]),
            ...(toRef ? ["--to", toRef] : ["--to-rel-xy", `${formatNorm(toXY!.x)},${formatNorm(toXY!.y)}`]),
          ];
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(ctx.chatId, dragArgs, {
              cursorLabel: `Drag in ${target.app}`,
              allowPhysicalInput: s.allowPhysicalInput,
              requireHeaded: true,
              beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
              confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
              signal,
            }),
          );
          return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Dragged in", target.app, res), signal);
        }

        if (action === "hover") {
          const hoverArgs = ref
            ? ["hover", ref]
            : ["hover", "--window-id", target.windowId!, "--rel-xy", `${formatNorm(fromXY!.x)},${formatNorm(fromXY!.y)}`];
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(ctx.chatId, hoverArgs, {
              cursorLabel: `Hover ${meta?.label || target.app}`.trim(),
              allowPhysicalInput: s.allowPhysicalInput,
              requireHeaded: true,
              beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
              signal,
            }),
          );
          return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Hovered over", meta?.label || target.app, res), signal);
        }

        // Preserve exact semantic/ref CLI for plain ref clicks without modifiers (click, double_click, right_click).
        if (ref && modifiers.length === 0 && action !== "triple_click") {
          const subcmd = action === "double_click" ? "double-click" : action === "right_click" ? "right-click" : "click";
          const isTabClick = subcmd === "click" && Boolean(meta?.tabLabel);
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(ctx.chatId, [subcmd, ref], {
              cursorLabel: `${subcmd === "click" ? "Click" : subcmd === "double-click" ? "Double-click" : "Right-click"} ${meta!.label || ""}`.trim(),
              allowPhysicalInput: s.allowPhysicalInput,
              requireHeaded: subcmd === "double-click",
              physicalFallbackArgs: isTabClick || !target.selfTabActive ? [subcmd, ref] : undefined,
              // A verified tab fallback requires the broker's targeted focus and
              // live tab lookup. Ordinary focus may target the protected tab.
              beforePhysicalInput: isTabClick && (target.selfTabActive || deps.liveDesktop)
                ? undefined
                : focusBeforePhysicalInput(ctx.chatId, target, s, signal),
              confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
              signal,
            }),
          );
          if (isTabClick && (res.ok || deps.liveDesktop)) {
            sessions.invalidateBrowserPage(ctx.chatId, target, res.ok);
          }
          return attachPostActionScreenshot(
            sessions,
            deps,
            ctx.chatId,
            s,
            target,
            formatActionOutcome(subcmd === "click" ? "Clicked" : subcmd === "double-click" ? "Double-clicked" : "Right-clicked", meta!.label || ref, res),
            signal,
          );
        }

        if (ref && modifiers.length === 0 && action === "triple_click") {
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(ctx.chatId, ["triple-click", ref], {
              cursorLabel: `Triple-click ${meta!.label || ""}`.trim(),
              allowPhysicalInput: s.allowPhysicalInput,
              requireHeaded: true,
              beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
              confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
              signal,
            }),
          );
          return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Triple-clicked", meta!.label || ref, res), signal);
        }

        // Physical pointer click via mouse-click (ref + modifiers, or window-relative coordinates).
        const button = action === "right_click" ? "right" : "left";
        const count = action === "triple_click" ? 3 : action === "double_click" ? 2 : 1;
        const clickArgs = [
          "mouse-click",
          ...(ref ? ["--ref", ref] : ["--window-id", target.windowId!, "--rel-xy", `${formatNorm(fromXY!.x)},${formatNorm(fromXY!.y)}`]),
          ...(button !== "left" ? ["--button", button] : []),
          ...(count > 1 ? ["--count", String(count)] : []),
          ...modifiers.flatMap((m) => ["--modifiers", m]),
        ];
        const verbLabel =
          action === "double_click"
            ? "Double-clicked"
            : action === "triple_click"
              ? "Triple-clicked"
              : action === "right_click"
                ? "Right-clicked"
                : modifiers.length
                  ? `${modifiers.join("+")}+clicked`
                  : "Clicked";
        const targetText = meta?.label || ref || `${target.app} (${formatNorm(fromXY!.x)}, ${formatNorm(fromXY!.y)})`;
        const res = await withSuppressedSyntheticInput(12_000, () =>
          sessions.act(ctx.chatId, clickArgs, {
            cursorLabel: `${verbLabel} ${meta?.label || target.app}`.trim(),
            allowPhysicalInput: s.allowPhysicalInput,
            requireHeaded: true,
            beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
            confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
            signal,
          }),
        );
        return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome(verbLabel, targetText, res), signal);
      },
    },

    {
      name: "desktop_select",
      label: "Operate desktop control",
      app: "desktop",
      live: true,
      description:
        'Operate a dropdown, checkbox, switch, disclosure triangle, focus target, or scrollable area by qualified element ref (@<snap>:eN). For `action: "scroll"` inside opaque canvases or spreadsheets, you may omit `ref` and pass `window_id` (plus optional normalized `x`, `y` in 0.0..1.0) to scroll with the mouse wheel.',
      parameters: obj({
        action: oneOf(["select", "check", "uncheck", "toggle", "scroll", "scroll_to", "expand", "collapse", "focus"], {
          description: "Control action to perform.",
        }),
        ref: opt(str({ description: "Qualified element ref from desktop_snapshot/desktop_find (e.g. @s8f3k2p9:e8). Optional for window-coordinate scroll." })),
        window_id: opt(str({ description: 'Optional window_id from desktop_list_windows when scrolling without a ref (action: "scroll").' })),
        app: opt(str({ description: 'Optional matching app name when scrolling without a ref (action: "scroll").' })),
        x: opt(num({ description: 'Optional normalized X (0.0..1.0, default 0.5) when scrolling without a ref.' })),
        y: opt(num({ description: 'Optional normalized Y (0.0..1.0, default 0.5) when scrolling without a ref.' })),
        option: opt(str({ description: 'Option text to select (when action is "select").' })),
        direction: opt(oneOf(["up", "down", "left", "right"], { description: 'Scroll direction (when action is "scroll").' })),
        amount: opt(num({ description: "Scroll amount in lines/steps (default 5, clamped 1..30)." })),
      }),
      running: (a) => `${cleanText(String(a?.action ?? "Operating"), 20)} ${cleanText(String(a?.ref ?? "window"), 24)}`,
      review: (args, ctx) => {
        const s = getSettings();
        const parsed = parseSelectRequest(args);
        if (!parsed.ok) return { outcome: "refuse", reason: parsed.reason, retryable: true };
        const { ref, action, option, coord } = parsed.value;

        if (!ref) {
          const resolved = sessions.resolveTarget(
            ctx.chatId,
            { windowId: textArg(args.window_id), app: textArg(args.app), allowLast: !textArg(args.window_id) && !textArg(args.app) },
            targetPolicy(s),
          );
          if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
          const target = resolved.target;
          if (!target.windowId) {
            return { outcome: "refuse", reason: "Choose a listed window (window_id) before scrolling by coordinates.", retryable: true };
          }
          if (target.selfTabActive) return { outcome: "refuse", reason: selfTabSwitchHint(target) };
          const dir = typeof args.direction === "string" ? args.direction : "down";
          return judgeDesktopAction(s, {
            locale: pluginCtx.locale,
            sessionApp: target.app,
            title: t("plugin.desktop.scroll", { app: cleanText(target.app, 50) }),
            actionKind: "write",
            fields: [
              { label: t("plugin.desktop.action"), value: `scroll (${dir})` },
              ...targetFields(target),
              ...(coord ? [{ label: t("plugin.desktop.coordinates"), value: `x=${formatNorm(coord.x)}, y=${formatNorm(coord.y)}` }] : []),
            ],
          });
        }

        const { meta, target, blockedReason } = checkRefBlocked(ctx.chatId, ref, s);
        if (blockedReason) return { outcome: "refuse", reason: blockedReason };
        if (target?.selfTabActive) {
          return { outcome: "refuse", reason: selfTabSwitchHint(target) };
        }
        const blockedMenu = matchBlockedMenuPhrase(meta?.label, meta?.role) ?? (action === "select" ? matchBlockedMenuPhrase(option, "menuitem") : null);
        if (blockedMenu) {
          return {
            outcome: "refuse",
            reason: t("plugin.desktop.blockedMenu", { action: blockedMenu }),
          };
        }
        const phrase = matchDestructivePhrase(meta?.label) ?? matchDestructivePhrase(option);
        const consent = phrase ? null : (matchConsentPhrase(meta?.label) ?? matchConsentPhrase(option));
        const unlabeledReason =
          !meta?.label?.trim() && action !== "scroll" && action !== "scroll_to" && action !== "focus"
            ? t("plugin.desktop.unlabeled")
            : null;
        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: target?.app,
          title: `${action[0]?.toUpperCase() ?? ""}${action.slice(1)} "${cleanText(meta?.label || ref, 60)}"`,
          actionKind: phrase ? inferActionKind(phrase) : "write",
          destructivePhrase: phrase,
          riskyReason: consent
            ? t("plugin.desktop.matchedConsent", { phrase: consent })
            : unlabeledReason,
          fields: [
            { label: t("plugin.desktop.action"), value: action },
            ...(target ? targetFields(target) : []),
            { label: t("plugin.desktop.target"), value: meta?.label ? `${meta.label} (${ref})` : ref },
            ...(option ? [{ label: t("plugin.desktop.option"), value: cleanText(option, 80) }] : []),
            ...(args.direction ? [{ label: t("plugin.desktop.direction"), value: String(args.direction) }] : []),
          ],
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const parsed = parseSelectRequest(args);
        if (!parsed.ok) throw new Error(parsed.reason);
        const { ref, action, option, coord } = parsed.value;

        if (!ref) {
          const resolved = sessions.resolveTarget(
            ctx.chatId,
            { windowId: textArg(args.window_id), app: textArg(args.app), allowLast: !textArg(args.window_id) && !textArg(args.app) },
            targetPolicy(s),
          );
          if (!resolved.ok) throw new Error(resolved.reason);
          const target = await sessions.verifyTarget(ctx.chatId, resolved.target, verifyOpts(s, signal));
          if (!target.windowId) throw new Error("Choose a listed window (window_id) before scrolling by coordinates.");
          const dir = typeof args.direction === "string" ? args.direction : "down";
          const amt = Math.max(1, Math.min(30, Math.round(Number(args.amount) || 5)));
          const dx = dir === "right" ? amt : dir === "left" ? -amt : 0;
          const dy = dir === "up" ? amt : dir === "down" ? -amt : 0;
          const nx = formatNorm(coord ? coord.x : 0.5);
          const ny = formatNorm(coord ? coord.y : 0.5);
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(
              ctx.chatId,
              ["mouse-wheel", "--window-id", target.windowId!, "--rel-xy", `${nx},${ny}`, "--dx", String(dx), "--dy", String(dy)],
              {
                cursorLabel: `Scroll ${dir} in ${target.app}`,
                allowPhysicalInput: s.allowPhysicalInput,
                requireHeaded: true,
                beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
                signal,
              },
            ),
          );
          return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome(`Scrolled ${dir} in`, target.app, res), signal);
        }

        const { meta, target } = await verifyRefTarget(ctx.chatId, ref, s, signal);
        const blockedMenu = matchBlockedMenuPhrase(meta?.label, meta?.role) ?? (action === "select" ? matchBlockedMenuPhrase(option, "menuitem") : null);
        if (blockedMenu) {
          throw new Error(`Action "${blockedMenu}" is blocked for safety.`);
        }
        let cli: string[];
        if (action === "select") {
          cli = ["select", ref, option];
        } else if (action === "scroll") {
          const dir = typeof args.direction === "string" ? args.direction : "down";
          const amt = Math.max(1, Math.min(30, Math.round(Number(args.amount) || 5)));
          cli = ["scroll", ref, "--direction", dir, "--amount", String(amt)];
        } else if (action === "scroll_to") {
          cli = ["scroll-to", ref];
        } else {
          cli = [action, ref];
        }
        const res = await withSuppressedSyntheticInput(12_000, () =>
          sessions.act(ctx.chatId, cli, {
            cursorLabel: `${action} ${meta.label || ""}`.trim(),
            allowPhysicalInput: s.allowPhysicalInput,
            physicalFallbackArgs: target.selfTabActive ? undefined : cli,
            beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal),
            confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
            signal,
          }),
        );
        return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome(`Ran ${action} on`, meta.label || ref, res), signal);
      },
    },
  ];
}
