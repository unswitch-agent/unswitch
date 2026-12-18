// Pure action policy and supervised approval card builders for Gate 1 Hosted Browser.
// Reuses Unswitch's canonical Web Policy (`evaluateWebRules`) and desktop guardrails (`guardrails.ts`).
import { translator } from "../../shared/messages.ts";
import { browserAddress } from "../../shared/browser-navigation.ts";
import { httpTarget } from "../../shared/http-target.ts";
import { installedWebTargets } from "../../shared/web-policy.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { showInvisible } from "../../server/connectors/review-card.ts";
import { resolveMailLink } from "../../server/connectors/mail-links.ts";
import type { ApprovalRequest, Review, ToolContext } from "../../server/core/tools.ts";
import { canRememberBrowserLink } from "../../server/disclosure/precheck.ts";
import {
  matchConsentPhrase,
  matchDestructivePhrase,
  matchRiskyTypedText,
  parseKeyCombo,
} from "../../server/desktop/guardrails.ts";
import { assertPublicHostLiteral } from "../../server/security/ssrf.ts";
import { evaluateWebRules } from "../../server/security/web-policy-eval.ts";
import { browserChatTyping, browserSiteGranted } from "../../server/store/browser-sites.ts";
import { user } from "../../server/store/db.ts";

const REF_RE = /^@e[1-9]\d{0,8}$/;

export function validateBrowserOpenUrl(rawUrl: unknown, ctx?: ToolContext): { ok: true; url: URL } | { ok: false; reason: string } {
  if (ctx && typeof rawUrl === "string" && rawUrl.startsWith("@")) {
    const prompt = /^@prompt:([1-9]\d{0,3})$/.exec(rawUrl);
    rawUrl = prompt ? ctx.userPromptUrls?.[Number(prompt[1]) - 1] : resolveMailLink(ctx, rawUrl);
    if (!rawUrl) return { ok: false, reason: "Link unavailable in this turn. Check the user's message or read the original email again." };
  }
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 8192) {
    return { ok: false, reason: "Provide a valid public HTTP or HTTPS address." };
  }
  // An emailed link can route to a specific form via its fragment. Review
  // the full address Chromium will receive, including that client-side route.
  const parsed = /^https?:\/\//i.test(rawUrl.trim()) && browserAddress(rawUrl);
  if (!parsed) {
    return { ok: false, reason: "Provide a public HTTP or HTTPS address without embedded credentials." };
  }
  try {
    assertPublicHostLiteral(parsed);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Private or loopback addresses are blocked." };
  }
  return { ok: true, url: parsed };
}

export function sessionOffer(ctx: ToolContext, origin: string, snap?: BrowserSessionSnapshot, opening = false) {
  if (ctx.scheduled || (snap && snap.chatId !== ctx.chatId) || (!opening && !snap?.approvedOrigins.includes(origin))) return;
  const resources = opening && !(snap?.resourceOrigins?.includes(origin) || browserSiteGranted(ctx.userId, origin, "resources"));
  if (snap?.sessionActions && !resources) return;
  return { scopeId: snap?.scopeId ?? null, origin, revision: snap?.permissionRevision ?? 0,
    ...(!snap?.sessionActions ? { actions: true as const } : {}), ...(resources ? { resources: true as const } : {}) };
}

export function allowedForSession(ctx: ToolContext, snap: BrowserSessionSnapshot | undefined, origin: string) {
  return !ctx.scheduled && snap?.chatId === ctx.chatId && snap.mode === "agent" &&
    snap.sessionActions && snap.approvedOrigins.includes(origin);
}

export function browserLinkSite(url: URL, ctx: ToolContext) {
  if (ctx.scheduled || !canRememberBrowserLink(url)) return;
  return { origin: url.origin, permission: "links" } as const;
}

// Page actions share one eligibility decision for both the initial review and
// any disclosure card. A saved action grant never authorizes opening a site.
function approvedPage(ctx: ToolContext, snap: BrowserSessionSnapshot | undefined, origin: string) {
  return !ctx.scheduled && snap?.chatId === ctx.chatId && snap.mode === "agent" &&
    snap.approvedOrigins.includes(origin) && httpTarget(snap.currentUrl)?.origin === origin;
}

function actionGrant(ctx: ToolContext, snap: BrowserSessionSnapshot | undefined, origin: string) {
  if (!approvedPage(ctx, snap, origin)) return;
  if (snap?.sessionActions) return { outcome: "allow", browserSessionGranted: true } as const;
  if (browserSiteGranted(ctx.userId, origin, "actions")) {
    return { outcome: "allow", browserSiteActionsGranted: true } as const;
  }
}

