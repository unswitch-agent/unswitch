// Pure action policy and supervised approval card builders for Gate 1 Hosted Browser.
// Reuses Unswitch's canonical Web Policy (`evaluateWebRules`) and desktop guardrails (`guardrails.ts`).
import { httpTarget } from "../../shared/http-target.ts";
import { installedWebTargets } from "../../shared/web-policy.ts";
import type { BrowserElementRef, BrowserSessionSnapshot } from "../../server/broker/browser-authority.ts";
import { showInvisible } from "../../server/connectors/review-card.ts";
import type { ApprovalRequest, Review, ToolContext } from "../../server/core/tools.ts";
import {
  matchConsentPhrase,
  matchDestructivePhrase,
  matchRiskyTypedText,
  parseKeyCombo,
} from "../../server/desktop/guardrails.ts";
import { assertPublicHostLiteral } from "../../server/security/ssrf.ts";
import { evaluateWebRules } from "../../server/security/web-policy-eval.ts";
import { browserSiteGranted } from "../../server/store/browser-sites.ts";
import { user } from "../../server/store/db.ts";

const REF_RE = /^@e\d{1,4}$/;

export function validateBrowserOpenUrl(rawUrl: unknown): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 8192) {
    return { ok: false, reason: "Provide a valid public HTTP or HTTPS address." };
  }
  const parsed = httpTarget(rawUrl.trim());
  if (!parsed || parsed.port) {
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

export function reviewBrowserOpen(
  args: Record<string, unknown>,
  ctx: ToolContext,
  activeSnapshot: BrowserSessionSnapshot | undefined,
): Review {
  const checked = validateBrowserOpenUrl(args.url);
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
  if (activeSnapshot?.approvedOrigins.includes(url.origin) || browserSiteGranted(ctx.userId, url.origin, "access")) {
    return allowedForSession(ctx, activeSnapshot, url.origin) ? { outcome: "allow", browserSessionGranted: true } : { outcome: "allow" };
  }
  const pt = settings.locale === "pt-BR";
  const request: ApprovalRequest = {
    kind: "send",
    app: "browser",
    browserSite: { origin: url.origin, permission: "access" },
    browserSession: sessionOffer(ctx, url.origin, activeSnapshot, true),
    title: pt ? `Abrir ${url.hostname} no navegador isolado` : `Open ${url.hostname} in Hosted Browser`,
    fields: [
      { label: "URL", value: showInvisible(url.href), source: "server" },
      { label: pt ? "Origem" : "Origin", value: url.origin, source: "server" },
      {
        label: pt ? "Sessão" : "Session",
        value: pt
          ? "Os cookies são salvos no cofre criptografado. O assistente pode acessar sua conta conectada neste site."
          : "Cookies are saved in your encrypted vault. The assistant may see your signed-in account on this site.",
        source: "server",
      },
      ...(ctx.privateDataRead
        ? [
            {
              label: pt ? "Motivo" : "Why asking",
              value: pt
                ? "Esta conversa tem dados privados. Confira o endereço completo antes de abrir."
                : "This chat has private context. Review the full URL before opening.",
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
  if (sessionEligible && allowedForSession(ctx, snap, currentOrigin)) return { outcome: "allow", browserSessionGranted: true };

  if (!needsApproval) {
    return { outcome: "allow" };
  }

  const pt = user(ctx.userId).settings.locale === "pt-BR";
  const reasonText = destructive
    ? pt
      ? `Controle sensível detectado (“${destructive}”). Cliques em navegador são supervisionados e não travam a operação no servidor do site.`
      : `Sensitive control detected (“${destructive}”). Browser clicks are supervised and do not pin the remote site's backend transaction.`
    : consent
      ? pt
        ? `Controle de confirmação (“${consent}”). Revise a página ao vivo antes de continuar.`
        : `Confirmation control (“${consent}”). Review the live page before continuing.`
      : crossOriginHref || crossOriginForm
        ? pt
          ? "Este controle aponta para outra origem. Confirme antes de prosseguir."
          : "This control targets another origin. Confirm before continuing."
        : pt
          ? "Este controle envia um formulário na página."
          : "This control submits a form on the page.";

  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      noAlways: true,
      oneTimeReason: "browser-committing-action",
      browserSession: sessionEligible ? sessionOffer(ctx, currentOrigin, snap) : undefined,
      title: pt ? `Clicar em “${showInvisible(label).slice(0, 60)}”` : `Click “${showInvisible(label).slice(0, 60)}”`,
      fields: [
        { label: pt ? "Elemento" : "Control", value: `${refMeta.role || refMeta.tag} · ${showInvisible(label)}`, source: "server" },
        { label: pt ? "Página atual" : "Current page", value: currentUrl || "about:blank", source: "server" },
        ...(crossOriginHref ? [{ label: pt ? "Link de destino" : "Target link", value: showInvisible(crossOriginHref), source: "server" as const }] : []),
        ...(crossOriginForm ? [{ label: pt ? "Destino do formulário" : "Form destination", value: refMeta.formActionOrigin, source: "server" as const }] : []),
        { label: pt ? "Supervisão" : "Supervision", value: reasonText, source: "server" },
      ],
    },
  };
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
  // insertText pastes line breaks into multiline fields. Enter can be authorized for this session.
  const multiline = refMeta.tag === "textarea" || (refMeta.tag !== "input" && refMeta.role === "textbox");
  const risky = matchRiskyTypedText(multiline ? text.replace(/[\r\n]+/g, " ") : text);
  const target = validateBrowserOpenUrl(currentUrl);
  if (!target.ok) return { outcome: "refuse", reason: target.reason };
  const origin = target.url.origin;
  const sessionEligible = !risky && (!refMeta.formActionOrigin || refMeta.formActionOrigin === origin);
  if (sessionEligible && allowedForSession(ctx, snap, origin)) return { outcome: "allow", browserSessionGranted: true };
  const canRemember = sessionEligible && !pressEnter && !refMeta.isSubmit;
  if (canRemember && browserSiteGranted(ctx.userId, origin, "typing")) {
    return { outcome: "allow", browserTypingGranted: true };
  }
  const needsApproval = Boolean(!canRemember || ctx.privateDataRead || text.length > 200);
  if (!needsApproval) {
    return { outcome: "allow" };
  }

  const pt = user(ctx.userId).settings.locale === "pt-BR";
  const label = refMeta.name || refMeta.role || refMeta.tag;
  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      browserSession: sessionEligible ? sessionOffer(ctx, origin, snap) : undefined,
      ...(canRemember ? { browserSite: { origin, permission: "typing" as const } } :
        { noAlways: true, oneTimeReason: "browser-committing-action" as const }),
      title: pt
        ? pressEnter
          ? `Digitar e enviar em “${showInvisible(label).slice(0, 50)}”`
          : `Digitar em “${showInvisible(label).slice(0, 50)}”`
        : pressEnter
          ? `Type and submit in “${showInvisible(label).slice(0, 50)}”`
          : `Type into “${showInvisible(label).slice(0, 50)}”`,
      fields: [
        { label: pt ? "Campo" : "Field", value: `${refMeta.role || refMeta.tag} · ${showInvisible(label)}`, source: "server" },
        { label: pt ? "Página" : "Page", value: currentUrl || "about:blank", source: "server" },
        ...(pressEnter ? [{ label: pt ? "Envio" : "Submit", value: pt ? "Pressionará Enter após digitar" : "Will press Enter after typing", source: "server" as const }] : []),
        ...(risky ? [{ label: pt ? "Aviso" : "Notice", value: risky, source: "server" as const }] : []),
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
  if (parsed.blocked) {
    return { outcome: "refuse", reason: parsed.reason ?? "Shortcut is blocked for safety." };
  }
  const origin = httpTarget(currentUrl)?.origin ?? "";
  if (allowedForSession(ctx, snap, origin)) return { outcome: "allow", browserSessionGranted: true };
  if (!parsed.risky && !parsed.submits) {
    return { outcome: "allow" };
  }
  const pt = user(ctx.userId).settings.locale === "pt-BR";
  return {
    outcome: "ask",
    request: {
      kind: "send",
      app: "browser",
      noAlways: true,
      oneTimeReason: "browser-committing-action",
      browserSession: sessionOffer(ctx, origin, snap),
      title: pt ? `Pressionar ${parsed.normalized} no navegador` : `Press ${parsed.normalized} in Hosted Browser`,
      fields: [
        { label: pt ? "Tecla" : "Key", value: parsed.normalized, source: "server" },
        { label: pt ? "Página" : "Page", value: currentUrl || "about:blank", source: "server" },
      ],
    },
  };
}
