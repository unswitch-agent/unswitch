// Structured Playwright tools for Gate 1 Hosted Browser.
import { translator } from "../../shared/messages.ts";
import { arr, bool, compile, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { httpTarget } from "../../shared/http-target.ts";
import type { BrowserLayoutItem, BrowserPopupScroll } from "../../server/broker/browser-actions.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { showInvisible } from "../../server/connectors/review-card.ts";
import { credentialFinding, safeUrlDisplay } from "../../server/disclosure/precheck.ts";
import type { ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { permissionRevision } from "../../server/security/permission-revision.ts";
import { user } from "../../server/store/db.ts";
import {
  allowedForSession, browserLinkSite, browserTypingOptions, reviewBrowserClick, reviewBrowserOpen,
  reviewBrowserPointer, reviewBrowserPress, reviewBrowserType, sessionOffer, validateBrowserOpenUrl,
} from "./review.ts";
import { browserChatTyping, changeBrowserSite, savedBrowserOrigins } from "../../server/store/browser-sites.ts";
import { browserUpload } from "./upload.ts";
import { browserBridge, forgetsCrashedSession } from "./session-bridge.ts";

function hostLabel(rawUrl: string): string {
  try { return new URL(rawUrl).hostname.replace(/^www\./, ""); } catch { return "web page"; }
}

const modelSafeUrl = (url: string) =>
  credentialFinding(url) === "credential" ? `${safeUrlDisplay(url)} (signed URL token hidden)` : url;

// Use only the broker's state for this result. A previous page's blocked
// requests or another approved site's resource permission can be misleading.
function permissionNote(snap: BrowserSessionSnapshot, current: BrowserSessionSnapshot | null | undefined, result: Record<string, unknown>) {
  if (current?.scopeId !== snap.scopeId || current.chatId !== snap.chatId ||
      current.docEpoch !== result.docEpoch || current.currentUrl !== result.url) return "";
  const origin = httpTarget(current.currentUrl)?.origin;
  const blocked = current.blockedOrigins ?? [];
  const lines: string[] = [];
  if (origin && current.approvedOrigins.includes(origin)) {
    if (current.resourceOrigins?.includes(origin)) lines.push(`Site resources already allowed for ${origin}.`);
    else if (blocked.some(row => !row.hardDenied && !row.navigation && row.resourceParent === origin)) {
      lines.push(`Site resources are off for ${origin}.`);
    }
  }
  if (blocked.length) {
    // A blocked destination can otherwise disappear behind fonts or images.
    const first = blocked.toSorted((a, b) => Number(!!b.navigation) - Number(!!a.navigation)).slice(0, 6);
    lines.push(`Blocked sites (${blocked.length}):`);
    for (const row of first) {
      const kind = row.hardDenied ? "denied by Web Policy"
        : row.navigation ? "page destination needs separate approval"
        : row.resourceParent && row.resourceParent === origin ? "page resource" : "unapproved request";
      lines.push(`${row.origin} [${kind}]`);
    }
  } else if (lines.length) lines.push("No blocked sites reported.");
  return lines.length ? "\n" + lines.join("\n") : "";
}

function navigationFailure(status: unknown, url: string, permissions: string) {
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) return;
  // A redirect may have consumed a signed invitation before the connection
  // failed. Keep the URL, query tokens and page title out of the failure.
  const summary = `Could not load ${hostLabel(url)} (HTTP ${status})`;
  const guidance = status >= 500
    ? "The site may have received the request. Check the result before retrying. Do not automatically replay a one-time link or form submission."
    : "Use browser_snapshot to inspect the page before taking further action.";
  return {
    isError: true, summary,
    text: `${guidance}\n${wrapUntrusted("web-page", summary + (status === 403 ? permissions : ""))}`,
  };
}

function activeScopeOrThrow(ctx: ToolContext): BrowserSessionSnapshot {
  const snap = browserBridge.getSnapshotForChat(ctx.chatId);
  if (!snap) throw new Error("No active hosted browser session in this chat. Call browser_open first.");
  return snap;
}

function permissionKey(ctx: ToolContext) {
  const snap = browserBridge.getSnapshotForChat(ctx.chatId);
  return JSON.stringify([snap?.scopeId, snap?.permissionRevision, permissionRevision(user(ctx.userId).settings)]);
}

function pageTarget(args: Record<string, unknown>, ctx: ToolContext) {
  const snap = activeScopeOrThrow(ctx);
  const refs = [args.ref, args.fromRef, args.toRef].map(ref =>
    typeof ref === "string" ? browserBridge.getCachedRef(ctx.chatId, ref.trim()) : undefined);
  return JSON.stringify([snap.scopeId, snap.modeEpoch, snap.docEpoch, snap.currentUrl, snap.permissionRevision, snap.viewport, refs]);
}

async function syncSnapshot(ctx: ToolContext, scopeId: string, signal?: AbortSignal) {
  const current = await getBrokerClient().call<BrowserSessionSnapshot | null>("browser.current", { chatId: ctx.chatId }, { signal }).catch(() => null);
  if (current?.scopeId === scopeId && browserBridge.getSnapshotForChat(ctx.chatId)?.scopeId === scopeId) {
    browserBridge.updateSnapshot(current);
    return current;
  }
}

async function pageAction(ctx: ToolContext, snap: BrowserSessionSnapshot, action: Record<string, unknown>, signal?: AbortSignal) {
  let result: Record<string, unknown> | undefined;
  try {
    result = await getBrokerClient().call<Record<string, unknown>>("browser.action", {
      scopeId: snap.scopeId, grant: ctx.browserGrant,
      action: { ...action, origin: new URL(snap.currentUrl).origin, docEpoch: snap.docEpoch },
      ...(snap.sessionActions ? { sessionRevision: snap.permissionRevision } : {}),
    }, { signal });
    return result;
  } finally {
    // The broker may have accepted the grant before a hit test or guest command
    // failed. Reconcile even after cancellation, without replaying the action.
    if (ctx.browserGrant || (!result && snap.sessionActions)) {
      await syncSnapshot(ctx, snap.scopeId, AbortSignal.timeout(2_000));
    } else if (result && (snap.mode !== "agent" || result.docEpoch !== snap.docEpoch || result.url !== snap.currentUrl)) {
      await syncSnapshot(ctx, snap.scopeId, signal);
    }
  }
}

// Avoid sending the same private invitation or sign-in URL back to the model
// on every interaction. A real navigation still goes through result review.
function navigationNotice(snap: BrowserSessionSnapshot, result: Record<string, unknown>) {
  return typeof result.url === "string" && result.url !== snap.currentUrl ? ` Current URL: ${modelSafeUrl(result.url)}` : "";
}

const snapshotParameters = obj({
  offset: opt(int({ minimum: 0, maximum: 100_000, description: "Start at the previous nextOffset, or 0 for a new search." })),
  query: opt(str({ maxLength: 128, description: "Find controls containing this text in their label, ignoring case. Omit to list all controls." })),
  includeScreenshot: opt(bool({ description: "Include a bounded JPEG screenshot for visual layout inspection." })),
  includeLayout: opt(bool({ description: "Include viewport bounds for controls, visible labels (such as day/time headers), and custom grid/canvas widgets for browser_pointer." })),
});
const snapshotValidator = compile(snapshotParameters);
const invalidSnapshot = "Use an integer offset from 0 to 100000, a query up to 128 characters, and booleans for includeScreenshot and includeLayout.";

function snapshotOptions(args: Record<string, unknown>) {
  const values = typeof args?.query === "string" ? { ...args, query: args.query.trim() } : args;
  // The guest and broker bound JavaScript string length, including Unicode surrogate pairs.
  if (!snapshotValidator.check(values) || (values.query?.length ?? 0) > 128) return;
  return {
    offset: values.offset ?? 0,
    query: values.query ?? "",
    includeScreenshot: values.includeScreenshot === true,
    ...(values.includeLayout === true ? { includeLayout: true } : {}),
  };
}

function trimTakeoverReason(raw: unknown, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const clean = raw.trim();
  if (!clean) return fallback;
  if (clean.length <= 400) return clean;
  const slice = clean.slice(0, 399);
  const ws = slice.lastIndexOf(" ");
  return (ws >= 200 ? slice.slice(0, ws) : slice).replace(/[\s,.;:–-]+$/, "") + "…";
}

function formatSnapshotForModel(result: Record<string, unknown>, permissions: string, includeLayout = false, hasQuery = false): string {
  const url = String(result.url ?? "");
  const title = String(result.title ?? "");
  const elements = Array.isArray(result.elements) ? (result.elements as BrowserElementRef[]) : [];
  const layout = Array.isArray(result.layout) ? (result.layout as BrowserLayoutItem[]) : [];
  const popupScroll = result.popupScroll && typeof result.popupScroll === "object"
    ? (result.popupScroll as BrowserPopupScroll) : undefined;
  const vp = result.viewport && typeof result.viewport === "object"
    ? (result.viewport as { width?: number; height?: number }) : undefined;
  const scrollHint = (() => {
    if (!popupScroll || (!popupScroll.canScrollUp && !popupScroll.canScrollDown)) return "";
    const dirs = [popupScroll.canScrollUp ? "up" : "", popupScroll.canScrollDown ? "down" : ""].filter(Boolean).join(" or ");
    const target = popupScroll.ref
      ? `ref: "${popupScroll.ref}"`
      : popupScroll.bounds
        ? `x: ${Math.round(popupScroll.bounds.x + popupScroll.bounds.w / 2)}, y: ${Math.round(popupScroll.bounds.y + popupScroll.bounds.h / 2)}`
        : "";
    const dy = popupScroll.canScrollDown ? 360 : -360;
    return target
      ? `Open dropdown is scrollable (${dirs}). Call browser_scroll(dy: ${dy}, ${target}) to reveal more options.`
      : "";
  })();
  const lines = [
    ...(result.dialogText ? ["Dialog text:", String(result.dialogText), ""] : []),
    `URL: ${modelSafeUrl(url)}${permissions}`,
    ...(title ? [`Title: ${title}`] : []),
    ...(includeLayout && vp?.width && vp?.height ? [`Viewport: ${vp.width}x${vp.height}`] : []),
    ...(result.hasCaptchaSignal ? ["Notice: Possible CAPTCHA or anti-bot challenge detected. Call browser_request_takeover instead of attempting to bypass it."] : []),
    ...(result.hasPasswordField ? ["Notice: Password field present on page (agent typing is disabled; call browser_request_takeover if user action is needed)."] : []),
    "",
    ...(result.filePicker ? ["File picker open. Call browser_upload with file_ids and omit ref."] : []),
    ...(scrollHint ? [scrollHint] : []),
    "Interactive elements:",
    ...(elements.length
      ? elements.map((e) => {
          const flags = [
            e.isPassword ? "password" : "",
            e.isSubmit ? "submit" : "",
            e.isFileInput ? "file upload" : "",
            e.isDownloadLink ? "download-disabled" : "",
            e.disabled ? "disabled" : "",
            e.readonly ? "readonly" : "",
            e.inPopup ? "popup" : "",
            e.inDialog ? "dialog" : "",
            e.checked ? "checked" : "",
            e.selected ? "selected" : "",
            e.expanded ? "expanded" : "",
          ].filter(Boolean);
          const rect = includeLayout && e.bounds ? ` @[${e.bounds.x},${e.bounds.y} ${e.bounds.w}x${e.bounds.h}]` : "";
          const roleLabel = e.tag === "select" ? "select" : (e.role || e.tag);
          const nameLabel = e.name || "(unlabeled)";
          const valSuffix = e.value && e.value !== e.name ? ` = "${e.value}"` : "";
          const optSuffix = e.tag === "select" && e.options?.length
            ? ` (${e.optionCount ?? e.options.length} options${hasQuery ? "; matching: " : ": "}${e.options.join(", ")})`
            : "";
          return `${e.ref} [${roleLabel}] ${nameLabel}${valSuffix}${flags.length ? ` (${flags.join(", ")})` : ""}${optSuffix}${rect}`;
        })
      : ["(No controls matched this page of results)"]),
    ...(includeLayout && layout.length
      ? [
          "",
          "Layout landmarks & custom widgets:",
          ...layout.map((item) => {
            const grid = item.cols && item.rows
              ? ` (${item.cols} cols x ${item.rows} rows${item.cellW && item.cellH ? `, cell ~${item.cellW}x${item.cellH}` : ""})`
              : "";
            const label = item.text ? ` ${item.text}` : "";
            return `[${item.kind}]${label}${grid} @[${item.x},${item.y} ${item.w}x${item.h}]`;
          }),
        ]
      : []),
    "",
    "Visible page text:",
    String(result.text ?? "(No readable text)"),
  ];
  const { nextOffset } = result;
  const more = typeof nextOffset === "number"
    ? `More controls (nextOffset: ${nextOffset}). Call browser_snapshot with offset: ${nextOffset} and the same query.\n`
    : "";
  return more + "To find a control, call browser_snapshot with query set to part of its label and offset: 0. Only the latest refs work.\n" +
    wrapUntrusted("web-page", lines.join("\n"));
}

export function browserTools(): ToolSpec[] {
  return ([
    browserUpload,
    {
      name: "browser_open",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Open in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      recheckBeforeRun: true,
      dispatchPolicyKey: permissionKey,
      description:
        "Open an external HTTP or HTTPS website in Unswitch's sandboxed Chromium browser (Hosted Browser) ONLY when interactive browsing is needed (clicking, forms, JS-only web apps) or user assistance, sign-in, 2FA, or CAPTCHA takeover is required—or after web_fetch cannot read a JS-rendered or gated page. Do NOT use this just to read a public article, blog post, paper, or static webpage; use web_fetch instead. Prefer this over desktop_* Computer Use for interactive websites.",
      parameters: obj({
        url: str({ description: "Full HTTP(S) URL, @prompt:1 for the first link in this user message (1-based), or an exact @mail reference from this turn. Use references for long or signed links so tokens and hash routes stay intact." }),
      }),
      running: (a) => `Opening ${typeof a?.url === "string" ? hostLabel(a.url) : "website"} in hosted browser`,
      outboundDisclosure: (args, ctx) => {
        const checked = validateBrowserOpenUrl(args.url, ctx);
        if (!checked.ok) return;
        const url = checked.url;
        const browserSite = browserLinkSite(url, ctx);
        const t = translator(user(ctx.userId).settings.locale);
        return {
          destination: url.origin,
          outgoing: { url: url.href },
          card: {
            kind: "send",
            app: "browser",
            ...(browserSite ? { browserSite } : { noAlways: true, oneTimeReason: "browser-origin-navigation" }),
            browserSession: sessionOffer(ctx, url.origin, browserBridge.getSnapshotForChat(ctx.chatId), true),
            title: t("plugin.browser.open", { host: url.hostname }),
            fields: [{ label: "URL", value: showInvisible(url.href), source: "server" }],
            details: url.href,
          },
        };
      },
      review: (args, ctx) => reviewBrowserOpen(args, ctx, browserBridge.getSnapshotForChat(ctx.chatId)),
      run: async (args, ctx, signal) => {
        const checked = validateBrowserOpenUrl(args.url, ctx);
        if (!checked.ok) throw new Error(checked.reason);
        const url = checked.url;
        const current = browserBridge.getSnapshotForChat(ctx.chatId);
        const revision = permissionRevision(user(ctx.userId).settings);
        const snap = await getBrokerClient().call<BrowserSessionSnapshot>(
          "browser.begin",
          { chatId: ctx.chatId, initialOrigin: url.origin, savedOrigins: savedBrowserOrigins(ctx.userId),
            savedResources: savedBrowserOrigins(ctx.userId, "resources"), grant: ctx.browserGrant,
            expectedScope: current?.scopeId ?? null, expectedRevision: current?.permissionRevision },
          { signal },
        );
        browserBridge.updateSnapshot(snap);
        browserBridge.clearRefs(snap.scopeId);
        // Starting the VM can take time. The full address has not left the
        // controller yet, so a site revocation during startup can still stop it.
        if (revision !== permissionRevision(user(ctx.userId).settings)) throw new Error("Browser permissions changed. Review the link again.");
        if (ctx.browserGrant?.rememberResources && ctx.browserGrant.choice.resources &&
            ctx.browserGrant.origin === url.origin && snap.resourceOrigins?.includes(url.origin)) {
          await changeBrowserSite(ctx.userId, { origin: url.origin, permission: "resources" }, true);
        }
        const nav = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action: { op: "open", url: url.href },
            ...(snap.sessionActions ? { sessionRevision: snap.permissionRevision } : {}) },
          { signal },
        );
        const refreshed = await getBrokerClient().call<{ active: BrowserSessionSnapshot | null }>("browser.status", {}, { signal });
        if (refreshed.active) browserBridge.updateSnapshot(refreshed.active);
        const finalUrl = String(nav.url ?? url.href);
        const title = String(nav.title ?? "");
        const permissions = permissionNote(snap, refreshed.active, nav);
        return navigationFailure(nav.status, finalUrl, permissions) ?? {
          ...(!current && refreshed.active?.scopeId === snap.scopeId ? {
            newBrowserSessionActive: async () => {
              const { active } = await getBrokerClient().call<{ active: BrowserSessionSnapshot | null }>("browser.status", {}, { signal });
              return active?.chatId === ctx.chatId && active.scopeId === snap.scopeId;
            },
          } : {}),
          text: wrapUntrusted("web-page", `Opened ${modelSafeUrl(finalUrl)}${title ? `\nTitle: ${title}` : ""}${permissions}\nCall browser_snapshot to inspect controls.`),
          summary: `Opened ${hostLabel(finalUrl)}`,
        };
      },
    },
    {
      name: "browser_snapshot",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Inspect hosted browser page",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      description: "Inspect dialogs, text and up to 120 controls. Search labels with query or continue at nextOffset. Pass includeLayout: true (with includeScreenshot: true) to get pixel bounds for labels and custom drag/grid widgets. Each call replaces prior @eN refs.",
      parameters: snapshotParameters,
      running: () => "Inspecting hosted browser page",
      review: (args) => snapshotOptions(args) ? { outcome: "allow" } : { outcome: "refuse", reason: invalidSnapshot },
      run: async (args, ctx, signal) => {
        const options = snapshotOptions(args);
        if (!options) throw new Error(invalidSnapshot);
        const snap = activeScopeOrThrow(ctx);
        browserBridge.clearRefs(snap.scopeId);
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          {
            scopeId: snap.scopeId,
            action: { op: "snapshot", ...options },
          },
          { signal },
        );
        const elements = Array.isArray(result.elements) ? (result.elements as BrowserElementRef[]) : [];
        const refreshed = await getBrokerClient().call<{ active: BrowserSessionSnapshot | null }>("browser.status", {}, { signal }).catch(() => ({ active: null }));
        if (refreshed.active) browserBridge.updateSnapshot(refreshed.active);
        const expectedModeEpoch = typeof result.modeEpoch === "number" ? result.modeEpoch : snap.modeEpoch;
        if (refreshed.active?.scopeId === snap.scopeId && refreshed.active.modeEpoch === expectedModeEpoch &&
            refreshed.active.docEpoch === result.docEpoch) browserBridge.cacheRefs(snap.scopeId, elements);
        const permissions = permissionNote(snap, refreshed.active, result);
        const images =
          typeof result.screenshotBase64 === "string" && result.screenshotBase64.length
            ? [{ data: result.screenshotBase64, mimeType: "image/jpeg" as const }]
            : undefined;
        return {
          text: formatSnapshotForModel(result, permissions, options.includeLayout === true, Boolean(options.query)),
          summary: `Inspected ${hostLabel(String(result.url ?? snap.currentUrl))}`,
          ...(images ? { images } : {}),
        };
      },
    },
    {
      name: "browser_click",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Click in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      recheckBeforeRun: true,
      dispatchPolicyKey: permissionKey,
      targetIdentity: pageTarget,
      description: "Click a visible @eN element reference from the latest browser_snapshot. Raw coordinates are not allowed for agent clicks.",
      parameters: obj({
        ref: str({ description: "Exact @eN reference returned by browser_snapshot." }),
      }),
      running: (a) => `Clicking ${typeof a?.ref === "string" ? a.ref : "element"} in hosted browser`,
      review: (args, ctx) => {
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        return reviewBrowserClick(args, ctx, browserBridge.getCachedRef(ctx.chatId, ref), snap?.currentUrl ?? "", snap);
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const ref = String(args.ref ?? "").trim();
        const clickedMeta = browserBridge.getCachedRef(ctx.chatId, ref);
        const result = await pageAction(ctx, snap, { op: "click", ref }, signal);
        const selectNote = clickedMeta?.tag === "select"
          ? " Native <select> popups are not exposed in snapshots; use browser_select(ref, values) to pick an option directly."
          : "";
        return {
          text: wrapUntrusted("web-page", `Clicked ${ref}.${selectNote}${navigationNotice(snap, result)}`),
          summary: `Clicked ${ref}`,
        };
      },
    },
    {
      name: "browser_pointer",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Click or drag custom widget in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      recheckBeforeRun: true,
      dispatchPolicyKey: permissionKey,
      targetIdentity: pageTarget,
      description:
        "Click or drag custom non-ARIA widgets (such as drag-to-paint availability grids, custom sliders, or canvas controls) using exact viewport pixel coordinates from browser_snapshot(includeScreenshot: true, includeLayout: true), or drag between two @eN refs (fromRef -> toRef). Always prefer browser_click(@eN) for standard buttons and links; sensitive, submit, cross-origin, password, file, download, and CAPTCHA targets are refused here.",
      parameters: obj({
        action: oneOf(["click", "drag"], {
          description: "'click' a custom widget at (x, y), or 'drag' across a grid/slider from (x, y) to (toX, toY) or fromRef to toRef.",
        }),
        fromRef: opt(str({ description: "Starting @eN reference for ref-based drag." })),
        toRef: opt(str({ description: "Ending @eN reference for ref-based drag." })),
        x: opt(int({ minimum: 0, maximum: 4096, description: "Starting viewport X pixel coordinate." })),
        y: opt(int({ minimum: 0, maximum: 4096, description: "Starting viewport Y pixel coordinate." })),
        toX: opt(int({ minimum: 0, maximum: 4096, description: "Ending viewport X pixel coordinate for action='drag'." })),
        toY: opt(int({ minimum: 0, maximum: 4096, description: "Ending viewport Y pixel coordinate for action='drag'." })),
        steps: opt(int({ minimum: 1, maximum: 60, description: "Optional intermediate mousemove steps during drag (defaults to smooth stepping across cells)." })),
      }),
      running: (a) => (a?.action === "drag" ? "Dragging in hosted browser" : "Clicking custom widget in hosted browser"),
      review: (args, ctx) => {
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        return reviewBrowserPointer(args, ctx, snap?.currentUrl ?? "", snap, (ref) => browserBridge.getCachedRef(ctx.chatId, ref));
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const action = args.action === "drag" ? "drag" : "click";
        const payload: Record<string, unknown> = { op: "pointer", action };
        if (action === "drag" && typeof args.fromRef === "string" && typeof args.toRef === "string") {
          payload.fromRef = args.fromRef.trim();
          payload.toRef = args.toRef.trim();
        } else {
          payload.x = args.x;
          payload.y = args.y;
          if (action === "drag") {
            payload.toX = args.toX;
            payload.toY = args.toY;
          }
        }
        if (args.steps !== undefined) payload.steps = args.steps;
        const result = await pageAction(ctx, snap, payload, signal);
        const desc = action === "drag"
          ? typeof payload.fromRef === "string"
            ? `Dragged ${payload.fromRef} to ${payload.toRef}`
            : `Dragged (${String(payload.x)}, ${String(payload.y)}) to (${String(payload.toX)}, ${String(payload.toY)})`
          : `Clicked (${String(payload.x)}, ${String(payload.y)})`;
        return {
          text: wrapUntrusted(
            "web-page",
            `${desc}.${navigationNotice(snap, result)}\nCall browser_snapshot(includeScreenshot: true) to verify the updated widget state.`,
          ),
          summary: desc,
        };
      },
    },
    {
      name: "browser_type",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Type in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      recheckBeforeRun: true,
      dispatchPolicyKey: ctx => JSON.stringify([permissionKey(ctx), browserChatTyping(ctx.userId, ctx.chatId)]),
      targetIdentity: pageTarget,
      description: "Type text into a non-password @eN input field from browser_snapshot. Password fields are refused.",
      parameters: obj({
        ref: str({ description: "Exact @eN input reference from browser_snapshot." }),
        text: str({ description: "Text to enter into the field." }),
        clear: opt(bool({ description: "Clear existing field value first (default false)." })),
        pressEnter: opt(bool({ description: "Press Enter after typing (follows session approval settings)." })),
      }),
      running: () => "Typing in hosted browser",
      outboundDisclosure: (args, ctx) => {
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        const currentUrl = snap?.currentUrl || "https://hosted-browser.invalid";
        let origin = "hosted-browser";
        try { origin = new URL(currentUrl).origin; } catch { /* Blank page. */ }
        const text = typeof args.text === "string" ? args.text : "";
        const field = browserBridge.getCachedRef(ctx.chatId, String(args.ref ?? "").trim());
        const { offer } = browserTypingOptions(args, field, origin, ctx, snap);
        const t = translator(user(ctx.userId).settings.locale);
        return {
          destination: origin,
          // The page is already open. Including its sign-in token here can
          // misclassify every keystroke as sending a credential to a new site.
          // The full URL remains bound to the reviewed field by targetIdentity.
          outgoing: { text },
          card: {
            kind: "send",
            app: "browser",
            ...offer,
            title: t("plugin.browser.typeOn", { host: hostLabel(currentUrl) }),
            fields: [{ label: t("plugin.browser.page"), value: currentUrl, source: "server" }],
            body: showInvisible(text),
          },
        };
      },
      review: (args, ctx) => {
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        return reviewBrowserType(args, ctx, browserBridge.getCachedRef(ctx.chatId, ref), snap?.currentUrl ?? "", snap);
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const ref = String(args.ref ?? "").trim();
        const result = await pageAction(ctx, snap, {
          op: "type", ref,
          text: String(args.text ?? ""), clear: args.clear === true, pressEnter: args.pressEnter === true,
        }, signal);
        return {
          text: wrapUntrusted("web-page", `Typed into ${ref}.${navigationNotice(snap, result)}`),
          summary: `Typed into ${ref}`,
        };
      },
    },
    {
      name: "browser_select",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Select option in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      description: "Choose option(s) on a native <select> @eN ref (accepts value, label, or 12h/24h time text). For custom dropdowns, use browser_click + browser_snapshot.",
      parameters: obj({
        ref: str({ description: "Exact @eN <select> reference from browser_snapshot." }),
        values: arr(str(), { description: "Option value(s) or label(s) to select." }),
      }),
      running: () => "Selecting option in hosted browser",
      review: (args, ctx) => {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        const meta = browserBridge.getCachedRef(ctx.chatId, ref);
        if (!meta) return { outcome: "refuse", reason: "Element reference is missing or invalidated. Call browser_snapshot first." };
        if (meta.disabled || meta.readonly) return { outcome: "refuse", reason: "Target select control is disabled." };
        if (meta.tag && meta.tag !== "select") {
          return {
            outcome: "refuse",
            reason: "Target is not a native <select>. Click it with browser_click, inspect options with browser_snapshot, and use browser_scroll(dy, ref) if the menu scrolls.",
          };
        }
        return { outcome: "allow" };
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const ref = String(args.ref ?? "").trim();
        const values = Array.isArray(args.values) ? args.values.map(String) : [];
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action: { op: "select", ref, values } },
          { signal },
        );
        if (snap.mode !== "agent" || result.docEpoch !== snap.docEpoch || result.url !== snap.currentUrl) {
          await syncSnapshot(ctx, snap.scopeId, signal);
        }
        const labels = Array.isArray(result.selectedLabels) && result.selectedLabels.length
          ? result.selectedLabels.map(String).join(", ")
          : Array.isArray(result.selected) && result.selected.length
            ? result.selected.map(String).join(", ")
            : "";
        return {
          text: wrapUntrusted("web-page", `Selected ${labels ? `"${labels}"` : "option(s)"} on ${ref}.${navigationNotice(snap, result)}`),
          summary: `Selected on ${ref}`,
        };
      },
    },
    {
      name: "browser_press",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Press key in hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      recheckBeforeRun: true,
      dispatchPolicyKey: permissionKey,
      targetIdentity: pageTarget,
      description: "Press a keyboard key in the hosted browser (navigation keys run immediately; Enter/shortcuts follow the session approval setting).",
      parameters: obj({
        key: str({ description: "Key name such as Tab, ArrowDown, PageDown, Escape, or Enter." }),
      }),
      running: () => "Pressing key in hosted browser",
      review: (args, ctx) => {
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        return reviewBrowserPress(args, ctx, snap?.currentUrl ?? "", snap);
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const result = await pageAction(ctx, snap, { op: "press", key: String(args.key ?? "") }, signal);
        return {
          text: wrapUntrusted("web-page", `Pressed key.${navigationNotice(snap, result)}`),
          summary: "Pressed key",
        };
      },
    },
    {
      name: "browser_scroll",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Scroll hosted browser page",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      description: "Scroll the viewport, or a scrollable dropdown/panel by passing ref (@eN inside it) or (x, y).",
      parameters: obj({
        dx: opt(int({ minimum: -2000, maximum: 2000, description: "Horizontal scroll delta in pixels (default 0)." })),
        dy: int({ minimum: -2000, maximum: 2000, description: "Vertical scroll delta in pixels (positive scrolls down)." }),
        ref: opt(str({ description: "Optional @eN ref inside a scrollable dropdown or panel." })),
        x: opt(int({ minimum: 0, maximum: 4096, description: "Optional viewport X inside a scrollable container." })),
        y: opt(int({ minimum: 0, maximum: 4096, description: "Optional viewport Y inside a scrollable container." })),
      }),
      running: () => "Scrolling hosted browser page",
      review: (args, ctx) => {
        const dx = args.dx === undefined ? 0 : args.dx;
        const dy = args.dy;
        const err = (() => {
          if (!Number.isInteger(dx) || Number(dx) < -2000 || Number(dx) > 2000 || !Number.isInteger(dy) || Number(dy) < -2000 || Number(dy) > 2000) {
            return "Scroll deltas dx and dy must be integers between -2000 and 2000.";
          }
          const hasRef = args.ref !== undefined;
          const hasCoord = args.x !== undefined || args.y !== undefined;
          if (hasRef && hasCoord) return "Provide either ref or (x, y) coordinates when scrolling, not both.";
          if (hasRef) {
            const ref = typeof args.ref === "string" ? args.ref.trim() : "";
            if (!/^@e[1-9]\d{0,8}$/.test(ref)) return "Provide an exact @eN element reference from browser_snapshot.";
            if (!browserBridge.getCachedRef(ctx.chatId, ref)) return "Element reference is missing or invalidated. Call browser_snapshot first.";
          } else if (hasCoord) {
            const snap = browserBridge.getSnapshotForChat(ctx.chatId);
            if (!snap) return "No active hosted browser session in this chat. Call browser_open first.";
            if (!Number.isInteger(args.x) || !Number.isInteger(args.y) ||
                Number(args.x) < 0 || Number(args.y) < 0 ||
                Number(args.x) >= snap.viewport.width || Number(args.y) >= snap.viewport.height) {
              return `Provide integer viewport coordinates inside ${snap.viewport.width}x${snap.viewport.height}.`;
            }
          }
          return "";
        })();
        return err ? { outcome: "refuse", reason: err } : { outcome: "allow" };
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const ref = typeof args.ref === "string" ? args.ref.trim() : undefined;
        const hasCoord = args.x !== undefined || args.y !== undefined;
        const targeted = Boolean(ref || hasCoord);
        const action: Record<string, unknown> = {
          op: "scroll",
          dx: Number(args.dx) || 0,
          dy: Number(args.dy) || 0,
          ...(ref ? { ref } : hasCoord ? { x: args.x, y: args.y } : {}),
          ...(targeted ? { origin: new URL(snap.currentUrl).origin, docEpoch: snap.docEpoch } : {}),
        };
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action },
          { signal },
        );
        if (snap.mode !== "agent") await syncSnapshot(ctx, snap.scopeId, signal);
        if (targeted) {
          const edge = result.atTop === true && result.atBottom === true ? " (cannot scroll further)"
            : result.atTop === true ? " (reached top)"
            : result.atBottom === true ? " (reached bottom)" : "";
          const label = ref ? `Scrolled container at ${ref}` : `Scrolled container at (${String(args.x)}, ${String(args.y)})`;
          return {
            text: `${result.scrolled === false ? `${label} (no movement)` : label}${edge}. Call browser_snapshot to inspect visible options.`,
            summary: "Scrolled container",
          };
        }
        return { text: "Scrolled viewport. Call browser_snapshot if new elements entered view.", summary: "Scrolled page" };
      },
    },
    {
      name: "browser_navigate",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Navigate hosted browser history",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      description: "Go back, forward, or reload the current address with GET. Do not automatically retry a one-time link or form submission.",
      parameters: obj({
        direction: oneOf(["back", "forward", "reload"]),
      }),
      running: (a) => `Navigating ${String(a?.direction ?? "")} in hosted browser`,
      review: () => ({ outcome: "allow" }),
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const direction = args.direction;
        if (direction !== "back" && direction !== "forward" && direction !== "reload") throw new Error("Invalid browser navigation.");
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action: { op: "navigate", direction } },
          { signal },
        );
        browserBridge.clearRefs(snap.scopeId);
        const refreshed = await syncSnapshot(ctx, snap.scopeId, signal);
        const finalUrl = String(result.url ?? snap.currentUrl);
        const permissions = permissionNote(snap, refreshed, result);
        return navigationFailure(result.status, finalUrl, permissions) ?? {
          text: wrapUntrusted("web-page", `Navigated ${direction}. Current URL: ${modelSafeUrl(finalUrl)}${permissions}`),
          summary: `Navigated ${direction}`,
        };
      },
    },
    {
      name: "browser_request_takeover",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Hand browser control to user",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: true,
      description:
        "Pause the assistant and ask the user to take direct control of the live browser viewport (for CAPTCHAs, bot checks, or manual steps). Waits until the user hands control back.",
      parameters: obj({
        reason: str({ description: "Short plain-language reason why user control is needed." }),
      }),
      dispatchPolicyKey: permissionKey,
      running: () => "Waiting for user control in hosted browser",
      review: (args, ctx) => {
        const t = translator(user(ctx.userId).settings.locale);
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        if (snap && allowedForSession(ctx, snap, httpTarget(snap.currentUrl)?.origin ?? "")) return { outcome: "allow" };
        const reason = trimTakeoverReason(args.reason);
        return {
          outcome: "ask",
          request: {
            kind: "send",
            app: "browser",
            noAlways: true,
            oneTimeReason: "browser-takeover",
            title: t("plugin.browser.takeOver"),
            fields: [
              ...(reason ? [{ label: t("plugin.browser.reason"), value: showInvisible(reason), source: "server" as const }] : []),
              {
                label: t("plugin.browser.privacyNote"),
                value: t("plugin.browser.privacyDetails"),
                source: "server",
              },
            ],
          },
        };
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const reason = trimTakeoverReason(args.reason, "Manual step requested");
        const outcome = await browserBridge.waitForTakeoverReturn(snap.scopeId, ctx.chatId, reason, signal);
        browserBridge.clearRefs(snap.scopeId);
        if (outcome.cancelled) {
          return { text: "The user ended or cancelled browser takeover.", summary: "Takeover cancelled" };
        }
        return {
          text: wrapUntrusted("web-page", `User handed browser control back. Current URL: ${modelSafeUrl(outcome.url || snap.currentUrl)}. Call browser_snapshot before acting.`),
          summary: "Control returned",
        };
      },
    },
    {
      name: "browser_close",
      pluginId: "browser",
      scheduledConnector: "browser",
      app: "browser",
      label: "Close hosted browser",
      live: true,
      readsPrivateData: false,
      readsUntrustedExternal: false,
      description: "Immediately stop and destroy the disposable hosted browser VM for this chat.",
      parameters: obj({}),
      running: () => "Closing hosted browser VM",
      review: () => ({ outcome: "allow" }),
      run: async (_args, ctx) => {
        await browserBridge.stopForChat(ctx.chatId);
        return { text: "Hosted browser VM stopped and discarded.", summary: "Closed browser" };
      },
    },
  ] satisfies ToolSpec[]).map(forgetsCrashedSession);
}