function actionOffer(ctx: ToolContext, snap: BrowserSessionSnapshot | undefined, origin: string, eligible = true) {
  const browserSession = eligible && approvedPage(ctx, snap, origin) ? sessionOffer(ctx, origin, snap) : undefined;
  return browserSession
    ? { browserSession, browserSite: { origin, permission: "actions" as const } }
    : { browserSession, noAlways: true as const, oneTimeReason: "browser-committing-action" as const };
}

export function reviewBrowserOpen(
  args: Record<string, unknown>,
  ctx: ToolContext,
  activeSnapshot: BrowserSessionSnapshot | undefined,
): Review {
  const checked = validateBrowserOpenUrl(args.url, ctx);
  if (!checked.ok) return { outcome: "refuse", reason: checked.reason };
  const url = checked.url;
  const { settings, connections } = user(ctx.userId);
  const policy = evaluateWebRules(
    url.href,
    "GET",
    settings.webRules ?? [],
    installedWebTargets(connections),
    settings.removedConnectorWebRules ?? [],
  );
  if (policy.decision === "deny") {
    return { outcome: "refuse", reason: policy.reason };
  }
  if (browserSiteGranted(ctx.userId, url.origin, "links") && browserLinkSite(url, ctx)) {
    return { outcome: "allow", browserLinksGranted: url.origin };
  }
  if (allowedForSession(ctx, activeSnapshot, url.origin)) return { outcome: "allow", browserSessionGranted: true };
  if (browserSiteGranted(ctx.userId, url.origin, "access")) {
    // A bare site visit sends only the origin the user explicitly saved. Paths
    // and queries can carry private data and still need disclosure review.
    return url.href === url.origin + "/" ? { outcome: "allow", browserSiteRootGranted: true } : { outcome: "allow" };
  }
  if (activeSnapshot?.approvedOrigins.includes(url.origin)) return { outcome: "allow" };
  const t = translator(settings.locale);
  const request: ApprovalRequest = {
    kind: "send",
    app: "browser",
    browserSite: { origin: url.origin, permission: "access" },
    browserSession: sessionOffer(ctx, url.origin, activeSnapshot, true),
    title: t("plugin.browser.open", { host: url.hostname }),
    fields: [
      { label: "URL", value: showInvisible(url.href), source: "server" },
      { label: t("plugin.browser.origin"), value: url.origin, source: "server" },
      {
        label: t("plugin.browser.session"),
        value: t("plugin.browser.cookies"),
        source: "server",
      },
      ...(ctx.privateDataRead
        ? [
            {
              label: t("plugin.browser.why"),
              value: t("plugin.browser.privateChat"),
              source: "server" as const,
            },
          ]
        : []),
    ],
    details: url.href,
  };
  return { outcome: "ask", request };
}

