// Structured Playwright tools for Gate 1 Hosted Browser.
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { httpTarget } from "../../shared/http-target.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { showInvisible } from "../../server/connectors/review-card.ts";
import type { ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { user } from "../../server/store/db.ts";
import {
  allowedForSession,
  reviewBrowserClick,
  reviewBrowserOpen,
  reviewBrowserPress,
  reviewBrowserType,
  sessionOffer,
  validateBrowserOpenUrl,
} from "./review.ts";
import { savedBrowserOrigins } from "../../server/store/browser-sites.ts";
import { browserUpload } from "./upload.ts";
import { browserBridge } from "./session-bridge.ts";

function hostLabel(rawUrl: string): string {
  try { return new URL(rawUrl).hostname.replace(/^www\./, ""); } catch { return "web page"; }
}

function activeScopeOrThrow(ctx: ToolContext): BrowserSessionSnapshot {
  const snap = browserBridge.getSnapshotForChat(ctx.chatId);
  if (!snap) throw new Error("No active hosted browser session in this chat. Call browser_open first.");
  return snap;
}

function permissionKey(ctx: ToolContext) {
  const snap = browserBridge.getSnapshotForChat(ctx.chatId);
  return JSON.stringify([snap?.scopeId, snap?.permissionRevision]);
}

async function pageAction(ctx: ToolContext, snap: BrowserSessionSnapshot, action: Record<string, unknown>, signal?: AbortSignal) {
  const result = await getBrokerClient().call<Record<string, unknown>>("browser.action", {
    scopeId: snap.scopeId, grant: ctx.browserGrant,
    action: { ...action, origin: new URL(snap.currentUrl).origin, docEpoch: snap.docEpoch },
    ...(snap.sessionActions ? { sessionRevision: snap.permissionRevision } : {}),
  }, { signal });
  if (ctx.browserGrant) {
    const current = await getBrokerClient().call<BrowserSessionSnapshot | null>("browser.current", { chatId: ctx.chatId }, { signal });
    if (current?.scopeId === snap.scopeId) browserBridge.updateSnapshot(current);
  }
  return result;
}

function formatSnapshotForModel(result: Record<string, unknown>): string {
  const url = String(result.url ?? "");
  const title = String(result.title ?? "");
  const elements = Array.isArray(result.elements) ? (result.elements as BrowserElementRef[]) : [];
  const lines = [
    `URL: ${url}`,
    ...(title ? [`Title: ${title}`] : []),
    ...(result.hasCaptchaSignal ? ["Notice: Possible CAPTCHA or anti-bot challenge detected. Call browser_request_takeover instead of attempting to bypass it."] : []),
    ...(result.hasPasswordField ? ["Notice: Password field present on page (agent typing is disabled; call browser_request_takeover if user action is needed)."] : []),
    "",
    ...(result.filePicker ? ["File picker open. Call browser_upload with file_ids and omit ref."] : []),
    "Interactive elements:",
    ...(elements.length
      ? elements.filter((el, index) => index < 120 || el.isFileInput).map((e) => {
          const flags = [
            e.isPassword ? "password" : "",
            e.isSubmit ? "submit" : "",
            e.isFileInput ? "file upload" : "",
            e.isDownloadLink ? "download-disabled" : "",
            e.disabled ? "disabled" : "",
            e.readonly ? "readonly" : "",
          ].filter(Boolean);
          return `${e.ref} [${e.role || e.tag}] ${e.name || "(unlabeled)"}${flags.length ? ` (${flags.join(", ")})` : ""}`;
        })
      : ["(No visible interactive elements)"]),
    "",
    "Visible page text:",
    String(result.text ?? "(No readable text)"),
  ];
  return wrapUntrusted("web-page", lines.join("\n"));
}

export function browserTools(): ToolSpec[] {
  return [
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
        url: str({ description: "Full external https:// or http:// website URL to open." }),
      }),
      running: (a) => `Opening ${typeof a?.url === "string" ? hostLabel(a.url) : "website"} in hosted browser`,
      outboundDisclosure: (args, ctx) => {
        const checked = validateBrowserOpenUrl(args.url);
        const url = checked.ok ? checked.url : new URL("https://invalid.example");
        const pt = user(ctx.userId).settings.locale === "pt-BR";
        return {
          destination: url.origin,
          outgoing: { url: url.href },
          card: {
            kind: "send",
            app: "browser",
            noAlways: true,
            oneTimeReason: "browser-origin-navigation",
            browserSession: checked.ok ? sessionOffer(ctx, url.origin, browserBridge.getSnapshotForChat(ctx.chatId), true) : undefined,
            title: pt ? `Abrir ${url.hostname} no navegador isolado` : `Open ${url.hostname} in Hosted Browser`,
            fields: [{ label: "URL", value: showInvisible(url.href), source: "server" }],
            details: url.href,
          },
        };
      },
      review: (args, ctx) => reviewBrowserOpen(args, ctx, browserBridge.getSnapshotForChat(ctx.chatId)),
      run: async (args, ctx, signal) => {
        const checked = validateBrowserOpenUrl(args.url);
        if (!checked.ok) throw new Error(checked.reason);
        const url = checked.url;
        const current = browserBridge.getSnapshotForChat(ctx.chatId);
        const snap = await getBrokerClient().call<BrowserSessionSnapshot>(
          "browser.begin",
          { chatId: ctx.chatId, initialOrigin: url.origin, savedOrigins: savedBrowserOrigins(ctx.userId),
            savedResources: savedBrowserOrigins(ctx.userId, "resources"), grant: ctx.browserGrant,
            expectedScope: current?.scopeId ?? null, expectedRevision: current?.permissionRevision },
          { signal },
        );
        browserBridge.updateSnapshot(snap);
        browserBridge.clearRefs(snap.scopeId);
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
        const status = typeof nav.status === "number" ? nav.status : null;
        const statusNote = status !== null && status >= 400 ? `\nHTTP status: ${status}` : "";
        const blocked = refreshed.active?.blockedOrigins ?? [];
        const blockedNote = blocked.length
          ? `\nBlocked unapproved origins (${blocked.length}): ${blocked.slice(0, 6).map((b) => `${b.origin}${b.hardDenied ? " [denied]" : ""}`).join(", ")}`
          : "";
        return {
          text: wrapUntrusted("web-page", `Opened ${finalUrl}${title ? `\nTitle: ${title}` : ""}${statusNote}${blockedNote}\nCall browser_snapshot to inspect controls.`),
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
      description:
        "Inspect the current page in the hosted browser: returns visible text, interactive @eN element refs, and an optional viewport screenshot.",
      parameters: obj({
        includeScreenshot: opt(bool({ description: "Include a bounded JPEG screenshot for visual layout inspection." })),
      }),
      running: () => "Inspecting hosted browser page",
      review: () => ({ outcome: "allow" }),
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          {
            scopeId: snap.scopeId,
            action: { op: "snapshot", includeScreenshot: args.includeScreenshot === true },
          },
          { signal },
        );
        const elements = Array.isArray(result.elements) ? (result.elements as BrowserElementRef[]) : [];
        const refreshed = await getBrokerClient().call<{ active: BrowserSessionSnapshot | null }>("browser.status", {}, { signal }).catch(() => ({ active: null }));
        if (refreshed.active) browserBridge.updateSnapshot(refreshed.active);
        if (refreshed.active?.scopeId === snap.scopeId && refreshed.active.modeEpoch === snap.modeEpoch &&
            refreshed.active.docEpoch === result.docEpoch) browserBridge.cacheRefs(snap.scopeId, elements);
        const blocked = refreshed.active?.blockedOrigins ?? snap.blockedOrigins ?? [];
        const blockedNote = blocked.length
          ? `\n\nBlocked unapproved origins (${blocked.length}): ${blocked.slice(0, 6).map((b) => `${b.origin}${b.hardDenied ? " [denied]" : ""}`).join(", ")}`
          : "";
        const images =
          typeof result.screenshotBase64 === "string" && result.screenshotBase64.length
            ? [{ data: result.screenshotBase64, mimeType: "image/jpeg" as const }]
            : undefined;
        return {
          text: formatSnapshotForModel(result) + (blockedNote ? `\n${wrapUntrusted("web-page", blockedNote.trim())}` : ""),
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
        const result = await pageAction(ctx, snap, { op: "click", ref }, signal);
        return {
          text: wrapUntrusted("web-page", `Clicked ${ref}. Current URL: ${String(result.url ?? snap.currentUrl)}`),
          summary: `Clicked ${ref}`,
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
      dispatchPolicyKey: permissionKey,
      targetIdentity: (args, ctx) => {
        const snap = activeScopeOrThrow(ctx);
        return JSON.stringify([snap.scopeId, snap.modeEpoch, snap.docEpoch, snap.currentUrl,
          browserBridge.getCachedRef(ctx.chatId, String(args.ref ?? "").trim())]);
      },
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
        const pt = user(ctx.userId).settings.locale === "pt-BR";
        return {
          destination: origin,
          outgoing: { url: currentUrl, text },
          card: {
            kind: "send",
            app: "browser",
            noAlways: true,
            oneTimeReason: "browser-committing-action",
            browserSession: sessionOffer(ctx, origin, snap),
            title: pt ? `Digitar texto em ${hostLabel(currentUrl)}` : `Type text on ${hostLabel(currentUrl)}`,
            fields: [{ label: pt ? "Página" : "Page", value: currentUrl, source: "server" }],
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
          text: wrapUntrusted("web-page", `Typed into ${ref}. Current URL: ${String(result.url ?? snap.currentUrl)}`),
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
      description: "Choose one or more option values on a <select> @eN element reference.",
      parameters: obj({
        ref: str({ description: "Exact @eN select reference from browser_snapshot." }),
        values: arr(str(), { description: "Option value(s) or label(s) to select." }),
      }),
      running: () => "Selecting option in hosted browser",
      review: (args, ctx) => {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        const meta = browserBridge.getCachedRef(ctx.chatId, ref);
        if (!meta) return { outcome: "refuse", reason: "Element reference is missing or invalidated. Call browser_snapshot first." };
        if (meta.disabled || meta.readonly) return { outcome: "refuse", reason: "Target select control is disabled." };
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
        return {
          text: wrapUntrusted("web-page", `Selected option(s) on ${ref}. Current URL: ${String(result.url ?? snap.currentUrl)}`),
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
          text: wrapUntrusted("web-page", `Pressed key. Current URL: ${String(result.url ?? snap.currentUrl)}`),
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
      description: "Scroll the hosted browser viewport horizontally or vertically.",
      parameters: obj({
        dx: opt(int({ minimum: -2000, maximum: 2000, description: "Horizontal scroll delta in pixels (default 0)." })),
        dy: int({ minimum: -2000, maximum: 2000, description: "Vertical scroll delta in pixels (positive scrolls down)." }),
      }),
      running: () => "Scrolling hosted browser page",
      review: () => ({ outcome: "allow" }),
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action: { op: "scroll", dx: Number(args.dx) || 0, dy: Number(args.dy) || 0 } },
          { signal },
        );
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
      description: "Go back, forward, or reload the current page in the hosted browser.",
      parameters: obj({
        direction: oneOf(["back", "forward", "reload"]),
      }),
      running: (a) => `Navigating ${String(a?.direction ?? "")} in hosted browser`,
      review: () => ({ outcome: "allow" }),
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const direction = String(args.direction ?? "reload") as "back" | "forward" | "reload";
        const result = await getBrokerClient().call<Record<string, unknown>>(
          "browser.action",
          { scopeId: snap.scopeId, action: { op: "navigate", direction } },
          { signal },
        );
        browserBridge.clearRefs(snap.scopeId);
        return {
          text: wrapUntrusted("web-page", `Navigated ${direction}. Current URL: ${String(result.url ?? snap.currentUrl)}`),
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
        const pt = user(ctx.userId).settings.locale === "pt-BR";
        const snap = browserBridge.getSnapshotForChat(ctx.chatId);
        if (snap && allowedForSession(ctx, snap, httpTarget(snap.currentUrl)?.origin ?? "")) return { outcome: "allow" };
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 200) : "";
        return {
          outcome: "ask",
          request: {
            kind: "send",
            app: "browser",
            noAlways: true,
            oneTimeReason: "browser-takeover",
            title: pt ? "Assumir controle do navegador isolado" : "Take control of Hosted Browser",
            fields: [
              ...(reason ? [{ label: pt ? "Motivo" : "Reason", value: showInvisible(reason), source: "server" as const }] : []),
              {
                label: pt ? "Privacidade" : "Privacy note",
                value: pt
                  ? "O assistente pausa enquanto você controla a página. Seus dados manuais vão para a VM descartável."
                  : "The assistant pauses while you control the page. Manual input goes to the disposable VM.",
                source: "server",
              },
            ],
          },
        };
      },
      run: async (args, ctx, signal) => {
        const snap = activeScopeOrThrow(ctx);
        const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 200) : "Manual step requested";
        const outcome = await browserBridge.waitForTakeoverReturn(snap.scopeId, ctx.chatId, reason, signal);
        browserBridge.clearRefs(snap.scopeId);
        if (outcome.cancelled) {
          return { text: "The user ended or cancelled browser takeover.", summary: "Takeover cancelled" };
        }
        return {
          text: wrapUntrusted("web-page", `User handed browser control back. Current URL: ${outcome.url || snap.currentUrl}. Call browser_snapshot before acting.`),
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
  ];
}
