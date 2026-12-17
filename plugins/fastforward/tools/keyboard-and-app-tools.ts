import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ToolContext, ToolSpec } from "../../../server/core/tools.ts";
import {
  cleanText,
  isBlockedAppName,
  isBlockedBundleId,
  isTextEntryRole,
  isUnswitchWindowTitle,
  matchDestructivePhrase,
  matchRiskyTypedText,
  normalizeAppName,
  parseKeyCombo,
  protectedTitleWait,
} from "../../../server/desktop/guardrails.ts";
import {
  attachPostActionScreenshot,
  judgeDesktopAction,
  makeCommitConfirmer,
  sleepAbortable,
  textArg,
  typedTextCard,
  withSuppressedSyntheticInput,
} from "../desktop-review.ts";
import { detectHostPlatform } from "../../../shared/host-platform.ts";
import type { FastForwardSettings } from "../settings.ts";
import { type DesktopToolRuntime, formatNorm, OWN_PORTS, parseNormalizedPair, rejectFlagLike, targetPolicy, validateNonFlagFields } from "./common.ts";

const CLICK_FOCUS_SETTLE_MS = 150;
/** How Live tells Gemini that a page editor kept what it already held. */
const KEPT_TEXT_NOTE = " This box already had text, which was kept. To replace it, press ctrl+a there and type again.";

function parseTypeRequest(args: Record<string, unknown>):
  | { ok: true; value: { mode: string; ref: string; text: string } }
  | { ok: false; reason: string } {
  const mode = typeof args.mode === "string" ? args.mode : "fill";
  if (!["fill", "type", "type_keys", "clear"].includes(mode)) {
    return { ok: false, reason: "Unknown desktop text entry mode." };
  }
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const text = typeof args.text === "string" ? args.text : "";
  if (!ref) {
    return { ok: false, reason: "Provide a qualified element ref from desktop_snapshot (e.g. @s8f3k2p9:e7)." };
  }
  if (mode !== "clear" && !text) {
    return { ok: false, reason: "Provide text to type." };
  }
  return { ok: true, value: { mode, ref, text } };
}

function waitFlagFieldsError(args: Record<string, unknown>): string | null {
  return validateNonFlagFields([
    [textArg(args.wait_for), "Wait text"],
    [textArg(args.wait_for_window), "Window title"],
    [textArg(args.wait_for_element), "Element ref"],
  ]);
}

/** Live only: text for whatever is at a point of a window, or has its keyboard focus, when no element ref exists. */
function parseTypeAtRequest(args: Record<string, unknown>):
  | { ok: true; value: { text: string; point?: { x: number; y: number } } }
  | { ok: false; reason: string } {
  const text = typeof args.text === "string" ? args.text : "";
  if (!text) return { ok: false, reason: "Provide text to type." };
  if (!textArg(args.window_id)) return { ok: false, reason: "Provide an element ref, or a window_id from desktop_list_windows with x and y." };
  const point = parseNormalizedPair(args.x, args.y);
  if (!point.ok) return point;
  return { ok: true, value: { text, ...(point.present ? { point: { x: point.x, y: point.y } } : {}) } };
}