export function reviewBrowserClick(
  args: Record<string, unknown>,
  ctx: ToolContext,
  refMeta: BrowserElementRef | undefined,
  currentUrl: string,
  snap?: BrowserSessionSnapshot,
): Review {
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (!REF_RE.test(ref)) {
    return { outcome: "refuse", reason: "Provide an exact @eN element reference from browser_snapshot. Raw coordinates are restricted to human takeover." };
  }
  if (!refMeta) {
    return { outcome: "refuse", reason: "Element reference is missing or invalidated. Call browser_snapshot first." };
  }
  if (refMeta.disabled) {
    return { outcome: "refuse", reason: "That control is disabled." };
  }
  if (refMeta.isFileInput) {
    return { outcome: "refuse", reason: "Use browser_upload with this file input and file_ids from this chat." };
  }
  if (refMeta.isDownloadLink) {
    return { outcome: "refuse", reason: "File downloads are disabled in Hosted Browser." };
  }
  if (refMeta.isPassword) {
    return { outcome: "refuse", reason: "Password fields require manual user control. Call browser_request_takeover instead." };
  }

  let currentOrigin = "";
  try { currentOrigin = new URL(currentUrl).origin; } catch { /* Blank page. */ }

  let crossOriginHref = "";
  if (refMeta.href) {
    try {
      const target = new URL(refMeta.href);
      if (currentOrigin && target.origin !== currentOrigin) crossOriginHref = target.href;
    } catch {
      // Non-URL href.
    }
  }

  const label = refMeta.name || refMeta.role || refMeta.tag;
  const destructive = matchDestructivePhrase(label);
  const consent = matchConsentPhrase(label);
  const crossOriginForm = Boolean(refMeta.formActionOrigin && currentOrigin && refMeta.formActionOrigin !== currentOrigin);
  const needsApproval = Boolean(destructive || consent || refMeta.isSubmit || crossOriginForm || crossOriginHref);
  const routineSubmit = refMeta.isSubmit && /^submit(?: form)?$/i.test(label.trim());
  const sessionEligible = (!destructive || routineSubmit) && !crossOriginForm && !crossOriginHref;
  const grant = sessionEligible && actionGrant(ctx, snap, currentOrigin);
  if (grant) return grant;

  if (!needsApproval) {
    return { outcome: "allow" };
  }

  const t = translator(user(ctx.userId).settings.locale);
  const reasonText = destructive && !routineSubmit
    ? t("plugin.browser.sensitiveControl", { phrase: destructive })
    : crossOriginHref || crossOriginForm
      ? t("plugin.browser.anotherOrigin")
      : consent && !routineSubmit
        ? t("plugin.browser.confirmControl", { phrase: consent })
        : t("plugin.browser.submitsForm");

  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      ...actionOffer(ctx, snap, currentOrigin, sessionEligible),
      title: t("plugin.browser.click", { label: showInvisible(label).slice(0, 60) }),
      fields: [
        { label: t("plugin.browser.control"), value: `${refMeta.role || refMeta.tag} · ${showInvisible(label)}`, source: "server" },
        { label: t("plugin.browser.currentPage"), value: currentUrl || "about:blank", source: "server" },
        ...(crossOriginHref ? [{ label: t("plugin.browser.targetLink"), value: showInvisible(crossOriginHref), source: "server" as const }] : []),
        ...(crossOriginForm ? [{ label: t("plugin.browser.formDestination"), value: refMeta.formActionOrigin, source: "server" as const }] : []),
        { label: t("plugin.browser.supervision"), value: reasonText, source: "server" },
      ],
    },
  };
}

// Use the same field classification when a disclosure check adds the
// approval card to an otherwise routine (e.g. short, non-private) entry.
export function browserTypingOptions(
  args: Record<string, unknown>, field: BrowserElementRef | undefined, origin: string,
  ctx: ToolContext, snap: BrowserSessionSnapshot | undefined,
) {
  const text = typeof args.text === "string" ? args.text : "";
  const pressEnter = args.pressEnter === true;
  const multiline = field?.tag === "textarea" || (field?.tag !== "input" && field?.role === "textbox");
  const risky = matchRiskyTypedText(multiline ? text.replace(/[\r\n]+/g, " ") : text);
  const sessionEligible = !!field && !field.isSubmit && !field.isPassword && !field.isFileInput && !field.readonly && !field.disabled &&
    !risky && (!field.formActionOrigin || field.formActionOrigin === origin);
  const canRemember = sessionEligible && !pressEnter;
  const offer = canRemember && !ctx.scheduled && (!snap || approvedPage(ctx, snap, origin))
    ? { browserSite: { origin, permission: "typing" as const }, browserSession: sessionOffer(ctx, origin, snap) }
    : actionOffer(ctx, snap, origin, sessionEligible);
  return { risky, sessionEligible, canRemember, offer };
}

