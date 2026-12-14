/** Matches the bundled client’s profile selector, including previously linked external accounts. */
export function isUberProfile(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}
