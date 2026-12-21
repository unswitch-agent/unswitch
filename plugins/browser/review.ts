// Pure action policy and supervised approval card builders for Gate 1 Hosted Browser.
// Reuses Unswitch's canonical Web Policy (`evaluateWebRules`), desktop guardrails (`guardrails.ts`),
// and Rust policy kernel (`wasmEvaluateBrowserReview`).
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
  matchDestructivePhrase,
  parseKeyCombo,
} from "../../server/desktop/guardrails.ts";
import {
  wasmEvaluateBrowserReview,
  type WasmBrowserAllowGrant,
  type WasmBrowserAskOffer,
  type WasmBrowserRefuseCode,
  type WasmBrowserSessionFacts,
  type WasmBrowserSessionOfferFlags,
} from "../../server/security/policy-kernel.mjs";
import { browserClickFacts, browserRiskyText } from "../../server/security/browser-use.ts";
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

function buildSessionFacts(
  ctx: ToolContext,
  snap: BrowserSessionSnapshot | undefined,
  origin: string,
  currentUrl: string,
): WasmBrowserSessionFacts {
  return {
    scheduled: Boolean(ctx.scheduled),
    has_snapshot: Boolean(snap),
    snapshot_chat_matches: snap ? snap.chatId === ctx.chatId : false,
    snapshot_is_agent_mode: snap ? snap.mode === "agent" : false,
    snapshot_session_actions: Boolean(snap?.sessionActions),
    origin_in_approved_origins: Boolean(origin && snap?.approvedOrigins.includes(origin)),
    current_url_origin_matches: Boolean(origin && snap && httpTarget(snap.currentUrl)?.origin === origin),
    current_url_exact_matches_snapshot: Boolean(snap && snap.currentUrl === currentUrl),
    origin_in_resource_origins: Boolean(origin && snap?.resourceOrigins?.includes(origin)),
    site_resources_granted: Boolean(origin && browserSiteGranted(ctx.userId, origin, "resources")),
  };
}

function materializeSessionOffer(
  snap: BrowserSessionSnapshot | undefined,
  origin: string,
  flags: WasmBrowserSessionOfferFlags | undefined,
) {
  if (!flags) return undefined;
  return {
    scopeId: snap?.scopeId ?? null,
    origin,
    revision: snap?.permissionRevision ?? 0,
    ...(flags.actions ? { actions: true as const } : {}),
    ...(flags.resources ? { resources: true as const } : {}),
  };
}

function browserAllowReview(grant: WasmBrowserAllowGrant, origin: string): Review {
  let extra: Partial<Extract<Review, { outcome: "allow" }>>;
  switch (grant) {
    case "plain":
      extra = {};
      break;
    case "links":
      extra = { browserLinksGranted: origin };
      break;
    case "session":
      extra = { browserSessionGranted: true };
      break;
    case "site-root":
      extra = { browserSiteRootGranted: true };
      break;
    case "site-actions":
      extra = { browserSiteActionsGranted: true };
      break;
    case "typing":
      extra = { browserTypingGranted: true };
      break;
    case "site-uploads":
      extra = { browserUploadsGranted: true };
      break;
    default: {
      const exhaustive: never = grant;
      throw new Error(`Unexpected browser allow grant: ${String(exhaustive)}`);
    }
  }
  return { outcome: "allow", ...extra };
}

