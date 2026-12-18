// Single-window action batching tool (`desktop_act_batch`).
// Accepts 1..MAX_DESKTOP_BATCH_ACTIONS (25) non-commit pointer/scroll/navigation-key actions in one verified window,
// reviews every action before the first runs, re-verifies live state before each sub-action
// inside the broker, counts every sub-action against the turn budget, stops on the first change/failure,
// and attaches one redacted post-action screenshot.

import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { detectHostPlatform } from "../../../shared/host-platform.ts";
import {
  describeBatchAction,
  MAX_DESKTOP_BATCH_ACTIONS,
  parseBatchAction,
  type DesktopBatchAction,
} from "../../../server/broker/desktop-batch.ts";
import type { ToolSpec } from "../../../server/core/tools.ts";
import { cleanText } from "../../../server/desktop/guardrails.ts";
import {
  attachPostActionScreenshot,
  judgeDesktopAction,
  textArg,
} from "../desktop-review.ts";
import { type DesktopToolRuntime, targetPolicy } from "./common.ts";

function parseBatchArgs(args: Record<string, unknown>):
  | { ok: true; value: { windowId?: string; app?: string; actions: DesktopBatchAction[] } }
  | { ok: false; reason: string } {
  const windowId = textArg(args.window_id);
  const app = textArg(args.app);
  if (!Array.isArray(args.actions) || args.actions.length === 0) {
    return { ok: false, reason: `Provide between 1 and ${MAX_DESKTOP_BATCH_ACTIONS} actions in \`actions\`.` };
  }
  if (args.actions.length > MAX_DESKTOP_BATCH_ACTIONS) {
    return { ok: false, reason: `desktop_act_batch accepts at most ${MAX_DESKTOP_BATCH_ACTIONS} actions per call.` };
  }
  const platform = detectHostPlatform();
  const actions: DesktopBatchAction[] = [];
  for (let i = 0; i < args.actions.length; i++) {
    const parsed = parseBatchAction(args.actions[i], platform);
    if (!parsed.ok) return { ok: false, reason: `Action #${i + 1}: ${parsed.reason}` };
    actions.push(parsed.value);
  }
  return { ok: true, value: { windowId, app, actions } };
}