export function reviewBrowserType(
  args: Record<string, unknown>,
  ctx: ToolContext,
  refMeta: BrowserElementRef | undefined,
  currentUrl: string,
  snap?: BrowserSessionSnapshot,
): Review {
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (!REF_RE.test(ref)) {
    return { outcome: "refuse", reason: "Provide an exact @eN element reference from browser_snapshot." };
  }
  if (!refMeta) {
    return { outcome: "refuse", reason: "Element reference is missing or invalidated. Call browser_snapshot first." };
  }
  if (refMeta.isPassword) {
    return { outcome: "refuse", reason: "Typing into password fields is disabled. Call browser_request_takeover so the user can decide." };
  }
  if (refMeta.isFileInput) return { outcome: "refuse", reason: "Use browser_upload for file inputs." };
  if (refMeta.disabled || refMeta.readonly) {
    return { outcome: "refuse", reason: "Target input field is read-only or disabled." };
  }
  const text = typeof args.text === "string" ? args.text : "";
  if (!text) return { outcome: "refuse", reason: "Provide non-empty text to type." };
  if (text.length > 4000) return { outcome: "refuse", reason: "Typed text exceeds the 4,000-character limit." };

  const pressEnter = args.pressEnter === true;
  const target = validateBrowserOpenUrl(currentUrl);
  if (!target.ok) return { outcome: "refuse", reason: target.reason };
  const origin = target.url.origin;
  const { risky, sessionEligible, canRemember, offer } = browserTypingOptions(args, refMeta, origin, ctx, snap);
  const grant = sessionEligible && actionGrant(ctx, snap, origin);
  if (grant) return grant;
  if (canRemember && !ctx.scheduled && (!snap || approvedPage(ctx, snap, origin)) &&
      (browserSiteGranted(ctx.userId, origin, "typing") ||
      (snap?.currentUrl === currentUrl && browserChatTyping(ctx.userId, ctx.chatId).allowed))) {
    return { outcome: "allow", browserTypingGranted: true };
  }
  const needsApproval = Boolean(!canRemember || ctx.privateDataRead || text.length > 200);
  if (!needsApproval) {
    return { outcome: "allow" };
  }

  const t = translator(user(ctx.userId).settings.locale);
  const label = refMeta.name || refMeta.role || refMeta.tag;
  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      ...offer,
      title: t(pressEnter ? "plugin.browser.typeSubmit" : "plugin.browser.type", { label: showInvisible(label).slice(0, 50) }),
      fields: [
        { label: t("plugin.browser.field"), value: `${refMeta.role || refMeta.tag} · ${showInvisible(label)}`, source: "server" },
        { label: t("plugin.browser.page"), value: currentUrl || "about:blank", source: "server" },
        ...(refMeta.formActionOrigin && refMeta.formActionOrigin !== origin ? [
          { label: t("plugin.browser.formDestination"), value: refMeta.formActionOrigin, source: "server" as const },
          { label: t("plugin.browser.supervision"), value: t("plugin.browser.anotherOrigin"), source: "server" as const },
        ] : []),
        ...(pressEnter ? [{ label: t("plugin.browser.submit"), value: t("plugin.browser.pressEnter"), source: "server" as const }] : []),
        ...(risky ? [{ label: t("plugin.browser.notice"), value: t(...risky), source: "server" as const }] : []),
      ],
      body: showInvisible(text),
    },
  };
}

export function reviewBrowserPress(
  args: Record<string, unknown>,
  ctx: ToolContext,
  currentUrl: string,
  snap?: BrowserSessionSnapshot,
): Review {
  const raw = typeof args.key === "string" ? args.key.trim() : "";
  if (!raw) return { outcome: "refuse", reason: "Provide a key to press." };
  let parsed: ReturnType<typeof parseKeyCombo>;
  try {
    parsed = parseKeyCombo(raw, "linux");
  } catch (err) {
    return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid key." };
  }
  const t = translator(user(ctx.userId).settings.locale);
  if (parsed.blocked) {
    return { outcome: "refuse", reason: t(parsed.reason, { key: parsed.normalized }) };
  }
  const origin = httpTarget(currentUrl)?.origin ?? "";
  if (!parsed.risky && !parsed.submits) {
    return { outcome: "allow" };
  }
  // A standalone key has no verified element or form destination. It can
  // follow session permission, but never a saved permission for this site.
  if (snap?.sessionActions && approvedPage(ctx, snap, origin)) return { outcome: "allow", browserSessionGranted: true };
  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      noAlways: true,
      oneTimeReason: "browser-key",
      browserSession: approvedPage(ctx, snap, origin) ? sessionOffer(ctx, origin, snap) : undefined,
      title: t("plugin.browser.pressKey", { key: parsed.normalized }),
      fields: [
        { label: t("plugin.browser.key"), value: parsed.normalized, source: "server" },
        { label: t("plugin.browser.page"), value: currentUrl || "about:blank", source: "server" },
      ],
    },
  };
}

