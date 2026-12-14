// Single source of truth for credential, secret, national-ID, and API-key patterns used across
// disclosure prechecks, memory guards, and log scrubbing.

/** Recognizable provider API keys and personal access tokens (case-sensitive for disclosure prechecks). */
export const KNOWN_SECRET_TOKEN_RE =
  /\b(?:bot)?[0-9]{5,16}:[a-zA-Z0-9_-]{25,128}|\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,256}|sk_(?:live|test)_[A-Za-z0-9]{16,256}|rk_(?:live|test)_[A-Za-z0-9]{12,256}|sk_[0-9a-f]{32,256}|gh[pousr]_[A-Za-z0-9]{20,256}|github_pat_[A-Za-z0-9_]{20,256}|glpat-[A-Za-z0-9_-]{20,256}|xox[baprs]-[A-Za-z0-9-]{16,256}|AIza[0-9A-Za-z_-]{30,256}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/;

/** Case-insensitive variant for folded/lowercased memory-guard checks. */
export const KNOWN_SECRET_TOKEN_CI_RE =
  /\b(?:bot)?[0-9]{5,16}:[a-zA-Z0-9_-]{25,128}|\b(?:sk-(?:proj-|ant-)?[a-z0-9_-]{16,256}|sk_(?:live|test)_[a-z0-9]{16,256}|rk_(?:live|test)_[a-z0-9]{12,256}|sk_[0-9a-f]{32,256}|gh[pousr]_[a-z0-9]{20,256}|github_pat_[a-z0-9_]{20,256}|glpat-[a-z0-9_-]{20,256}|xox[baprs]-[a-z0-9-]{16,256}|aiza[0-9a-z_-]{30,256}|(?:akia|asia)[0-9a-z]{16})\b/i;

/** Log-scrubbing variant matching key prefixes even when truncated in error messages. */
export const KNOWN_SECRET_LOG_RE =
  /\b(?:bot)?[0-9]{5,16}:[a-zA-Z0-9_-]{8,128}|\b(?:sk-(?:proj-|ant-)?|sk_(?:live|test)_|rk_(?:live|test)_|sk_[0-9a-f]{16,64}|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|(?:AKIA|ASIA)[0-9A-Z]{16})[A-Za-z0-9_-]{0,256}\b/g;

export const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/i;
const AUTH_CANDIDATE_RE = /\b(Bearer|Basic)[ \t]{1,8}([A-Za-z0-9._~+/=-]{8,512})(?=$|[\s,;'"<>)\]}])/gi;
const AUTH_HEADER_PREFIX_RE = /(?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?$/i;
const PLAIN_ALPHA_WORD_RE = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;
const STANDARD_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PRINTABLE_BASIC_CREDS_RE = /^[\x21-\x7e]{1,128}:[\x20-\x7e]{1,256}$/;

/** Checks Bearer and Basic credentials while ignoring ordinary English prose after "basic" or "bearer". */
export function containsAuthHeaderSecret(text: string): boolean {
  AUTH_CANDIDATE_RE.lastIndex = 0;
  for (const match of text.matchAll(AUTH_CANDIDATE_RE)) {
    const scheme = (match[1] ?? "").toLowerCase();
    const token = match[2];
    if (!token) continue;
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 40), index);
    const hasAuthHeader = AUTH_HEADER_PREFIX_RE.test(prefix);
    if (scheme === "bearer") {
      if (hasAuthHeader) return true;
      if (token.length >= 16 && !PLAIN_ALPHA_WORD_RE.test(token)) return true;
      continue;
    }
    if (hasAuthHeader) return true;
    if (!STANDARD_B64_RE.test(token) || token.length % 4 === 1) continue;
    if (token.includes("=") && token.length % 4 !== 0) continue;
    const padded = token.includes("=") ? token : token + "=".repeat((4 - (token.length % 4)) % 4);
    try {
      if (PRINTABLE_BASIC_CREDS_RE.test(Buffer.from(padded, "base64").toString("utf8"))) return true;
    } catch {
      // Ignore malformed base64.
    }
    if (!PLAIN_ALPHA_WORD_RE.test(token) && token.length >= 12) {
      const classes =
        Number(/[A-Z]/.test(token)) +
        Number(/[a-z]/.test(token)) +
        Number(/[0-9]/.test(token)) +
        Number(/[+/=]/.test(token));
      if (classes >= 3) return true;
    }
  }
  return false;
}
export const JWT_SECRET_RE = /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,512}\.eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,512}(?=$|[^A-Za-z0-9_-])/i;
export const SSN_SECRET_RE = /\b\d{3}-\d{2}-\d{4}\b/;
export const SPACED_SSN_SECRET_RE = /\b\d{3}\s\d{2}\s\d{4}\b/;
export const CPF_SECRET_RE = /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/;
export const UNFORMATTED_CPF_CONTEXT_RE = /\b(?:cpf|cadastro\s+de\s+pessoa|tax\s*id)\b[^0-9]{0,12}\d{11}\b/i;
export const CNPJ_SECRET_RE = /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/;

const isB64UrlChar = (code: number) =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 45 ||
  code === 95;

/** Linear O(N) JWT detector anchored on `.eyJ` / `.eyj` (never backtracks on adversarial runs). */
export function containsJwtSecret(text: string): boolean {
  const lower = text.toLowerCase();
  let pos = 0;
  while ((pos = lower.indexOf(".eyj", pos)) !== -1) {
    // Walk left for header segment (`eyj...`, >= 13 chars total).
    let start = pos;
    let steps = 0;
    while (start > 0 && steps < 520 && isB64UrlChar(lower.charCodeAt(start - 1))) {
      start--;
      steps++;
    }
    const headerLen = pos - start;
    if (headerLen >= 13 && lower.startsWith("eyj", start) && (start === 0 || !isB64UrlChar(lower.charCodeAt(start - 1)))) {
      // Walk right from `.eyj` across payload segment (>= 13 chars), then `.` + signature (>= 10 chars).
      let mid = pos + 1;
      let pSteps = 0;
      while (mid < lower.length && pSteps < 2060 && isB64UrlChar(lower.charCodeAt(mid))) {
        mid++;
        pSteps++;
      }
      if (pSteps >= 13 && mid < lower.length && lower.charCodeAt(mid) === 46) {
        let sigEnd = mid + 1;
        let sSteps = 0;
        while (sigEnd < lower.length && sSteps < 520 && isB64UrlChar(lower.charCodeAt(sigEnd))) {
          sigEnd++;
          sSteps++;
        }
        if (sSteps >= 10 && (sigEnd === lower.length || !isB64UrlChar(lower.charCodeAt(sigEnd)))) {
          return true;
        }
      }
    }
    pos += 4;
  }
  return false;
}

/** Structural high-risk secret patterns used by disclosure pre-checks. */
export const SECRET_PATTERNS: readonly RegExp[] = [
  PEM_PRIVATE_KEY_RE,
  KNOWN_SECRET_TOKEN_RE,
];

/** Linear-time check across all deterministic high-risk secret patterns + O(N) JWT & auth-header scan (`F50`). */
export function matchesSecretPattern(text: string): boolean {
  if (containsJwtSecret(text) || containsAuthHeaderSecret(text)) return true;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * Returns the last four characters of a secret masked with bullets, or `undefined` when the secret
 * is too short (< 16 characters) so short tokens or passwords are never over-exposed.
 */
export function maskSecretTail(secret?: string): string | undefined {
  return secret && secret.length >= 16 ? `••••${secret.slice(-4)}` : undefined;
}