function browserRefuseMessage(
  code: WasmBrowserRefuseCode,
  messages: Partial<Record<WasmBrowserRefuseCode, string>>,
): string {
  switch (code) {
    case "invalid-input":
      return messages["invalid-input"] ?? "Invalid browser policy input.";
    case "invalid-url":
      return messages["invalid-url"] ?? "Provide a valid public HTTP or HTTPS address.";
    case "web-rule-denied":
      return messages["web-rule-denied"] ?? "Blocked by Web Policy.";
    case "invalid-ref":
      return messages["invalid-ref"] ?? "Provide an exact @eN element reference from browser_snapshot.";
    case "missing-ref":
      return "Element reference is missing or invalidated. Call browser_snapshot first.";
    case "disabled":
      return messages.disabled ?? "That control is disabled.";
    case "file-input":
      return messages["file-input"] ?? "Use browser_upload for file inputs.";
    case "download-disabled":
      return "File downloads are disabled in Hosted Browser.";
    case "password-field":
      return messages["password-field"] ?? "Password fields require manual user control. Call browser_request_takeover instead.";
    case "readonly-or-disabled":
      return "Target input field is read-only or disabled.";
    case "empty-text":
      return "Provide non-empty text to type.";
    case "text-too-long":
      return "Typed text exceeds the 4,000-character limit.";
    case "empty-key":
      return "Provide a key to press.";
    case "invalid-key":
      return messages["invalid-key"] ?? "Invalid key.";
    case "blocked-key":
      return messages["blocked-key"] ?? "Key is blocked for safety.";
    case "invalid-pointer-action":
      return "Provide action set to 'click' or 'drag'.";
    case "no-session":
      return "No active hosted browser session in this chat. Call browser_open first.";
    case "origin-not-approved":
      return "The current page origin is not approved.";
    case "invalid-steps":
      return "Provide an integer steps value between 1 and 60.";
    case "click-uses-ref":
      return "Use browser_click for indexed @eN controls, or provide viewport (x, y) for custom widgets.";
    case "drag-both-ref-and-coords":
      return "Use either fromRef/toRef or viewport coordinates, not both.";
    case "invalid-drag-refs":
      return "Provide exact @eN references for both fromRef and toRef.";
    case "cross-origin-form":
      return "Cross-origin form controls cannot be dragged.";
    case "cross-origin-link":
      return "Cross-origin links cannot be dragged.";
    case "destructive-drag":
      return messages["destructive-drag"] ?? "Sensitive control cannot be dragged.";
    case "coords-out-of-bounds":
      return messages["coords-out-of-bounds"] ?? "Provide integer viewport coordinates inside the snapshot bounds.";
    default: {
      const exhaustive: never = code;
      throw new Error(`Unexpected browser refuse code: ${String(exhaustive)}`);
    }
  }
}

function actionOffer(
  ctx: ToolContext,
  snap: BrowserSessionSnapshot | undefined,
  origin: string,
  eligible = true,
  verdictOffer?: { offer: WasmBrowserAskOffer; session_offer?: WasmBrowserSessionOfferFlags },
) {
  const browserSession = verdictOffer
    ? materializeSessionOffer(snap, origin, verdictOffer.session_offer)
    : (eligible && approvedPage(ctx, snap, origin) ? sessionOffer(ctx, origin, snap) : undefined);
  const siteActions = verdictOffer ? verdictOffer.offer === "site-actions" : Boolean(browserSession);
  return siteActions
    ? { browserSession, browserSite: { origin, permission: "actions" as const } }
    : { browserSession, noAlways: true as const, oneTimeReason: "browser-committing-action" as const };
}

