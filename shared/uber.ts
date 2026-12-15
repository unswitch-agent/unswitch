/** Only these fixed failure codes may leave a temporary Uber sign-in window. */
export const UBER_SIGN_IN_ERRORS = [
  "auth", "launch", "login-page", "timeout", "rides", "verify", "closed", "provider", "policy", "challenge",
] as const;
export type UberSignInError = typeof UBER_SIGN_IN_ERRORS[number];

/** Matches the bundled client’s profile selector, including previously linked external accounts. */
export function isUberProfile(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}
