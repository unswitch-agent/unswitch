import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ALLOWED_SURFACES_LIST } from "../../../server/broker/desktop-command.ts";
import type { ToolImageBlock, ToolSpec } from "../../../server/core/tools.ts";
import { wrapUntrusted } from "../../../server/security/untrusted-text.ts";
import { brandCopy } from "../../../shared/brand.ts";
import { type ADNode, confirmResultTarget, type DesktopTarget, renderSnapshotTree } from "../core/agent-desktop.ts";
import { cleanText, normalizeAppName, scrubCardNumbers } from "../../../server/desktop/guardrails.ts";
import type { FastForwardSettings } from "../settings.ts";
import {
  captureRedactedFrontmost,
  captureRedactedWindow,
  captureUnredactedScreenshot,
  formatScreenshotSummary,
  needsUnredactedCapture,
  sleepAbortable,
  textArg,
} from "../desktop-review.ts";
import { type DesktopToolRuntime, targetPolicy, validateNonFlagFields } from "./common.ts";

const EMPTY_FIND_RETRY_MS = 700;

function findFlagFieldsError(args: Record<string, unknown>): string | null {
  return validateNonFlagFields([
    [textArg(args.role), "Role"],
    [textArg(args.name), "Name"],
    [textArg(args.text), "Text"],
    [textArg(args.value), "Value"],
    [textArg(args.native_id), "Native ID"],
    [textArg(args.root), "Root ref"],
  ]);
}