export function reviewBrowserPointer(
  args: Record<string, unknown>,
  ctx: ToolContext,
  currentUrl: string,
  snap: BrowserSessionSnapshot | undefined,
  getRef: (ref: string) => BrowserElementRef | undefined,
): Review {
  const action = args.action;
  if (action !== "click" && action !== "drag") {
    return { outcome: "refuse", reason: "Provide action set to 'click' or 'drag'." };
  }
  if (!snap) return { outcome: "refuse", reason: "No active hosted browser session in this chat. Call browser_open first." };
  const target = validateBrowserOpenUrl(currentUrl);
  if (!target.ok) return { outcome: "refuse", reason: target.reason };
  const origin = target.url.origin;
  if (!snap.approvedOrigins.includes(origin)) return { outcome: "refuse", reason: "The current page origin is not approved." };
  if (args.steps !== undefined && (!Number.isInteger(args.steps) || Number(args.steps) < 1 || Number(args.steps) > 60)) {
    return { outcome: "refuse", reason: "Provide an integer steps value between 1 and 60." };
  }
  const hasRef = args.fromRef !== undefined || args.toRef !== undefined;
  const hasCoord = args.x !== undefined || args.y !== undefined || args.toX !== undefined || args.toY !== undefined;
  if (action === "click" && hasRef) {
    return { outcome: "refuse", reason: "Use browser_click for indexed @eN controls, or provide viewport (x, y) for custom widgets." };
  }
  const t = translator(user(ctx.userId).settings.locale);
  const host = target.url.hostname.replace(/^www\./, "");

  if (action === "drag" && hasRef) {
    if (hasCoord) return { outcome: "refuse", reason: "Use either fromRef/toRef or viewport coordinates, not both." };
    const fromRef = typeof args.fromRef === "string" ? args.fromRef.trim() : "";
    const toRef = typeof args.toRef === "string" ? args.toRef.trim() : "";
    if (!REF_RE.test(fromRef) || !REF_RE.test(toRef)) {
      return { outcome: "refuse", reason: "Provide exact @eN references for both fromRef and toRef." };
    }
    const fromMeta = getRef(fromRef);
    const toMeta = getRef(toRef);
    if (!fromMeta || !toMeta) {
      return { outcome: "refuse", reason: "Element reference is missing or invalidated. Call browser_snapshot first." };
    }
    for (const meta of [fromMeta, toMeta]) {
      if (meta.disabled) return { outcome: "refuse", reason: "Target control is disabled." };
      if (meta.isPassword) return { outcome: "refuse", reason: "Password fields require manual user control. Call browser_request_takeover instead." };
      if (meta.isFileInput) return { outcome: "refuse", reason: "Use browser_upload for file inputs." };
      if (meta.isDownloadLink) return { outcome: "refuse", reason: "File downloads are disabled in Hosted Browser." };
      if (meta.formActionOrigin && meta.formActionOrigin !== origin) return { outcome: "refuse", reason: "Cross-origin form controls cannot be dragged." };
      if (meta.href) {
        try {
          if (new URL(meta.href).origin !== origin) return { outcome: "refuse", reason: "Cross-origin links cannot be dragged." };
        } catch { /* Non-URL href. */ }
      }
      const destructive = matchDestructivePhrase(meta.name || meta.role || meta.tag);
      if (destructive) return { outcome: "refuse", reason: `Sensitive control (“${destructive}”) cannot be dragged.` };
    }
    const grant = actionGrant(ctx, snap, origin);
    if (grant) return grant;
    const fromLabel = showInvisible(fromMeta.name || fromMeta.role || fromMeta.tag).slice(0, 40);
    const toLabel = showInvisible(toMeta.name || toMeta.role || toMeta.tag).slice(0, 40);
    return {
      outcome: "ask",
      request: {
        kind: "send",
        app: "browser",
        ...actionOffer(ctx, snap, origin),
        title: t("plugin.browser.pointerDrag", { host }),
        fields: [
          { label: t("plugin.browser.control"), value: `${fromLabel} → ${toLabel}`, source: "server" },
          { label: t("plugin.browser.currentPage"), value: currentUrl, source: "server" },
          { label: t("plugin.browser.supervision"), value: t("plugin.browser.pointerNote"), source: "server" },
        ],
      },
    };
  }

  const { width, height } = snap.viewport;
  const inBounds = (x: unknown, y: unknown) =>
    Number.isInteger(x) && Number.isInteger(y) && (x as number) >= 0 && (y as number) >= 0 && (x as number) < width && (y as number) < height;
  if (!inBounds(args.x, args.y) || (action === "drag" && !inBounds(args.toX, args.toY))) {
    return { outcome: "refuse", reason: `Provide integer viewport coordinates inside ${width}x${height} from browser_snapshot(includeScreenshot: true, includeLayout: true).` };
  }
  const grant = actionGrant(ctx, snap, origin);
  if (grant) return grant;
  const coordText = action === "drag"
    ? `(${String(args.x)}, ${String(args.y)}) → (${String(args.toX)}, ${String(args.toY)})`
    : `(${String(args.x)}, ${String(args.y)})`;
  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      ...actionOffer(ctx, snap, origin),
      title: t(action === "drag" ? "plugin.browser.pointerDrag" : "plugin.browser.pointerClick", { host }),
      fields: [
        { label: t("plugin.browser.coordinates"), value: coordText, source: "server" },
        { label: t("plugin.browser.currentPage"), value: currentUrl, source: "server" },
        { label: t("plugin.browser.supervision"), value: t("plugin.browser.pointerNote"), source: "server" },
      ],
    },
  };
}
