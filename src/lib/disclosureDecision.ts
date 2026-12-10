import type { ApprovalPart } from "@shared/types";

export async function disclosureDecision(part: ApprovalPart) {
  if (!part.verifyDisplayedRequest) return {};
  if (!part.details) throw new Error("Missing outgoing request.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(part.details));
  return { displayedHash: Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("") };
}
