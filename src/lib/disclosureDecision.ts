import type { ApprovalPart, DecisionBody } from "@shared/types";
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
  const request = { ...body, partId: part.id, ...(body.decision === "approve" ? await disclosureDecision(part) : {}) };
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
