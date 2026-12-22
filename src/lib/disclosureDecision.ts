import type { ApprovalPart, DecisionBody } from "@shared/types";
import { deriveRememberOffer } from "@shared/consent-registry";
import { browserConsent } from "@shared/browser-navigation";
import { isRecord } from "@shared/record";
import { api } from "./api";
import { t } from "./i18n";
import { useApp } from "./store";

export async function disclosureDecision(part: ApprovalPart) {
  if (!part.verifyDisplayedRequest) return {};
  if (!part.details) throw new Error("Missing outgoing request.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(part.details));
  return { displayedHash: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("") };
}

// A decision may have reached the runtime even if the response or chat event
// was lost. Reconcile the card by reading the chat, never by replaying approval.
export async function sendApproval(chatId: string, part: ApprovalPart, body: Omit<DecisionBody, "partId">) {
  const offer = deriveRememberOffer(part);
  const request: DecisionBody = { ...body, partId: part.id, ...(body.decision === "approve" ? await disclosureDecision(part) : {}) };
  // A single approval on a scheduled run covers that call only. Always allow reaches the vault from any card.
  const always = body.always === true && body.via === "click";
  if (body.decision === "approve" && (!part.scheduled || always)) {
    if (offer?.kind === "account-read-auto" && offer.app === part.app && part.readAccess?.app === part.app) {
      request.readAccess = part.readAccess;
    } else if (offer?.kind === "health-read-auto" && offer.target.provider === part.app) {
      request.readAccess = { app: offer.target.provider, duration: "chat", ...(offer.target.scheduled ? { scheduled: true } : {}) };
    }
  }
  if (body.decision === "approve" && !part.scheduled) {
    if (part.app === "model-provider" && offer?.kind === "model-disclosure" && part.modelDisclosureProvider &&
        (offer.scope === "images" || body.always && body.via === "click")) {
      request.modelConsent = { provider: part.modelDisclosureProvider, scope: offer.scope };
    }
    if (part.changeAccess && body.always && body.via === "click" && (offer?.kind === "sensitive" || offer?.kind === "standing")) {
      request.changeAccess = part.changeAccess;
    }
  }
  if (body.decision === "approve" && part.app === "openbudget" && part.kind === "read" && (!part.scheduled || always) &&
      offer?.kind === "plugin-read-auto" && offer.target.pluginId === "openbudget" && part.details) {
    let details: unknown;
    try { details = JSON.parse(part.details); } catch { throw new Error(t("dispatch.failed")); }
    if (isRecord(details) && typeof details.operation === "string" && isRecord(details.arguments)) {
      request.openBudgetRead = { operation: details.operation, arguments: details.arguments, policyKey: offer.target.policyKey };
    }
  }
  if (body.decision === "approve" && part.app === "browser" && !part.scheduled) {
    const consent = browserConsent(part);
    if (consent) request.browserConsent = consent;
  }
  if (part.app !== "browser") return api.decide(chatId, request);

  const pending = () => useApp.getState().messages[chatId]?.some(m =>
    m.parts?.some(p => (p.type === "approval" || p.type === "live-review") && p.id === part.id && p.status === "pending"));
  const refresh = () => useApp.getState().loadChat(chatId, AbortSignal.timeout(6_000));
  const timeout = AbortSignal.timeout(12_000);
  const response = await api.decide(chatId, request, timeout).catch(error => {
    if (pending()) void refresh();
    if (timeout.aborted) throw new Error(t("browser.action.timeout"));
    throw error;
  });
  if (pending()) {
    await new Promise<void>(resolve => window.setTimeout(resolve, 1_000));
    if (pending()) await refresh();
    if (pending()) throw new Error(t("browser.action.timeout"));
  }
  return response;
}
