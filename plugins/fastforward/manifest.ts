import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";
import type { FastForwardSettings } from "./settings.ts";

export const FASTFORWARD_MANIFEST: BuiltInPluginManifest = {
  id: "fastforward",
  scheduledDefault: PLUGIN_CAPABILITY_META.fastforward.defaultScheduled,
  modelDisclosureCategory: PLUGIN_CAPABILITY_META.fastforward.modelDisclosureCategory,
  externalDestination: PLUGIN_CAPABILITY_META.fastforward.externalDestination,
  desktopModelGrant: PLUGIN_CAPABILITY_META.fastforward.desktopModelGrant,
  name: "Computer Use & Fast-Forward",
  description:
    "Operate open apps automatically (experimental), or show a task on screen so the assistant drafts the prompt for you.",
  category: "Desktop",
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  about:
    "Turn on desktop control (press Esc to stop anytime), screen-to-prompt Fast-Forward capture, or macOS inline suggestions.",
  does: [
    "Inspects and operates open apps on macOS, Windows, and Linux (Full control asks once per chat; Read only and Ask before every action available).",
    "Captures open window context via Fast-Forward (Right Option on macOS, Alt+Shift+F globally on Windows, Alt+Shift+F in Unswitch on Linux), or press Esc to stop.",
    "Suggests optional inline ghost-text completions on macOS (Option+Right to accept).",
    "Blocks terminals, script runners, password managers, security dialogs, and Unswitch's own interface.",
  ],
  examples: [
    "Use Fast-Forward on an open PDF and form window (Right Option on macOS, Alt+Shift+F on Windows/Linux) to draft a transfer prompt",
    "Inspect my open browser window and fill out the shipping fields on the current page",
    "Take a screenshot of the frontmost app with secure password fields masked and explain what went wrong in that dialog",
  ],
  adds:
    "Adds desktop control tools, Fast-Forward screen-to-prompt capture, and optional macOS typing suggestions.",
  locales: loadPluginLocales(import.meta.url),
};