export function buildDesktopReadTools(rt: DesktopToolRuntime): ToolSpec[] {
  const {
    sessions,
    deps,
    getSettings,
    t,
    computerUseOffReason,
    selfTabSwitchHint,
    targetFields,
    verifyOpts,
    reviewRead,
    recordReadApproval,
    authorizeRead,
  } = rt;

  const computeScreenshotPlan = (args: Record<string, unknown>, chatId: string, s: FastForwardSettings):
    | { ok: false; reason: string }
    | { ok: true; mode: "redacted"; target?: DesktopTarget }
    | { ok: true; mode: "unredacted"; target: DesktopTarget } => {
    const appArg = textArg(args.app);
    const winArg = textArg(args.window_id);
    const unredacted = needsUnredactedCapture(appArg, s, deps);
    let target: DesktopTarget | undefined;
    if (appArg || winArg) {
      const resolved = sessions.resolveTarget(chatId, { app: appArg, windowId: winArg }, targetPolicy(s));
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      target = resolved.target;
    } else {
      const resolved = sessions.resolveTarget(chatId, { allowLast: true }, targetPolicy(s));
      if (resolved.ok) target = resolved.target;
    }
    if (target?.selfTabActive) return { ok: false, reason: selfTabSwitchHint(target) };
    if (unredacted) {
      if (!target) {
        return {
          ok: false,
          reason: "Pass `window_id` or `app` (or inspect a window first) before requesting an unredacted desktop screenshot.",
        };
      }
      return { ok: true, mode: "unredacted", target };
    }
    if (!target && !(deps.isObserving?.() ?? false)) {
      return {
        ok: false,
        reason: "Pass `window_id` or `app` (after calling desktop_list_windows), or inspect a window first before taking a screenshot.",
      };
    }
    return { ok: true, mode: "redacted", ...(target ? { target } : {}) };
  };

  return [
    {
      name: "desktop_list_windows",
      label: "List desktop windows",
      app: "desktop",
      live: true,
      description:
        "List currently open desktop windows with their app name, title, and window_id (excluding blocked apps and Unswitch's own window). Call this first: other desktop tools only accept a window_id that this tool returned in the current chat.",
      parameters: obj({}),
      running: () => "Checking open desktop windows",
      run: async (_args, ctx, signal) => {
        const s = getSettings();
        // Only the windows returned here (never blocked apps or Unswitch's own) become usable window ids.
        const { usable, selfApps = [] } = await sessions.listWindows(ctx.chatId, {
          ...verifyOpts(s, signal),
          liveSelectedApps: deps.liveDesktop?.selectedApps,
          record: true,
          activityLabel: "Checking open windows",
        });
        const selfTabBrowserKeys = new Set(usable.filter((w) => w.selfTabActive).map((w) => normalizeAppName(w.app)));
        const hiddenSelfApps = selfApps.filter((a) => !selfTabBrowserKeys.has(normalizeAppName(a)));
        const notes: string[] = [];
        if (deps.liveDesktop) {
          const missing = deps.liveDesktop.selectedApps.filter(
            (app) => !usable.some((w) => w.app.toLowerCase() === app.toLowerCase()),
          );
          if (missing.length && sessions.liveWindowAllowed(ctx.chatId)) {
            // Running apps can have zero visible windows, including minimized documents.
            // Process discovery never grants a window id or permission to launch the app.
            const running = await sessions.listRunningAppsQuiet({ chatId: ctx.chatId, ...verifyOpts(s, signal) });
            const found = missing.filter((app) =>
              sessions.hasLiveDesktopConsent(ctx.chatId, app) && running.some((item) => item.app.toLowerCase() === app.toLowerCase()),
            );
            if (found.length) {
              notes.push(`Running without a listed window (possibly minimized or on another Space): ${found.map((app) => cleanText(app, 80)).join(", ")}. Try desktop_switch_app by name, then list windows again.`);
            }
          }
        }
        if (selfTabBrowserKeys.size) {
          notes.push(
            `Note: For browser windows marked [${brandCopy().name} tab active], ONLY the ${brandCopy().name} tab is protected — other tabs in that same browser window remain accessible. Click any listed Other tabs ref directly with desktop_click, or call desktop_snapshot with that window_id if no tab refs are listed yet.`,
          );
        }
        if (hiddenSelfApps.length) {
          notes.push(
            `Note: These apps currently have a window showing ${brandCopy().name} itself, which is hidden from Computer Use for security: ${hiddenSelfApps.map((a) => cleanText(a, 60)).join(", ")}. If another window of that app is listed above, target it by its window_id.`,
          );
        }
        const selfNote = notes.length ? `\n\n${notes.join("\n")}` : "";
        if (!usable.length && !deps.liveDesktop) {
          return {
            text: `No accessible open desktop windows were found.${selfNote}`,
            summary: "No open windows found",
          };
        }
        const lines = usable.map((w) => {
          const title = scrubCardNumbers(cleanText(w.title, 120));
          const idTag = w.id ? ` [window_id: ${w.id}]` : "";
          const sizeTag = w.bounds ? ` (${Math.round(w.bounds.width)}×${Math.round(w.bounds.height)})` : "";
          const focusTag = w.focused ? " [focused]" : "";
          const hasTabs = Boolean(w.safeTabs?.length);
          const selfTabTag = w.selfTabActive
            ? hasTabs
              ? ` [${brandCopy().name} tab active — click one of the Other tabs refs to switch]`
              : ` [${brandCopy().name} tab active — snapshot this window_id to see and switch to other open tabs]`
            : "";
          const tabsTag = hasTabs
            ? ` | Other tabs (click ref to switch): ${w.safeTabs!.slice(0, 20).map((t) => `${t.refId} "${cleanText(t.name, 60)}"`).join(", ")}`
            : "";
          return `- ${w.app}${title ? ` — ${title}` : ""}${idTag}${sizeTag}${focusTag}${selfTabTag}${tabsTag}`;
        });
        return {
          text: wrapUntrusted("desktop", `Open desktop windows (${usable.length}):\n${lines.join("\n")}${selfNote}`, "desktop window titles"),
          summary: `Listed ${usable.length} desktop window${usable.length === 1 ? "" : "s"}`,
        };
      },
    },

    {
      name: "desktop_snapshot",
      label: "Inspect desktop window",
      app: "desktop",
      live: true,
      description:
        "Inspect the Accessibility tree of a target app/window and obtain qualified element refs (e.g. @s8f3k2p9:e1) for clicking, typing, or selecting. Browser snapshots also include a `Browser tabs (click ref to switch)` header whose @ref can be clicked directly with desktop_click. Pass `window_id` (only ids returned by desktop_list_windows in this chat are accepted) or `app`; without either, the last inspected target is used. The first time an app is read in a chat, the user is asked to allow it. Use skeleton=true for large windows, root=@<snap>:eN to zoom into a subtree, and surface for menus/sheets/alerts.",
      parameters: obj({
        app: opt(str({ description: 'Target app name (e.g. "Safari", "Google Chrome", "Notes", "Finder").' })),
        window_id: opt(str({ description: "Optional exact window_id from desktop_list_windows when an app has multiple windows." })),
        root: opt(str({ description: "Optional qualified element ref (e.g. @s8f3k2p9:e12) to inspect only that subtree." })),
        surface: opt(
          oneOf([...ALLOWED_SURFACES_LIST], {
            description: 'Optional Accessibility surface to inspect (default: "window").',
          }),
        ),
        skeleton: opt(bool({ description: "When true, returns a compact top-level skeleton of large windows." })),
        include_all: opt(bool({ description: "When true, includes non-interactive static text nodes as well." })),
        include_screenshot: opt(
          bool({ description: "When true, also attaches a screenshot with secure password fields masked if the target is in front (kept in RAM only; omitted when redaction is unavailable)." }),
        ),
      }),
      running: (a) => (a?.app ? `Inspecting ${cleanText(String(a.app), 40)}` : "Inspecting active desktop window"),
      review: (args, ctx) => reviewRead(ctx.chatId, getSettings(), args, { allowSelfTabStrip: true }),
      onApprove: (args, ctx) => recordReadApproval(ctx.chatId, getSettings(), args),
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const target = await authorizeRead(ctx.chatId, s, args, signal);
        const snap = await sessions.snapshot(ctx.chatId, {
          target,
          root: textArg(args.root),
          surface: textArg(args.surface),
          skeleton: args.skeleton === true,
          includeAll: args.include_all === true,
          live: Boolean(deps.liveDesktop),
          policy: targetPolicy(s),
          signal,
        });
        if (snap.appName && snap.windowId && !target.selfTabActive) {
          deps.liveDesktop?.onInspected({ ...target, app: snap.appName, windowId: snap.windowId });
        }
        let images: ToolImageBlock[] | undefined;
        let screenshotNote = "";
        if (args.include_screenshot === true) {
          // Redacted path only: this tool never shows the "unredacted" card, so it may never capture unredacted.
          try {
            const shot = await captureRedactedWindow(sessions, deps, ctx.chatId, s, target);
            images = [shot.image];
            screenshotNote = `\n\n${formatScreenshotSummary({ ...shot, redacted: true })}`;
          } catch (err) {
            screenshotNote = `\n\n[Screenshot omitted: ${err instanceof Error ? err.message : "a redacted capture is not available."}]`;
          }
        }
        return {
          text: wrapUntrusted("desktop", `${snap.rendered}${screenshotNote}`, snap.appName ? `desktop app "${snap.appName}"` : "desktop window contents"),
          images,
          summary: `Inspected ${snap.appName ?? "desktop window"}`,
        };
      },
    },

    {
      name: "desktop_find",
      label: "Find desktop elements",
      app: "desktop",
      live: true,
      description:
        "Search for UI elements in a target app or window by role, name, or text, returning qualified refs (@<snap>:eN) you can act on. Pass `window_id` (only ids returned by desktop_list_windows in this chat are accepted) or `app`; without either, the last inspected target is used. The first time an app is read in a chat, the user is asked to allow it.",
      parameters: obj({
        app: opt(str({ description: "App name to search (recommended)." })),
        window_id: opt(str({ description: "Optional window_id from desktop_list_windows." })),
        role: opt(str({ description: "Optional Accessibility role (for example: button, textfield, link, menuitem, cell)." })),
        name: opt(str({ description: "Optional visible label or accessible name." })),
        text: opt(str({ description: "Optional visible text substring." })),
        value: opt(str({ description: "Optional current element value to match." })),
        native_id: opt(str({ description: 'Optional native automation ID or spreadsheet cell address (e.g. "B7" with role: "cell").' })),
        surface: opt(
          oneOf([...ALLOWED_SURFACES_LIST], {
            description: "Optional overlay surface (menu, menubar, sheet, popover, alert).",
          }),
        ),
        root: opt(str({ description: "Optional qualified ref (@<snap>:eN) to search inside." })),
        exact: opt(bool({ description: "When true, require exact case-insensitive name match." })),
      }),
      running: (a) => `Searching desktop for ${cleanText(String(a?.name || a?.text || a?.role || "elements"), 40)}`,
      review: (args, ctx) => {
        const flagErr = findFlagFieldsError(args);
        if (flagErr) return { outcome: "refuse", reason: flagErr };
        return reviewRead(ctx.chatId, getSettings(), args);
      },
      onApprove: (args, ctx) => recordReadApproval(ctx.chatId, getSettings(), args),
      run: async (args, ctx, signal) => {
        const s = getSettings();
        const role = textArg(args.role);
        const name = textArg(args.name);
        const text = textArg(args.text);
        const value = textArg(args.value);
        const nativeId = textArg(args.native_id);
        const surface = textArg(args.surface);
        const root = textArg(args.root);
        const flagErr = findFlagFieldsError(args);
        if (flagErr) throw new Error(flagErr);
        const target = await authorizeRead(ctx.chatId, s, args, signal);
        // The scope is the harness's own target, never a model-supplied id or label.
        const cli = [
          "find",
          "--timeout-ms",
          "10000",
          "--limit",
          "50",
          ...(root ? ["--root", root] : target.windowId ? ["--window-id", target.windowId] : ["--app", target.app]),
        ];
        if (role) cli.push("--role", role);
        if (name) cli.push("--name", name);
        if (text) cli.push("--text", text);
        if (value) cli.push("--value", value);
        if (nativeId) cli.push("--native-id", nativeId);
        if (surface && !root) cli.push("--surface", surface);
        if (args.exact === true) cli.push("--exact");
        const search = () => sessions.run(ctx.chatId, cli, {
          timeoutMs: 14_000,
          signal,
          activityLabel: `Searching ${cleanText(target.app, 28)}`,
        });
        let res = await search();
        // A page describes its controls only after something first asks for them, so an empty first answer is not final.
        // Excel's cell lookup uses its second read for an exact accessible name instead.
        if (deps.liveDesktop && !deps.liveDesktop.onCellLookup && res.ok && Array.isArray(res.data?.matches) && !res.data.matches.length) {
          await sleepAbortable(EMPTY_FIND_RETRY_MS, signal);
          res = await search();
        }
        if (!res.ok) {
          const hint =
            res.errorCode === "TIMEOUT"
              ? deps.liveDesktop
                ? " Narrow the search by role or native_id, or inspect a fresh Live frame of this window."
                : " Use desktop_screenshot for large grids/canvases, or narrow with role/root/native_id."
              : "";
          throw new Error(`${res.error?.message ?? "Desktop element search failed."}${hint}`);
        }
        // Refs are stored under what the harness established (app, window id, window title), so the
        // blocked-app and Unswitch-window checks apply when they are later clicked or typed into.
        const confirmed = confirmResultTarget(res.data, target, targetPolicy(s));
        if (res.data?.protected_browser_sibling === true) sessions.recordProtectedBrowser(ctx.chatId, confirmed.app);
        deps.liveDesktop?.onInspected(confirmed);
        const tree = (res.data?.matches ?? res.data?.nodes ?? res.data?.tree ?? res.data?.elements) as ADNode | ADNode[] | undefined;
        const { lines, refMap } = renderSnapshotTree(tree, { maxLines: 120 });
        if (refMap.size) sessions.recordRefs(ctx.chatId, refMap, confirmed);
        if (deps.liveDesktop?.onCellLookup && res.data?.complete !== false && !res.data?.truncated) {
          const node = Array.isArray(tree) ? (tree.length === 1 ? tree[0] : undefined) : tree;
          const meta = node && refMap.get(node.ref_id ?? node.ref ?? "");
          if (Array.isArray(res.data?.matches) && !res.data.matches.length) {
            deps.liveDesktop.onCellLookup(null, confirmed);
          } else if (refMap.size === 1 && node && meta && !meta.secure && !meta.disabled && !node.subtree_truncated) {
            deps.liveDesktop.onCellLookup(node, confirmed);
          }
        }
        const rolesHint =
          !lines.length && Array.isArray(res.data?.roles_present) && res.data!.roles_present.length
            ? ` Available roles in window: ${res.data!.roles_present.join(", ")}.`
            : "";
        return {
          text: lines.length
            ? wrapUntrusted("desktop", `Matches (${lines.length}):\n${lines.join("\n")}`, `desktop app "${confirmed.app}"`)
            : `No matching elements were found.${rolesHint}${deps.liveDesktop ? " If you can see it, use its x and y in a fresh picture with desktop_click instead." : ""}`,
          summary: lines.length ? `Found ${lines.length} desktop match${lines.length === 1 ? "" : "es"}` : "No desktop matches",
        };
      },
    },

    {
      name: "desktop_screenshot",
      label: "Take desktop screenshot",
      app: "desktop",
      live: true,
      description:
        "Capture a screenshot directly into memory (never saved to disk) and return window dimensions plus normalized 0.0..1.0 coordinate guidance so you can click or drag cells and canvas items. Pass `window_id` (from desktop_list_windows) or `app`, or omit both to use the last inspected window. Password fields are automatically black-box masked when native capture is active; when redaction is unavailable, unredacted capture asks outside Full Control.",
      parameters: obj({
        window_id: opt(str({ description: "Optional exact window_id from desktop_list_windows (recommended)." })),
        app: opt(str({ description: "Optional app name to capture." })),
      }),
      running: (a) => (a?.app ? `Capturing ${cleanText(String(a.app), 40)}` : "Capturing screenshot"),
      targetIdentity: async (args, ctx) => {
        const s = getSettings();
        if (!s.computerUseEnabled || s.paused) return JSON.stringify({ ok: false, reason: computerUseOffReason });
        return JSON.stringify(computeScreenshotPlan(args, ctx.chatId, s));
      },
      review: (args, ctx) => {
        const s = getSettings();
        let plan: ReturnType<typeof computeScreenshotPlan>;
        if (ctx.reviewedTarget) {
          try {
            plan = JSON.parse(ctx.reviewedTarget) as ReturnType<typeof computeScreenshotPlan>;
          } catch {
            return { outcome: "refuse", reason: "The screenshot target could not be verified. Review the request again." };
          }
        } else {
          plan = computeScreenshotPlan(args, ctx.chatId, s);
        }
        if (!plan.ok) return { outcome: "refuse", reason: plan.reason };
        // Note: in `full-control` mode, applyComputerUseGuard shows ONE upfront Full Control card
        // and then skips subsequent per-app and per-screenshot cards in that chat.
        if (plan.mode === "unredacted") {
          return {
            outcome: "ask",
            request: {
              kind: "share",
              app: "desktop",
              title: t("plugin.desktop.capture", { app: cleanText(plan.target.app, 50) }),
              fields: [
                ...targetFields(plan.target),
                {
                  label: t("plugin.desktop.privacyNote"),
                  value: t("plugin.desktop.captureDetails"),
                },
              ],
              noAlways: true,
              oneTimeReason: "desktop-action",
            },
          };
        }
        if (plan.target) {
          return reviewRead(ctx.chatId, s, {
            window_id: plan.target.windowId,
            app: plan.target.app,
          });
        }
        // Frontmost observation capture: fail closed inside captureRedactedFrontmost unless read consent exists.
        return { outcome: "allow" };
      },
      onApprove: (args, ctx) => {
        const s = getSettings();
        if (!s.computerUseEnabled || s.paused) return;
        const plan = computeScreenshotPlan(args, ctx.chatId, s);
        if (plan.ok && plan.mode === "redacted" && plan.target) {
          recordReadApproval(ctx.chatId, s, { window_id: plan.target.windowId, app: plan.target.app });
        }
      },
      run: async (args, ctx, signal) => {
        const s = getSettings();
        let authorized: Extract<ReturnType<typeof computeScreenshotPlan>, { ok: true }> | undefined;
        if (ctx.reviewedTarget) {
          let parsed: ReturnType<typeof computeScreenshotPlan>;
          try {
            parsed = JSON.parse(ctx.reviewedTarget) as ReturnType<typeof computeScreenshotPlan>;
          } catch {
            throw new Error("The screenshot target could not be verified. Review the request again.");
          }
          if (!parsed.ok) throw new Error(parsed.reason);
          authorized = parsed;
        }
        const plan = authorized ?? computeScreenshotPlan(args, ctx.chatId, s);
        if (!plan.ok) throw new Error(plan.reason);

        if (plan.mode === "redacted") {
          const verifiedTarget = plan.target
            ? await sessions.verifyTarget(ctx.chatId, plan.target, { ...verifyOpts(s, signal), forceVerify: true })
            : undefined;
          // Fail closed on any redaction failure (REDACTION_INCOMPLETE, REDACTION_AMBIGUOUS, UNSUPPORTED):
          // never silently downgrade to captureUnredactedScreenshot, even in Full Control mode.
          const shot = verifiedTarget
            ? await captureRedactedWindow(sessions, deps, ctx.chatId, s, verifiedTarget)
            : await captureRedactedFrontmost(sessions, deps, ctx.chatId, s);
          return {
            text: formatScreenshotSummary({
              app: shot.app,
              windowTitle: shot.windowTitle,
              windowId: shot.windowId ?? verifiedTarget?.windowId,
              bounds: shot.bounds ?? verifiedTarget?.bounds,
              imageWidth: shot.imageWidth,
              imageHeight: shot.imageHeight,
              redacted: true,
            }),
            images: [shot.image],
            summary: `Captured ${cleanText(shot.app, 40)}`,
          };
        }

        // Unredacted capture must stay bound to the exact target shown on the approval card.
        const pinnedTarget = plan.target;
        const target = await sessions.verifyTarget(ctx.chatId, pinnedTarget, verifyOpts(s, signal));
        const unredacted = await captureUnredactedScreenshot(sessions, ctx.chatId, s, {
          app: target.app,
          bundleId: target.bundleId,
          windowId: target.windowId,
          signal,
        });
        return {
          text: formatScreenshotSummary({
            app: target.app,
            windowTitle: target.windowTitle,
            windowId: target.windowId,
            bounds: target.bounds,
            imageWidth: unredacted.imageWidth,
            imageHeight: unredacted.imageHeight,
            redacted: false,
          }),
          images: [unredacted.image],
          summary: `Captured ${cleanText(target.app, 40)}`,
        };
      },
    },
  ];
}
