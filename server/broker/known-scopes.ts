// The scopes the vault names itself, and how it recognizes the words the person signed.
import type { BrowserSiteUse } from "../../shared/browser-navigation.ts";
import { isRecord } from "../../shared/record.ts";
import type { openBudgetPolicyKey } from "../connectors/openbudget-operations.ts";
import { attachmentIntro } from "../store/transcript-privacy.ts";
import { digest, type Scope } from "./read-scopes.ts";

export type SignedTurn = { provider: string; hash: string; length: number; attachments: number; live: () => boolean };

// Match the most recent user input, including the framing used by turnPrompt and contentFor.
// Keep only a digest of the signed text in memory. A tool result is never a user message.
export function matchesTurn(turn: SignedTurn, scope: Scope, enrollment: string | null, message: unknown) {
  if (!isRecord(message) || message.role !== "user" || !turn.live()) return false;
  const content = message.content;
  const text = typeof content === "string" ? content : Array.isArray(content) && content[0]?.type === "text" ? content[0].text : undefined;
  if (typeof text !== "string") return false;
  const end = turn.attachments ? text.indexOf(attachmentIntro(turn.attachments) + "<attached-file-") : text.length;
  const start = end - turn.length;
  return (start === 0 || start >= 2 && text.slice(start - 2, start) === "\n\n") &&
    turn.hash === digest([scope.provider, scope.model, enrollment, text.slice(start, end)]);
}

export type BudgetKey = ReturnType<typeof openBudgetPolicyKey>;
export const budgetScope = (key: BudgetKey) => ({
  provider: "OpenBudget", purpose: "Read", category: key === "readPolicy" ? "Bank records" : "Investment records",
});
const MODEL_CONTENT = "conversation text, tools and results, attachments";
/** One choice per model. It covers every kind of content and purpose, so the same model never asks twice. */
export const wholeModel = ({ provider, model }: Scope): Scope => ({ provider, model, purpose: "Model", category: MODEL_CONTENT });

export const SITE_ENROLLMENT = "hosted-browser";
export const siteScope = (origin: string, use: BrowserSiteUse) => ({ provider: origin, purpose: "Website", category: use });
