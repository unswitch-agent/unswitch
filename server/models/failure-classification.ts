/** Pure error-string classifier shared by provider sign-in renewal and stream diagnostics. */

/** The request never got through: no connection, a timeout, or the provider's own servers failing. */
const UNREACHABLE = /enotfound|eai_again|econn|etimedout|fetch failed|network|timeout|timed out|socket|terminated|aborted due to|connection error|\b(500|502|503|504|520|522|524)\b/;
/** The provider answered and plainly said no. */
const REFUSED = /\b40[13]\b|invalid_grant|invalid_client|unauthorized_client|invalid.{0,20}key|incorrect api key|unauthori[sz]ed|authentication_error|(token|grant|session|sign-in).{0,24}(expired|revoked|invalid)|reconnect/;
/** Wording that usually means signed out, but is also printed when the sign-in step could not get through. */
const PROBABLY_REFUSED = /failed to authenticate|not logged in|not signed in|please run \/login/;

export type FailureKind = "unreachable" | "refused" | "other";

/** Sorts a provider's error text into: could not get through, was told no, or something else. */
export function classifyFailure(raw: string): FailureKind {
  const text = raw.toLowerCase();
  if (REFUSED.test(text)) return "refused";
  if (UNREACHABLE.test(text)) return "unreachable";
  if (PROBABLY_REFUSED.test(text)) return "refused";
  return "other";
}