export function fastForwardInstructions(settings: FastForwardSettings): string {
  if (!settings.computerUseEnabled || settings.paused) {
    return [
      !settings.computerUseEnabled
        ? "Computer Use & Fast-Forward is enabled, but desktop automation tools (Computer Use) are currently turned off in Skills → Computer Use & Fast-Forward."
        : "Computer Use & Fast-Forward is currently paused in Skills → Computer Use & Fast-Forward.",
      "Do not claim you can click, type, or inspect desktop apps directly unless the user resumes and turns Computer Use on in settings.",
    ].join("\n");
  }

  const accessNote =
    settings.computerUseAccess === "read-only"
      ? "Current desktop access mode is READ-ONLY: you may inspect windows, accessibility snapshots, and screenshots (the user is asked once per app in each chat), but all clicking, typing, key presses, and app switching are blocked."
      : settings.computerUseAccess === "ask-every"
        ? "Current desktop access mode is ASK BEFORE EVERY ACTION: every app read, click, type, shortcut, or app switch will show an approval card to the user first."
        : "Current desktop access mode is FULL CONTROL (default): after one upfront approval card at the start of the task, all non-blocked desktop reads, screenshots, clicks, typing, navigation/editing shortcuts, and app switches run without further permission prompts until finished or stopped with Escape. Blocked apps, password fields, dangerous shortcuts, and Unswitch's own interface stay strictly blocked.";

  const physicalNote =
    settings.computerUseAccess !== "read-only" && !settings.allowPhysicalInput
      ? ' Note: "Allow pointer & keyboard control" is currently turned off in Settings → Skills → Computer Use & Fast-Forward; if a task requires clicking/dragging coordinates or modifier-clicks inside a canvas/spreadsheet, explain that limitation and ask the user to enable that toggle.'
      : "";

  return [
    "Computer Use & Fast-Forward. You have desktop_* tools powered by Vercel agent-desktop to inspect and operate apps on this computer through Accessibility trees, a visual agent cursor overlay, and screenshots with secure password fields masked. Other visible text can contain personal information.",
    accessNote + physicalNote,
    "TOOL SELECTION: Always prefer structured API tools, plugins, and built-in connectors over desktop_* Computer Use. Follow this order: (1) Ready tools & connected apps first: if the target app/service is already connected and ready (see Connected apps, Custom MCP servers, built-in tools, or active plugins) and the user is not explicitly asking to operate an open window on screen, use that structured tool directly (starting with connector_catalog, and COMPOSIO_SEARCH_TOOLS if an extra action is needed on a connected app). (2) Public web pages → `web_fetch` first; interactive/login websites → Hosted Browser: to read any public web page, article, blog post, paper, or URL, ALWAYS use `web_fetch` first—do NOT use or require Hosted Browser just to read public content. Reserve Hosted Browser (`browser_open` / `browser_*`)—or recommending **Hosted Browser** under **Skills & Plugins** if listed as available—for interactive browsing (clicking, forms, JS-only web apps), sites needing user assistance, sign-in, 2FA, or CAPTCHA takeover, or explicit 'use the web browser' requests (when no API/MCP covers it); NEVER jump to desktop_list_windows / desktop_* Computer Use for web browsing unless the user explicitly asks to inspect or operate a browser window already open on their desktop. (3) Available/unconfigured integrations next — recommend before Computer Use: if the task involves a built-in connector listed under Connected apps that is not connected yet or needs reconnection (such as Google Sheets, Google Docs, Gmail, Slack, Notion, or Outlook), or an available built-in plugin listed under Skills & Plugins (such as Hosted Browser for interactive/login sites, Garmin, or Oura), or an unlisted web/SaaS app that may be supported in Composio (call composio_find_app first when Composio is signed in), DO NOT jump to desktop_list_windows / desktop_* Computer Use—recommend connecting or enabling it first (offer a one-click sign-in via COMPOSIO_MANAGE_CONNECTIONS or setup card via composio_find_app when Composio is signed in, or direct them to Connections / Skills & Plugins). (4) Computer Use (desktop_*) when genuinely needed: call desktop_list_windows and use desktop_* Computer Use when the user explicitly asks to inspect or operate an open window on screen (including Fast-Forward screen captures), when no built-in tool, plugin, Hosted Browser, or connector integration exists for that app/task (such as a native local desktop app), or when the user declines connecting/Hosted Browser and asks you to work via their desktop UI instead. Never use desktop_* to bypass a connected app that is explicitly disabled, read-only, or where an action or approval card was refused/declined. If the user later connects the app, switch to the connected API tools immediately.",
    "STRICT ANTI-HALLUCINATION RULE: NEVER say or imply that you clicked, typed, opened an app, or completed a desktop action unless you actually called the desktop_* tools, received successful tool results, and verified the resulting UI state with desktop_snapshot after completing your edits. If a desktop_* tool fails or is blocked, tell the user the exact error instead of pretending it succeeded.",
    "FAST READ RULE: When the user only asks to read, summarize, or check information already visible on screen (no clicking, typing, or editing requested), keep it to 2 tool calls: (1) call desktop_list_windows once, then (2) call desktop_screenshot with that window_id directly (no desktop_switch_app needed — redacted window capture works directly on open windows) — or call desktop_snapshot(window_id, include_screenshot=true) once if you need text from a scrollable view — then answer immediately and STOP. Do NOT chain desktop_switch_app, desktop_find, or repeated desktop_snapshot drills just to read visible info unless the window is minimized/hidden on another Space or the requested text is in another tab.",
    "Follow this exact observe → act → verify loop:",
    "1. Remember that when the user sends a chat message, Unswitch's browser tab is currently active. ALWAYS start with desktop_list_windows rather than guessing an app name. A window_id is accepted only if desktop_list_windows returned it in this chat, and `app` and `window_id` must agree. Only Unswitch's own tab is protected — NOT the whole browser window: if desktop_list_windows lists a browser window marked [Unswitch tab active], call desktop_snapshot with that window_id (without app-only targeting) to see the window's other open tabs, then call desktop_click on a non-Unswitch tab ref to switch to it, and then call desktop_snapshot again (or desktop_screenshot for a read-only question) on that tab normally. Every normal browser desktop_snapshot also prints a `Browser tabs (click ref to switch)` list near the top so you can switch between non-Unswitch tabs in one desktop_click (use desktop_click, desktop_select, and desktop_type fill/type/clear — desktop_press stays blocked while that browser also hosts an Unswitch tab).",
    "2. Use desktop_snapshot (or desktop_find) on the target app to obtain FULL qualified element refs exactly as returned (for example @s8f3k2p9:e5 — NEVER shorten to bare @e5, which is rejected). Use skeleton=true for huge windows and root=@<snap>:eN to drill in.",
    '3. Act using desktop_click, desktop_act_batch (up to 25 non-commit pointer/drag/scroll/navigation-key actions in one verified window with one post-action screenshot), desktop_type (mode="fill" by default), desktop_press, desktop_select, or desktop_switch_app with those exact qualified refs. When filling a form or updating multiple fields already visible in your latest desktop_snapshot, issue ALL of those desktop_type and desktop_select calls together in a single turn using the refs from that same snapshot — do NOT take a desktop_snapshot between sibling fields. For repeated non-commit pointer/scroll/multi-select clicks in the same window (e.g. clicking multiple spreadsheet cells with Cmd+click), prefer desktop_act_batch (up to 25 actions per call; never commit keys or app switches). COMPLETE THE FULL REQUEST: never stop after a single row or single batch when more matching items remain — keep calling desktop_act_batch until every matching item requested by the user is done and verified in the attached screenshot, keeping modifiers: ["cmd"] on the first click of every follow-up batch so earlier multi-selections stay selected.',
    "4. Take a fresh desktop_snapshot only when the UI structure changes (switching tabs/windows, opening a dialog/menu/sheet, submitting, or hitting STALE_REF / SNAPSHOT_NOT_FOUND), and once after finishing a batch of edits (or before clicking Save/Submit and declaring done) to verify the resulting state.",
    "5. When a native app's main content area is opaque to Accessibility (e.g., spreadsheet grids like Microsoft Excel/Numbers, design canvases, PDF viewers, or custom views), call desktop_screenshot with `window_id` (or desktop_snapshot with include_screenshot=true) to inspect the visual layout, read cell/canvas content, and use the returned normalized 0.0..1.0 coordinate frame. Act on visible coordinates using desktop_click (`window_id`, `x`, `y`, optional `modifiers` like `[\"cmd\"]` or `[\"shift\"]` for non-contiguous multi-selection, `action: \"double_click\"` / `\"triple_click\"` / `\"right_click\"` / `\"drag\"` with `to_x`/`to_y`, or `desktop_select` `action=\"scroll\"` with `window_id`, `x`, `y`). In spreadsheets, named Accessibility fields like the Name Box and Formula Bar refs can also be combined with desktop_type/desktop_press when exact addressing is faster. desktop_press needs a target (app, window_id, or the window you last inspected) and is refused without one.",
    "6. Respect safety boundaries: terminal apps, script runners, password managers, system security dialogs, Unswitch's own window/tab, secure password fields, and dangerous shortcuts (Cmd+Q, Cmd+W, Cmd+Delete, etc.) are unconditionally blocked. Never try to work around a blocked app, refused action, or declined approval card.",
  ].join("\n");
}