export function reviewBrowserOpen(
  args: Record<string, unknown>,
  ctx: ToolContext,
  activeSnapshot: BrowserSessionSnapshot | undefined,
): Review {
  const checked = validateBrowserOpenUrl(args.url, ctx);
  const { settings, connections } = user(ctx.userId);
  const url = checked.ok ? checked.url : undefined;
  const policy = url
    ? evaluateWebRules(
        url.href,
        "GET",
        settings.webRules ?? [],
        installedWebTargets(connections),
        settings.removedConnectorWebRules ?? [],
      )
    : undefined;
  const origin = url?.origin ?? "";
  const verdict = wasmEvaluateBrowserReview({
    op: "open",
    url_valid: checked.ok,
    web_rule_denied: policy?.decision === "deny",
    site_links_granted: Boolean(url && browserSiteGranted(ctx.userId, origin, "links")),
    can_remember_link: Boolean(url && canRememberBrowserLink(url)),
    site_access_granted: Boolean(url && browserSiteGranted(ctx.userId, origin, "access")),
    is_origin_root: Boolean(url && url.href === url.origin + "/"),
    session: buildSessionFacts(ctx, activeSnapshot, origin, activeSnapshot?.currentUrl ?? ""),
  });
  switch (verdict.outcome) {
    case "allow":
      return browserAllowReview(verdict.grant, origin);
    case "refuse":
      return {
        outcome: "refuse",
        reason: browserRefuseMessage(verdict.code, {
          "invalid-url": !checked.ok ? checked.reason : undefined,
          "web-rule-denied": policy?.decision === "deny" ? policy.reason : undefined,
        }),
      };
    case "ask": {
      if (!url) return { outcome: "refuse", reason: "Provide a valid public HTTP or HTTPS address." };
      if (verdict.offer !== "open-site") return { outcome: "refuse", reason: "Invalid browser policy verdict." };
      const t = translator(settings.locale);
      return {
        outcome: "ask",
        request: {
          kind: "send",
          app: "browser",
          browserSite: { origin: url.origin, permission: "access" as const },
          browserSession: materializeSessionOffer(activeSnapshot, origin, verdict.session_offer),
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
        },
      };
    }
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected browser review verdict: ${String(exhaustive)}`);
    }
  }
}

export function reviewBrowserClick(
  args: Record<string, unknown>,
  ctx: ToolContext,
  refMeta: BrowserElementRef | undefined,
  currentUrl: string,
  snap?: BrowserSessionSnapshot,
): Review {
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const refFormatValid = REF_RE.test(ref);
  let currentOrigin = "";
  try { currentOrigin = new URL(currentUrl).origin; } catch { /* Blank page. */ }
  const { label, crossOriginHref, destructive, consent, crossOriginForm, routineSubmit } = browserClickFacts(refMeta, currentOrigin);

  const verdict = wasmEvaluateBrowserReview({
    op: "click",
    ref_format_valid: refFormatValid,
    has_ref_meta: Boolean(refMeta),
    disabled: Boolean(refMeta?.disabled),
    is_file_input: Boolean(refMeta?.isFileInput),
    is_download_link: Boolean(refMeta?.isDownloadLink),
    is_password: Boolean(refMeta?.isPassword),
    has_destructive: Boolean(destructive),
    has_consent: Boolean(consent),
    is_submit: Boolean(refMeta?.isSubmit),
    routine_submit: routineSubmit,
    cross_origin_form: crossOriginForm,
    cross_origin_href: Boolean(crossOriginHref),
    site_actions_granted: Boolean(currentOrigin && browserSiteGranted(ctx.userId, currentOrigin, "actions")),
    session: buildSessionFacts(ctx, snap, currentOrigin, currentUrl),
  });

  switch (verdict.outcome) {
    case "allow":
      return browserAllowReview(verdict.grant, currentOrigin);
    case "refuse":
      return {
        outcome: "refuse",
        reason: browserRefuseMessage(verdict.code, {
          "invalid-ref": "Provide an exact @eN element reference from browser_snapshot. Raw coordinates are restricted to human takeover.",
          "file-input": "Use browser_upload with this file input and file_ids from this chat.",
        }),
      };
    case "ask": {
      if (!refMeta) return { outcome: "refuse", reason: browserRefuseMessage("missing-ref", {}) };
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
          ...actionOffer(ctx, snap, currentOrigin, true, verdict),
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
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected browser review verdict: ${String(exhaustive)}`);
    }
  }
}