export function buildDesktopBatchTools(rt: DesktopToolRuntime): ToolSpec[] {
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
  } = rt;

  return [
    {
      name: "desktop_act_batch",
      label: "Run short desktop action batch",
      app: "desktop",
      live: true,
      description:
        `Run up to ${MAX_DESKTOP_BATCH_ACTIONS} sequential non-commit pointer, scroll, drag, hover, or navigation-key actions in ONE verified window, then return one redacted screenshot. Ideal for multi-cell selection (e.g. click + Cmd+click cells across multiple rows), drag + scroll, or navigation sequences. If a task requires more than ${MAX_DESKTOP_BATCH_ACTIONS} actions, call desktop_act_batch repeatedly until the entire request is finished (keep modifiers like ["cmd"] on the first click of follow-up batches so earlier selections stay selected). Never allows commit keys (Return, Space, Cmd+Return), app launch, or app switching. Stops immediately on any window title change, focus change, new dialog, commit button, physical user input, or error, reporting what completed and what did not.`,
      parameters: obj({
        window_id: opt(str({ description: "Window ID from desktop_list_windows (defaults to your last inspected window)." })),
        app: opt(str({ description: "Optional matching app name for the target window." })),
        actions: arr(
          obj({
            action: oneOf(
              ["click", "double_click", "triple_click", "right_click", "hover", "drag", "scroll", "press"],
              { description: "Action type to execute in order." },
            ),
            x: opt(num({ description: "Normalized X coordinate (0.0..1.0) inside the target window." })),
            y: opt(num({ description: "Normalized Y coordinate (0.0..1.0) inside the target window." })),
            to_x: opt(num({ description: 'Destination normalized X (0.0..1.0) when action is "drag".' })),
            to_y: opt(num({ description: 'Destination normalized Y (0.0..1.0) when action is "drag".' })),
            modifiers: opt(
              arr(
                oneOf(["cmd", "shift", "alt", "ctrl"], { description: 'Held modifier key: "cmd", "shift", "alt", or "ctrl".' }),
                { description: 'Optional modifier keys held during click (e.g. ["cmd"]).' },
              ),
            ),
            direction: opt(oneOf(["up", "down", "left", "right"], { description: 'Scroll direction when action is "scroll".' })),
            amount: opt(num({ description: 'Scroll steps (1..30, default 5) when action is "scroll".' })),
            keys: opt(str({ description: 'Non-commit key/shortcut when action is "press" (e.g. "tab", "down", "cmd+c").' })),
          }),
          { description: `Ordered list of 1 to ${MAX_DESKTOP_BATCH_ACTIONS} non-commit actions to perform in this window.` },
        ),
      }),
      running: (a) => {
        const count = Array.isArray(a?.actions) ? a.actions.length : 0;
        return count > 0 ? `Running ${count} desktop actions` : "Running desktop batch";
      },
      review: (args, ctx) => {
        const s = getSettings();
        const parsed = parseBatchArgs(args);
        if (!parsed.ok) return { outcome: "refuse", reason: parsed.reason, retryable: true };
        const { windowId, app, actions } = parsed.value;
        const hasPress = actions.some((act) => act.action === "press");
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { windowId, app, allowLast: !windowId && !app, press: hasPress },
          targetPolicy(s),
        );
        if (!resolved.ok) return { outcome: "refuse", reason: resolved.reason, ...(resolved.retryable ? { retryable: true } : {}) };
        const target = resolved.target;
        if (!target.windowId) {
          return { outcome: "refuse", reason: "Choose a listed window (window_id) from desktop_list_windows before running a batch.", retryable: true };
        }
        if (target.selfTabActive) {
          return { outcome: "refuse", reason: selfTabSwitchHint(target) };
        }
        const summaryLines = actions.map((act, idx) => `${idx + 1}. ${describeBatchAction(act)}`);
        return judgeDesktopAction(s, {
          locale: pluginCtx.locale,
          sessionApp: target.app,
          title: `Run ${actions.length} action${actions.length === 1 ? "" : "s"} in ${cleanText(target.app, 50)}`,
          actionKind: "write",
          alwaysAsk: true,
          fields: [
            { label: t("plugin.desktop.action"), value: `batch (${actions.length})` },
            ...targetFields(target),
          ],
          body: summaryLines.join("\n"),
        });
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const parsed = parseBatchArgs(args);
        if (!parsed.ok) throw new Error(parsed.reason);
        const { windowId, app, actions } = parsed.value;
        const hasPress = actions.some((act) => act.action === "press");
        const resolved = sessions.resolveTarget(
          ctx.chatId,
          { windowId, app, allowLast: !windowId && !app, press: hasPress },
          targetPolicy(s),
        );
        if (!resolved.ok) throw new Error(resolved.reason);
        const target = await sessions.verifyTarget(ctx.chatId, resolved.target, {
          ...verifyOpts(s, signal),
          press: hasPress,
        });
        if (!target.windowId) {
          throw new Error("Choose a listed window (window_id) from desktop_list_windows before running a batch.");
        }

        const result = await sessions.actBatch(
          ctx.chatId,
          { windowId: target.windowId, app: target.app, actions },
          {
            cursorLabel: `Batch (${actions.length}) in ${target.app}`,
            allowPhysicalInput: s.allowPhysicalInput,
            beforePhysicalInput: focusBeforePhysicalInput(ctx.chatId, target, s, signal, { press: hasPress }),
            signal,
          },
        );

        const completedLines = result.completed.length
          ? result.completed.map((c) => `  - #${c.index + 1}: ${c.detail}`).join("\n")
          : "  (none)";
        const notRunLines = result.notRun.length
          ? result.notRun.map((c) => `  - #${c.index + 1}: ${c.detail}`).join("\n")
          : "  (none)";

        const verifyHint = deps.liveDesktop
          ? ""
          : `Check the attached screenshot: if more items or rows remain for the user's request, issue another desktop_act_batch right away (keep modifiers like ["cmd"] on the first click of follow-up batches so earlier selections stay selected).`;
        const header = result.ok
          ? `Executed ${result.completed.length}/${actions.length} action${result.completed.length === 1 ? "" : "s"} in ${result.app || target.app}. ${verifyHint}`
          : `Batch stopped early (${result.stoppedReason}) after ${result.completed.length}/${actions.length} action${actions.length === 1 ? "" : "s"} in ${result.app || target.app}.${result.stoppedMessage ? ` ${result.stoppedMessage}` : ""}`;

        const body = `${header}\nCompleted:\n${completedLines}\nDid not run:\n${notRunLines}`;
        const summary = result.ok
          ? `Ran ${result.completed.length} actions in ${cleanText(target.app, 40)}`
          : `Stopped batch (${result.completed.length}/${actions.length}) in ${cleanText(target.app, 40)}`;

        const updatedTarget = {
          ...target,
          ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
          ...(result.bounds ? { bounds: result.bounds } : {}),
        };
        if (deps.liveDesktop) {
          if (result.completed.length) deps.liveDesktop.onDispatched(updatedTarget, result.completed.length);
          if (!result.ok) deps.liveDesktop.onBatchStopped?.(result.stoppedReason);
          return { text: body, summary, isError: !result.ok };
        }
        return attachPostActionScreenshot(
          sessions,
          deps,
          ctx.chatId,
          s,
          updatedTarget,
          { text: body, summary },
          signal,
        );
      },
    },
  ];
}
