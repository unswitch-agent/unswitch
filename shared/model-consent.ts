import { isRecord } from "./record.ts";
import type { DecisionBody } from "./types/chat.ts";
import { MODEL_DISCLOSURE_CATEGORIES } from "./types/settings.ts";

export const validModelProvider = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;

export function modelPermissionEdit(body: unknown) {
  if (!isRecord(body)) return;
  // Older clients send { sensitive: policy }. Never interpret conflicting
  // fields differently in Settings and at the broker.
  if (body.sensitive !== undefined && (body.category !== undefined || body.policy !== undefined)) return;
  if (body.category === "sensitive" || body.sensitive !== undefined) {
    const policy = body.category === "sensitive" ? body.policy : body.sensitive;
    if (policy === "trust" || policy === "ask") return { category: "sensitive", policy } as const;
    return;
  }
  const { policy } = body;
  if (policy !== "allow" && policy !== "ask") return;
  if (body.category === undefined && policy === "ask") return { category: "reset", policy } as const;
  if (body.category === "images") return { category: "images", policy } as const;
  const category = MODEL_DISCLOSURE_CATEGORIES.find(choice => choice === body.category);
  if (category) return { category, policy } as const;
}

export function isModelConsent(value: unknown): value is NonNullable<DecisionBody["modelConsent"]> {
  if (!isRecord(value) || typeof value.provider !== "string" || !validModelProvider.test(value.provider)) return false;
  const scope = value.scope;
  return scope === "sensitive" || scope === "images" || (Array.isArray(scope) && scope.length > 0 && scope.length <= MODEL_DISCLOSURE_CATEGORIES.length &&
    new Set(scope).size === scope.length && scope.every(item => MODEL_DISCLOSURE_CATEGORIES.some(category => category === item)));
}