// Use the same field classification when a disclosure check adds the
// approval card to an otherwise routine (e.g. short, non-private) entry.
export function browserTypingOptions(
  args: Record<string, unknown>, field: BrowserElementRef | undefined, origin: string,
  ctx: ToolContext, snap: BrowserSessionSnapshot | undefined,
) {
  const text = typeof args.text === "string" ? args.text : "";
  const pressEnter = args.pressEnter === true;
  const risky = browserRiskyText(field, text);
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
  const text = typeof args.text === "string" ? args.text : "";
  const pressEnter = args.pressEnter === true;
  const target = validateBrowserOpenUrl(currentUrl);
  const origin = target.ok ? target.url.origin : "";
  const risky = browserRiskyText(refMeta, text);
  const crossOriginForm = Boolean(refMeta?.formActionOrigin && origin && refMeta.formActionOrigin !== origin);

  const verdict = wasmEvaluateBrowserReview({
    op: "type",
    ref_format_valid: REF_RE.test(ref),
    has_ref_meta: Boolean(refMeta),
    is_password: Boolean(refMeta?.isPassword),
    is_file_input: Boolean(refMeta?.isFileInput),
    disabled_or_readonly: Boolean(refMeta?.disabled || refMeta?.readonly),
    text_empty: !text,
    text_too_long: text.length > 4000,
    url_valid: target.ok,
    is_submit: Boolean(refMeta?.isSubmit),
    has_risky_text: Boolean(risky),
    cross_origin_form: crossOriginForm,
    press_enter: pressEnter,
    private_data_read: Boolean(ctx.privateDataRead),
    text_over_200: text.length > 200,
    site_actions_granted: Boolean(origin && browserSiteGranted(ctx.userId, origin, "actions")),
    site_typing_granted: Boolean(origin && browserSiteGranted(ctx.userId, origin, "typing")),
    chat_typing_allowed: Boolean(origin && browserChatTyping(ctx.userId, ctx.chatId).allowed),
    session: buildSessionFacts(ctx, snap, origin, currentUrl),
  });

  switch (verdict.outcome) {
    case "allow":
      return browserAllowReview(verdict.grant, origin);
    case "refuse":
      return {
        outcome: "refuse",
        reason: browserRefuseMessage(verdict.code, {
          "password-field": "Typing into password fields is disabled. Call browser_request_takeover so the user can decide.",
          "invalid-url": !target.ok ? target.reason : undefined,
        }),
      };
    case "ask": {
      if (!refMeta) return { outcome: "refuse", reason: browserRefuseMessage("missing-ref", {}) };
      const t = translator(user(ctx.userId).settings.locale);
      const label = refMeta.name || refMeta.role || refMeta.tag;
      const offer = verdict.offer === "site-typing"
        ? { browserSite: { origin, permission: "typing" as const }, browserSession: materializeSessionOffer(snap, origin, verdict.session_offer) }
        : actionOffer(ctx, snap, origin, true, verdict);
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
            ...(crossOriginForm ? [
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
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected browser review verdict: ${String(exhaustive)}`);
    }
  }
}

export function reviewBrowserPress(
  args: Record<string, unknown>,
  ctx: ToolContext,
  currentUrl: string,
  snap?: BrowserSessionSnapshot,
): Review {
  const raw = typeof args.key === "string" ? args.key.trim() : "";
  let parsed: ReturnType<typeof parseKeyCombo> | undefined;
  let invalidReason: string | undefined;
  if (raw) {
    try {
      parsed = parseKeyCombo(raw, "linux");
    } catch (err) {
      invalidReason = err instanceof Error ? err.message : "Invalid key.";
    }
  }
  const t = translator(user(ctx.userId).settings.locale);
  const origin = httpTarget(currentUrl)?.origin ?? "";
  const verdict = wasmEvaluateBrowserReview({
    op: "press",
    key_empty: !raw,
    key_invalid: Boolean(raw && !parsed),
    key_blocked: Boolean(parsed?.blocked),
    key_risky: Boolean(parsed && !parsed.blocked && parsed.risky),
    key_submits: Boolean(parsed && !parsed.blocked && parsed.submits),
    session: buildSessionFacts(ctx, snap, origin, currentUrl),
  });

  switch (verdict.outcome) {
    case "allow":
      return browserAllowReview(verdict.grant, origin);
    case "refuse":
      return {
        outcome: "refuse",
        reason: browserRefuseMessage(verdict.code, {
          "invalid-key": invalidReason,
          "blocked-key": parsed?.blocked ? t(parsed.reason, { key: parsed.normalized }) : undefined,
        }),
      };
    case "ask":
      if (verdict.offer !== "one-time-key") return { outcome: "refuse", reason: "Invalid browser policy verdict." };
      return {
        outcome: "ask",
        request: {
          kind: "send",
          app: "browser",
          noAlways: true,
          oneTimeReason: "browser-key",
          browserSession: materializeSessionOffer(snap, origin, verdict.session_offer),
          title: t("plugin.browser.pressKey", { key: parsed?.normalized ?? raw }),
          fields: [
            { label: t("plugin.browser.key"), value: parsed?.normalized ?? raw, source: "server" },
            { label: t("plugin.browser.page"), value: currentUrl || "about:blank", source: "server" },
          ],
        },
      };
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected browser review verdict: ${String(exhaustive)}`);
    }
  }
}

export function reviewBrowserPointer(
  args: Record<string, unknown>,
  ctx: ToolContext,
  currentUrl: string,
  snap: BrowserSessionSnapshot | undefined,
  getRef: (ref: string) => BrowserElementRef | undefined,
): Review {
  const action = args.action;
  const actionValid = action === "click" || action === "drag";
  const target = validateBrowserOpenUrl(currentUrl);
  const origin = target.ok ? target.url.origin : "";
  const stepsValid = args.steps === undefined || (Number.isInteger(args.steps) && Number(args.steps) >= 1 && Number(args.steps) <= 60);
  const hasRef = args.fromRef !== undefined || args.toRef !== undefined;
  const hasCoord = args.x !== undefined || args.y !== undefined || args.toX !== undefined || args.toY !== undefined;
  const dragRefMode = action === "drag" && hasRef;
  const fromRef = typeof args.fromRef === "string" ? args.fromRef.trim() : "";
  const toRef = typeof args.toRef === "string" ? args.toRef.trim() : "";
  const refsFormatValid = dragRefMode && REF_RE.test(fromRef) && REF_RE.test(toRef);
  const fromMeta = refsFormatValid ? getRef(fromRef) : undefined;
  const toMeta = refsFormatValid ? getRef(toRef) : undefined;
  const metas = fromMeta && toMeta ? [fromMeta, toMeta] : [];

  let refDisabled = false;
  let refPassword = false;
  let refFileInput = false;
  let refDownload = false;
  let refCrossOriginForm = false;
  let refCrossOriginHref = false;
  let refDestructive: string | null = null;
  let firstRefusal: WasmBrowserRefuseCode | undefined;
  for (const meta of metas) {
    if (meta.disabled) { refDisabled = true; firstRefusal ??= "disabled"; }
    else if (meta.isPassword) { refPassword = true; firstRefusal ??= "password-field"; }
    else if (meta.isFileInput) { refFileInput = true; firstRefusal ??= "file-input"; }
    else if (meta.isDownloadLink) { refDownload = true; firstRefusal ??= "download-disabled"; }
    else if (meta.formActionOrigin && meta.formActionOrigin !== origin) { refCrossOriginForm = true; firstRefusal ??= "cross-origin-form"; }
    else {
      let crossHref = false;
      if (meta.href) {
        try {
          if (new URL(meta.href).origin !== origin) crossHref = true;
        } catch { /* Non-URL href. */ }
      }
      if (crossHref) { refCrossOriginHref = true; firstRefusal ??= "cross-origin-link"; }
      else {
        const d = matchDestructivePhrase(meta.name || meta.role || meta.tag);
        if (d) { refDestructive = d; firstRefusal ??= "destructive-drag"; }
      }
    }
  }
  // Preserve exact per-element order (first meta checked completely before second).
  if (firstRefusal) {
    refDisabled = firstRefusal === "disabled";
    refPassword = firstRefusal === "password-field";
    refFileInput = firstRefusal === "file-input";
    refDownload = firstRefusal === "download-disabled";
    refCrossOriginForm = firstRefusal === "cross-origin-form";
    refCrossOriginHref = firstRefusal === "cross-origin-link";
    if (firstRefusal !== "destructive-drag") refDestructive = null;
  }

  const width = snap?.viewport.width ?? 0;
  const height = snap?.viewport.height ?? 0;
  const inBounds = (x: unknown, y: unknown) =>
    Number.isInteger(x) && Number.isInteger(y) && (x as number) >= 0 && (y as number) >= 0 && (x as number) < width && (y as number) < height;
  const coordsInBounds = inBounds(args.x, args.y) && (action !== "drag" || inBounds(args.toX, args.toY));

  const verdict = wasmEvaluateBrowserReview({
    op: "pointer",
    action_valid: actionValid,
    url_valid: target.ok,
    steps_valid: stepsValid,
    click_has_ref: action === "click" && hasRef,
    drag_ref_mode: dragRefMode,
    drag_has_coords: hasCoord,
    refs_format_valid: refsFormatValid,
    refs_present: Boolean(fromMeta && toMeta),
    ref_disabled: refDisabled,
    ref_password: refPassword,
    ref_file_input: refFileInput,
    ref_download: refDownload,
    ref_cross_origin_form: refCrossOriginForm,
    ref_cross_origin_href: refCrossOriginHref,
    ref_destructive: Boolean(refDestructive),
    coords_in_bounds: coordsInBounds,
    site_actions_granted: Boolean(origin && browserSiteGranted(ctx.userId, origin, "actions")),
    session: buildSessionFacts(ctx, snap, origin, currentUrl),
  });

  switch (verdict.outcome) {
    case "allow":
      return browserAllowReview(verdict.grant, origin);
    case "refuse":
      return {
        outcome: "refuse",
        reason: browserRefuseMessage(verdict.code, {
          "invalid-url": !target.ok ? target.reason : undefined,
          disabled: "Target control is disabled.",
          "file-input": "Use browser_upload for file inputs.",
          "destructive-drag": refDestructive ? `Sensitive control (“${refDestructive}”) cannot be dragged.` : undefined,
          "coords-out-of-bounds": `Provide integer viewport coordinates inside ${width}x${height} from browser_snapshot(includeScreenshot: true, includeLayout: true).`,
        }),
      };
    case "ask": {
      if (!target.ok) return { outcome: "refuse", reason: target.reason };
      const t = translator(user(ctx.userId).settings.locale);
      const host = target.url.hostname.replace(/^www\./, "");
      if (dragRefMode && fromMeta && toMeta) {
        const fromLabel = showInvisible(fromMeta.name || fromMeta.role || fromMeta.tag).slice(0, 40);
        const toLabel = showInvisible(toMeta.name || toMeta.role || toMeta.tag).slice(0, 40);
        return {
          outcome: "ask",
          request: {
            kind: "send",
            app: "browser",
            ...actionOffer(ctx, snap, origin, true, verdict),
            title: t("plugin.browser.pointerDrag", { host }),
            fields: [
              { label: t("plugin.browser.control"), value: `${fromLabel} → ${toLabel}`, source: "server" },
              { label: t("plugin.browser.currentPage"), value: currentUrl, source: "server" },
              { label: t("plugin.browser.supervision"), value: t("plugin.browser.pointerNote"), source: "server" },
            ],
          },
        };
      }
      const coordText = action === "drag"
        ? `(${String(args.x)}, ${String(args.y)}) → (${String(args.toX)}, ${String(args.toY)})`
        : `(${String(args.x)}, ${String(args.y)})`;
      return {
        outcome: "ask",
        request: {
          kind: "send",
          app: "browser",
          ...actionOffer(ctx, snap, origin, true, verdict),
          title: t(action === "drag" ? "plugin.browser.pointerDrag" : "plugin.browser.pointerClick", { host }),
          fields: [
            { label: t("plugin.browser.coordinates"), value: coordText, source: "server" },
            { label: t("plugin.browser.currentPage"), value: currentUrl, source: "server" },
            { label: t("plugin.browser.supervision"), value: t("plugin.browser.pointerNote"), source: "server" },
          ],
        },
      };
    }
    default: {
      const exhaustive: never = verdict;
      throw new Error(`Unexpected browser review verdict: ${String(exhaustive)}`);
    }
  }
}

/** Images for a site's own form can be always allowed. Documents can hold anything, so each batch keeps its review. */
export function reviewBrowserUpload(
  images: boolean, formOrigin: string | undefined, origin: string, ctx: ToolContext,
  snap: BrowserSessionSnapshot | undefined, card: Omit<ApprovalRequest, "kind" | "app">,
): Review {
  const verdict = wasmEvaluateBrowserReview({
    op: "upload", images_only: images, cross_origin_form: Boolean(formOrigin && formOrigin !== origin),
    site_uploads_granted: browserSiteGranted(ctx.userId, origin, "uploads"),
    session: buildSessionFacts(ctx, snap, origin, snap?.currentUrl ?? ""),
  });
  if (verdict.outcome === "allow") return browserAllowReview(verdict.grant, origin);
  if (verdict.outcome === "refuse") return { outcome: "refuse", reason: browserRefuseMessage(verdict.code, {}) };
  // Pictures are judged by the person looking at the card. Anything else is unreadable content for the disclosure check.
  const content = verdict.offer === "site-uploads" ? {} : { sendsContent: true, opaqueContent: true };
  return { outcome: "ask", ...content, request: { ...card, kind: "send", app: "browser",
    ...(verdict.offer === "site-uploads" ? { browserSite: { origin, permission: "uploads" as const } }
      : { noAlways: true as const, oneTimeReason: "browser-upload" as const }) } };
}