export function buildDesktopKeyboardAndAppTools(rt: DesktopToolRuntime): ToolSpec[] {
  const {
    pluginCtx,
    sessions,
    deps,
    getSettings,
    t,
    selfTabSwitchHint,
    targetFields,
    verifyOpts,
    ensureWindowFocused,
    focusBeforePhysicalInput,
    formatActionOutcome,
    checkRefBlocked,
    verifyRefTarget,
    reviewRead,
    recordReadApproval,
    authorizeRead,
  } = rt;

  /** Mouse and keyboard only: click the spot, then type there. Needs no element ref, so it works in apps that expose no controls. */
  const typeAt = async (args: Record<string, unknown>, ctx: ToolContext, s: FastForwardSettings, signal?: AbortSignal) => {
    const request = parseTypeAtRequest(args);
    if (!request.ok) throw new Error(request.reason);
    if (detectHostPlatform() !== "win32") throw new Error("Typing without an element ref is available on Windows only. Use a ref from desktop_find.");
    const { text, point } = request.value;
    const policy = { ...verifyOpts(s, signal), press: true };
    const resolved = sessions.resolveTarget(ctx.chatId, { app: textArg(args.app), windowId: textArg(args.window_id), press: true }, policy.policy);
    if (!resolved.ok) throw new Error(resolved.reason);
    const target = await sessions.verifyTarget(ctx.chatId, resolved.target, policy);
    const place = point ? `${target.app} (${formatNorm(point.x)}, ${formatNorm(point.y)})` : target.app;
    const input = {
      cursorLabel: `Type in ${target.app}`,
      allowPhysicalInput: s.allowPhysicalInput,
      requireHeaded: true,
      beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal, { press: true }),
      signal,
    };
    return withSuppressedSyntheticInput(16_000 + text.length * 10, async () => {
      if (point) {
        const spot = `${formatNorm(point.x)},${formatNorm(point.y)}`;
        const clicked = await sessions.act(ctx.chatId, ["mouse-click", "--window-id", target.windowId!, "--rel-xy", spot], input);
        formatActionOutcome("Clicked", place, clicked);
        // From here on a failure is reported as a click that was sent, never as nothing done.
        deps.liveDesktop?.onDispatched(target, 1);
        await sleepAbortable(CLICK_FOCUS_SETTLE_MS, signal);
      }
      const res = await sessions.act(ctx.chatId, ["type-text", "--window-id", target.windowId!, "--stdin"], {
        ...input,
        ...(point ? { beforePhysicalInput: undefined } : {}),
        stdinText: text,
      });
      return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Typed at the keyboard focus in", place, res), signal);
    });
  };

  return [
    {
      name: "desktop_type",
      label: "Type into desktop field",
      app: "desktop",
      live: true,
      description:
        'Enter or clear text in a desktop text field using --stdin. Requires a qualified ref (@<snap>:eN) from desktop_snapshot/desktop_find. Modes: "fill" (instant set-value, default), "type" (incremental typing), "clear", or "type_keys" (physical keystrokes). When filling multiple visible fields from the same snapshot, call desktop_type for all of them in one turn before taking a verification snapshot. Password fields are always refused.',
      parameters: obj({
        mode: opt(oneOf(["fill", "type", "clear", "type_keys"], { description: 'Entry mode: "fill" (default), "type", "clear", or "type_keys".' })),
        ref: str({ description: "Full qualified target element ref from desktop_snapshot/desktop_find (e.g. @s8f3k2p9:e7)." }),
        text: opt(str({ description: "Text to write (required for fill, type, and type_keys)." })),
      }),
      running: (a) => (a?.mode === "clear" ? `Clearing ${cleanText(String(a?.ref ?? "field"), 24)}` : `Typing into ${cleanText(String(a?.ref ?? "field"), 24)}`),
      review: (args, ctx) => {
        const s = getSettings();
        if (deps.liveDesktop && !textArg(args.ref)) {
          const request = parseTypeAtRequest(args);
          if (!request.ok) return { outcome: "refuse", reason: request.reason };
          const resolved = sessions.resolveTarget(ctx.chatId, { app: textArg(args.app), windowId: textArg(args.window_id), press: true }, targetPolicy(s));
          return resolved.ok ? { outcome: "allow" } : { outcome: "refuse", reason: resolved.reason };
        }
        const parsed = parseTypeRequest(args);
        if (!parsed.ok) return { outcome: "refuse", reason: parsed.reason };
        const { mode, ref, text } = parsed.value;
        const { meta, target, blockedReason } = checkRefBlocked(ctx.chatId, ref, s);
        if (blockedReason) return { outcome: "refuse", reason: blockedReason };
        if (target?.selfTabActive) {
          return { outcome: "refuse", reason: selfTabSwitchHint(target) };
        }
        if (mode === "type_keys") {
          const pressCheck = sessions.resolveTarget(ctx.chatId, { ref, press: true }, targetPolicy(s));
          if (!pressCheck.ok) return { outcome: "refuse", reason: pressCheck.reason };
        }
        if (meta?.readonly) {
          return { outcome: "refuse", reason: `Field ${ref} (${meta.label || meta.role}) is read-only.` };
        }
        const phrase = matchDestructivePhrase(meta?.label);
        const textRisk = mode !== "clear" ? matchRiskyTypedText(text) : null;
        // The card shows exactly what will be typed: no scrubbing, no shortening.
        const shown = mode !== "clear" ? typedTextCard(text, pluginCtx.locale) : { fields: [] };
        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: target?.app,
          title: mode === "clear"
            ? t("plugin.desktop.clear", { label: cleanText(meta?.label || ref, 60) })
            : t("plugin.desktop.type", { label: cleanText(meta?.label || ref, 60) }),
          actionKind: "write",
          destructivePhrase: phrase,
          riskyReason: textRisk ? t(...textRisk) : null,
          // Typing is not navigation: it asks in every mode that allows it at all.
          alwaysAsk: true,
          fields: [
            { label: t("plugin.desktop.mode"), value: mode },
            ...(target ? targetFields(target) : []),
            { label: t("plugin.desktop.field"), value: meta?.label ? `${meta.label} (${ref})` : ref },
            ...shown.fields,
          ],
          body: shown.body,
          details: shown.details,
          partial: shown.partial,
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        if (deps.liveDesktop && !textArg(args.ref)) return typeAt(args, ctx, s, signal);
        const parsed = parseTypeRequest(args);
        if (!parsed.ok) throw new Error(parsed.reason);
        const { mode, ref, text } = parsed.value;
        const estimatedMs = 12_000 + Math.round(text.length * 60);
        const { meta, target } = await verifyRefTarget(ctx.chatId, ref, s, signal);
        if (meta.readonly) throw new Error(`Field ${ref} (${meta.label || meta.role}) is read-only.`);
        const beforePhysicalInput = focusBeforePhysicalInput(ctx.chatId, target, s, signal, { press: true });

        if (mode === "clear") {
          const res = await withSuppressedSyntheticInput(12_000, () =>
            sessions.act(ctx.chatId, ["clear", ref], {
              cursorLabel: `Clear ${meta.label || "field"}`.trim(),
              allowPhysicalInput: s.allowPhysicalInput,
              physicalFallbackArgs: ["clear", ref],
              beforePhysicalInput,
              signal,
            }),
          );
          return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Cleared", meta.label || ref, res), signal);
        }

        const cli = mode === "fill" ? ["set-value", ref, "--stdin"] : ["type", ref, "--stdin"];
        // A background protected tab rules out physical typing. A semantic
        // set-value on a verified page field remains scoped to its exact ref.
        const allowPhysicalFallback = !deps.liveDesktop ||
          sessions.resolveTarget(ctx.chatId, { ref, press: true }, targetPolicy(s)).ok;
        const fallback = allowPhysicalFallback ? ["type", ref, "--stdin"] : undefined;
        // Page editors ignore a value that was set for them. The broker decides between that and real keystrokes.
        const keystrokes = Boolean(deps.liveDesktop) && mode === "fill" && detectHostPlatform() === "win32" &&
          s.allowPhysicalInput && allowPhysicalFallback && isTextEntryRole(meta.role);

        const res = await withSuppressedSyntheticInput(estimatedMs, () =>
          sessions.act(ctx.chatId, keystrokes ? ["type-text", "--ref", ref, "--stdin"] : cli, {
            cursorLabel: `Type in ${meta.label || "field"}`.trim(),
            stdinText: text,
            allowPhysicalInput: s.allowPhysicalInput,
            requireHeaded: keystrokes || mode === "type_keys",
            physicalFallbackArgs: fallback,
            beforePhysicalInput,
            confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
            signal,
          }),
        );
        const outcome = formatActionOutcome("Entered text in", meta.label || ref, res);
        if (res.data?.kept_text === true) outcome.text += KEPT_TEXT_NOTE;
        return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, outcome, signal);
      },
    },

    {
      name: "desktop_press",
      label: "Press desktop shortcut",
      app: "desktop",
      live: true,
      description:
        "Press a keyboard key or shortcut in a target app or window (for example: tab, return, escape, cmd+c, cmd+v, cmd+f). Targets your last inspected/switched app unless `app` or `window_id` (from desktop_list_windows in this chat) is given; with no target at all it is refused. Dangerous shortcuts (Cmd+Q, Cmd+W, Cmd+Delete, etc.) are unconditionally blocked. Only plain navigation keys (Tab, arrows, Page Up/Down, Home, End, Escape, copy, select all, find) can ever run without asking.",
      parameters: obj({
        keys: str({ description: 'Key or chord, e.g. "tab", "escape", "cmd+f", "cmd+return".' }),
        app: opt(str({ description: "Optional target app name (defaults to last snapshotted/switched app)." })),
        window_id: opt(str({ description: "Optional window_id from desktop_list_windows." })),
      }),
      running: (a) => `Pressing ${cleanText(String(a?.keys ?? "key"), 30)}`,
      review: (args, ctx) => {
        const s = getSettings();
        let parsed;
        try {
          parsed = parseKeyCombo(String(args.keys ?? ""));
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid key combination." };
        }
        if (parsed.blocked) {
          return { outcome: "refuse", reason: t(parsed.reason, { key: parsed.normalized }) };
        }
        // Keys go to the window the harness resolved, never to a model-supplied id or to whatever is frontmost.
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { app: textArg(args.app), windowId: textArg(args.window_id), allowLast: true, press: true },
          targetPolicy(s),
        );
        if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: resolved.target.app,
          title: t("plugin.desktop.press", { key: parsed.normalized }),
          actionKind: parsed.submits ? "send" : "write",
          riskyReason: parsed.risky ? t(parsed.reason) : null,
          fields: [{ label: t("plugin.desktop.keys"), value: parsed.normalized }, ...targetFields(resolved.target)],
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const parsed = parseKeyCombo(String(args.keys ?? ""));
        if (parsed.blocked) throw new Error(t(parsed.reason, { key: parsed.normalized }));
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { app: textArg(args.app), windowId: textArg(args.window_id), allowLast: true, press: true },
          targetPolicy(s),
        );
        if (!resolved.ok) throw new Error(resolved.reason);
        const policy = { ...verifyOpts(s, signal), press: true };
        const target = await sessions.verifyTarget(ctx.chatId, resolved.target, policy);
        if (!target.windowId) throw new Error("Choose a listed window for this keyboard action.");
        const id = target.windowId;
        const pressArgs = ["press", parsed.normalized, "--window-id", id];
        const res = await withSuppressedSyntheticInput(12_000, () =>
          sessions.act(ctx.chatId, pressArgs, {
            cursorLabel: `Press ${parsed.normalized}`,
            allowPhysicalInput: s.allowPhysicalInput,
            physicalFallbackArgs: pressArgs,
            beforeInput: async () => {
              // Live can skip raising an already-focused window, but still checks
              // the current focused identity and recovers if focus has changed.
              await ensureWindowFocused(ctx.chatId, target, s, signal, { press: true, forceFocus: s.allowPhysicalInput && !deps.liveDesktop });
            },
            confirmCommit: makeCommitConfirmer(ctx, pluginCtx.locale, signal),
            signal,
          }),
        );
        return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, formatActionOutcome("Pressed", parsed.normalized, res), signal);
      },
    },

    {
      name: "desktop_switch_app",
      label: "Switch or open desktop app",
      app: "desktop",
      live: true,
      description:
        'Focus an open desktop app/window ("switch_to", default) or launch an app ("open_app"). `window_id` must come from desktop_list_windows in this chat and match `app`. Blocked apps (terminals, password managers, System Settings) and Unswitch\'s own window are refused.',
      parameters: obj({
        app: str({ description: 'App name (for example "Safari", "Google Chrome", "Notes", "Calendar").' }),
        action: opt(oneOf(["switch_to", "open_app"], { description: '"switch_to" (default) or "open_app".' })),
        title: opt(str({ description: "Optional window title substring when switching between multiple windows." })),
        window_id: opt(str({ description: "Optional exact window_id from desktop_list_windows." })),
      }),
      running: (a) => `${a?.action === "open_app" ? "Opening" : "Switching to"} ${cleanText(String(a?.app ?? "app"), 40)}`,
      review: (args, ctx) => {
        const s = getSettings();
        const appName = String(args.app ?? "").trim();
        if (!appName) return { outcome: "refuse", reason: "Provide an application name." };
        const flagErr = rejectFlagLike(appName, "Application name");
        if (flagErr) return { outcome: "refuse", reason: flagErr };
        if (typeof args.title === "string" && isUnswitchWindowTitle(args.title, OWN_PORTS)) {
          return { outcome: "refuse", reason: "Computer Use cannot focus or operate Unswitch's own browser window." };
        }
        // Blocklist (on the normalised name), window_id provenance and app/window agreement.
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { app: appName, windowId: textArg(args.window_id), allowNoWindow: args.action === "open_app" || Boolean(deps.liveDesktop) },
          targetPolicy(s),
        );
        if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
        const target = resolved.target;
        if (target.selfTabActive) return { outcome: "refuse", reason: selfTabSwitchHint(target) };
        const action = t(args.action === "open_app" ? "plugin.desktop.open" : "plugin.desktop.switchTo");
        const title = textArg(args.title);
        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: target.app,
          title: `${action} ${cleanText(target.app, 60)}`,
          actionKind: "write",
          alwaysAsk: args.action === "open_app",
          fields: [
            { label: t("plugin.desktop.action"), value: action },
            ...targetFields(target),
            ...(title && !target.windowId ? [{ label: t("plugin.desktop.windowTitle"), value: cleanText(title, 80) }] : []),
          ],
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const policy = targetPolicy(s);
        const rawApp = String(args.app ?? "").trim();
        const flagErr = rejectFlagLike(rawApp, "Application name");
        if (flagErr) throw new Error(flagErr);
        const openApp = args.action === "open_app";
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { app: rawApp, windowId: textArg(args.window_id), allowNoWindow: openApp || Boolean(deps.liveDesktop) },
          policy,
        );
        if (!resolved.ok) throw new Error(resolved.reason);
        const title = textArg(args.title);
        let target = resolved.target;
        if (!openApp && !target.windowId && title) {
          // Choose the window here, from a fresh list, so the harness knows exactly which one gets focus.
          const { usable } = await sessions.listWindows(ctx.chatId, verifyOpts(s, signal));
          const wanted = normalizeAppName(target.app);
          const match = usable.find((w) => w.id && normalizeAppName(w.app) === wanted && w.title.toLowerCase().includes(title.toLowerCase()));
          if (!match) {
            throw new Error(`No ${target.app} window with a title containing "${cleanText(title, 60)}" is open. Call desktop_list_windows and pass a window_id.`);
          }
          target = { app: match.app, bundleId: match.bundleId, windowId: match.id, windowTitle: match.title };
        }
        // A minimized window may be absent from a global listing. Live can retry
        // discovery by selected name, but can only focus an exact verified window.
        target = await sessions.verifyTarget(ctx.chatId, target, { ...verifyOpts(s, signal), allowNoWindow: openApp });
        if (deps.liveDesktop && (openApp || !target.windowId || !rt.liveAppAllowed(ctx.chatId, target.app))) {
          throw new Error("Choose a single verified window from desktop_list_windows before switching.");
        }
        const appName = target.app;
        const res = await withSuppressedSyntheticInput(openApp ? 20_000 : 12_000, async () => {
          if (openApp) {
            return sessions.act(ctx.chatId, ["launch", "--activate", "--", target.bundleId ?? appName], {
              cursorLabel: `Open ${appName}`,
              openApp: true,
              signal,
            });
          }
          const focusArgs = target.windowId ? ["focus-window", "--window-id", target.windowId] : ["focus-window", "--app", appName];
          return sessions.act(ctx.chatId, focusArgs, {
            cursorLabel: `Focus ${appName}`,
            allowPhysicalInput: s.allowPhysicalInput,
            requireHeaded: true,
            signal,
          });
        });
        if (res.ok) {
          const reported = { app: res.data?.app ?? res.data?.app_name, bundleId: res.data?.bundle_id ?? res.data?.bundleId };
          if (
            (typeof reported.bundleId === "string" && isBlockedBundleId(reported.bundleId, s.extraBlockedBundleIds)) ||
            (typeof reported.app === "string" && isBlockedAppName(reported.app, s.extraBlockedBundleIds))
          ) {
            throw new Error(`Access to ${cleanText(String(reported.app ?? appName), 60)} is blocked for security and privacy.`);
          }
          sessions.setLastTarget(ctx.chatId, target);
        }
        const outcome = formatActionOutcome(openApp ? "Opened" : "Switched to", appName, res);
        if (openApp) return outcome;
        return attachPostActionScreenshot(sessions, deps, ctx.chatId, s, target, outcome, signal);
      },
    },

    {
      name: "desktop_wait",
      label: "Wait for desktop UI",
      app: "desktop",
      live: true,
      description: "Pause briefly (200ms–15s) or wait for text, an element ref, or a window title to appear before taking the next snapshot.",
      parameters: obj({
        ms: opt(num({ description: "Milliseconds to wait (clamped 200..15000, default 1000)." })),
        wait_for: opt(str({ description: "Optional visible text to wait for in the app's Accessibility tree." })),
        wait_for_element: opt(str({ description: "Optional qualified element ref (@<snap>:eN) to wait until actionable." })),
        wait_for_window: opt(str({ description: "Optional window title to wait for." })),
      }),
      running: (a) => (a?.wait_for ? `Waiting for "${cleanText(String(a.wait_for), 30)}"` : "Waiting for desktop UI"),
      // A plain pause looks at nothing. Waiting for text, a window title or an element answers a
      // question about what is on screen ("is this text there yet?"), which is reading the screen:
      // it gets the same checks as the tools that read it.
      review: (args, ctx) => {
        const s = getSettings();
        const waitFor = textArg(args.wait_for);
        const waitWin = textArg(args.wait_for_window);
        const element = textArg(args.wait_for_element);
        const flagErr = waitFlagFieldsError(args);
        if (flagErr) return { outcome: "refuse", reason: flagErr };
        if (waitWin && (protectedTitleWait(waitWin, OWN_PORTS) || sessions.containsProtectedTitle(ctx.chatId, waitWin))) {
          return { outcome: "refuse", reason: "Computer Use cannot wait on or inspect Unswitch's own browser window." };
        }
        if (element) {
          const { blockedReason } = checkRefBlocked(ctx.chatId, element, s);
          return blockedReason ? { outcome: "refuse", reason: blockedReason } : { outcome: "allow" };
        }
        if (waitFor || waitWin) return reviewRead(ctx.chatId, s, {});
        return { outcome: "allow" };
      },
      onApprove: (args, ctx) => {
        if (textArg(args.wait_for) || textArg(args.wait_for_window)) recordReadApproval(ctx.chatId, getSettings(), {});
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const ms = Math.max(200, Math.min(15_000, Math.round(Number(args.ms) || 1_000)));
        const waitFor = textArg(args.wait_for);
        const waitElement = textArg(args.wait_for_element);
        const waitWindow = textArg(args.wait_for_window);
        const flagErr = waitFlagFieldsError(args);
        if (flagErr) throw new Error(flagErr);
        if (waitWindow && (protectedTitleWait(waitWindow, OWN_PORTS) || sessions.containsProtectedTitle(ctx.chatId, waitWindow))) {
          throw new Error("Computer Use cannot wait on or inspect Unswitch's own browser window.");
        }

        if (!waitFor && !waitElement && !waitWindow) {
          sessions.setActivity(ctx.chatId, `Waiting ${Math.round(ms / 100) / 10}s`);
          try {
            await sleepAbortable(ms, signal);
          } finally {
            sessions.setActivity(ctx.chatId);
          }
          return { text: `Waited ${ms}ms.`, summary: `Waited ${Math.round(ms / 100) / 10}s` };
        }

        const cli = ["--wait-timeout", String(ms), "wait"];
        if (waitElement) {
          // Same checks as acting on the element: a known ref, not a secure field, not a blocked app.
          const { meta } = await verifyRefTarget(ctx.chatId, waitElement, s, signal);
          if (!meta.app) throw new Error("Choose an element in an identified app.");
          await sessions.verifyTarget(ctx.chatId, { app: meta.app, bundleId: meta.bundleId }, verifyOpts(s, signal));
          cli.push("--app", meta.app, "--element", waitElement, "--predicate", "actionable");
        } else {
          // The CLI scopes these waits to an app. Check every window that scope includes.
          const target = await authorizeRead(ctx.chatId, s, {}, signal);
          if (target.windowId) await sessions.verifyTarget(ctx.chatId, { app: target.app, bundleId: target.bundleId }, verifyOpts(s, signal));
          cli.push("--app", target.app);
          if (waitWindow) {
            const { all } = await sessions.listWindows(ctx.chatId, verifyOpts(s, signal));
            if (all.some(w => w.self && w.title?.normalize("NFKC").toLowerCase().includes(waitWindow.normalize("NFKC").toLowerCase()))) throw new Error("Computer Use cannot wait on its own window.");
            cli.push("--window", waitWindow);
          } else if (waitFor) cli.push("--text", waitFor);
        }
        const res = await sessions.run(ctx.chatId, cli, {
          timeoutMs: ms + 3_000,
          signal,
          activityLabel: waitFor ? `Waiting for "${cleanText(waitFor, 24)}"` : "Waiting for UI",
        });
        if (!res.ok) {
          return {
            text: `Wait condition did not match within ${ms}ms (${res.error?.message ?? "timed out"}). Take a desktop_snapshot to check current state.`,
            summary: "Wait condition timed out",
          };
        }
        const label = waitFor ?? waitWindow ?? waitElement ?? "UI";
        return {
          text: `"${label}" is ready. Take a desktop_snapshot to inspect updated refs.`,
          summary: `Ready: ${cleanText(label, 35)}`,
        };
      },
    },
  ];
}
