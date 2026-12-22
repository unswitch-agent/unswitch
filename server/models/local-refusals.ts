// The vault process can refuse a model request before it is sent. Those refusals travel the same path as a
// provider's own errors, so they are recognized by their exact wording first. Otherwise a word such as
// "permission" or "credential" makes them look like the provider turned the account away.

export type LocalRefusal =
  | "approval_declined"
  | "approval_missing"
  | "approval_unavailable"
  | "approvals_full"
  | "secret_blocked"
  | "content_unchecked"
  | "permission_changed";

const REFUSALS: ReadonlyMap<string, LocalRefusal> = new Map([
  ["Permission declined or expired.", "approval_declined"],
  ["Permission expired.", "approval_declined"],
  ["The signed request expired.", "approval_declined"],
  ["Run this task manually to approve this permission first.", "approval_missing"],
  ["This operation requires a person to approve it.", "approval_missing"],
  ["This operation requires a person.", "approval_missing"],
  ["Broker permission unavailable.", "approval_unavailable"],
  ["Invalid permission decision.", "approval_unavailable"],
  ["Unlock the vault to see saved permissions.", "approval_unavailable"],
  ["Remove a saved permission in Settings before adding another.", "approvals_full"],
  ["Remove the credential before sending. Saved trust cannot authorize sharing it.", "secret_blocked"],
  ["Remove the managed credential before sharing this content.", "secret_blocked"],
  ["Cannot safely inspect the outgoing content. Reduce it before sending.", "content_unchecked"],
  ["Permission scope too large. Split this request.", "content_unchecked"],
]);
const CHANGED = /^(?:The )?[A-Za-z ]{1,40} permissions? (?:changed|revoked)(?: or expired)?\.(?: Review the request again\.)?$/;

export function localRefusal(raw: string): LocalRefusal | undefined {
  const text = raw.trim();
  return REFUSALS.get(text) ?? (CHANGED.test(text) ? "permission_changed" : undefined);
}
