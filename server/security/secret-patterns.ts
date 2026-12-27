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
  /\b(?:bot)?[0-9]{5,16}:[a-zA-Z0-9_-]{8,128}|\b(?:sk-(?:proj-|ant-)?|sk_(?:live|test)_|rk_(?:live|test)_|sk_[0-9a-f]{16,64}|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|xapp-|AIza|(?:AKIA|ASIA)[0-9A-Z]{16})[A-Za-z0-9_-]{0,256}\b/g;

export const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/i;
const AUTH_CANDIDATE_RE = /\b(Bearer|Basic)[ \t]{1,8}([A-Za-z0-9._~+/=-]{8,512})(?=$|[\s,;'"`<>)\]}\\])/gi;
const AUTH_HEADER_PREFIX_RE = /(?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?$/i;
const PLAIN_ALPHA_WORD_RE = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/;
const STANDARD_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PRINTABLE_BASIC_CREDS_RE = /^[\x21-\x7e]{1,128}:[\x20-\x7e]{0,256}$/;
const UNICODE_BASIC_CREDS_RE = /^[^\p{C}\ufffd]{1,128}:[^\p{C}\ufffd]{0,256}$/u;

const PLAIN_WORD_RE = /^(?:[A-Z]?[a-z]{1,24}(?:[A-Z]{1,4}[a-z]{0,24}){0,2}|[A-Z]{1,16}|[A-Za-z][0-9]{1,3}[A-Za-z]?|[0-9]{1,4})$/;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HEX_ID_RE = /^[0-9a-f]{32}$/;
const SECRET_FIELD_PREFIX_RE =
  /(?:(?:api|secret|access|auth|private|master)[ _-]?key|token|secret|passw(?:or)?d|pwd|credentials?|authorization)["'\\]*\s*[:=]\s*["'\\]*$/i;

/** Several words joined by a separator, like `Consulting/Advisory`. Issued secrets are random and never read this way. */
function readsAsWords(value: string, separator: RegExp, word: RegExp, longWords: number): boolean {
  if (value.length > 120) return false;
  const parts = value.split(separator);
  return parts.length >= 2 && parts.every(part => word.test(part)) &&
    parts.filter(part => /[a-z]{3}/.test(part)).length >= longWords;
}

const KEY_ISSUER_RE = /^sk-(?:proj-|ant-(?:api[0-9]{2}-)?|or-(?:v1-)?)?/;
const X_RUN_RE = /^.{0,16}?x[x_-]{7,}$/i;
/** Only the public header of a JWT, or only the start of a key. */
const CUT_SHORT_RE = /^(?:eyJ[A-Za-z0-9_-]{0,64}|(?:sk|rk|pk|gh[pousr])[-_][A-Za-z0-9_-]{0,12})\.{3}$/;
const KEY_VARIABLE_RE = /^(?:[A-Z]{1,24}_){1,6}(?:KEY|TOKEN|SECRET|CREDENTIALS|HERE)$/;
/** `your-…` and `…-here`, with a name for a key, tell the reader to put one there. */
const FILL_IN_RE = /^(?=.*(?:key|token|secret|credential|jwt))(?:(?:(?:insert|enter|paste|replace(?:[-_]with)?)[-_])?your|.*[-_.]here$)/i;
/** Only names for a key. Words a person might pick for a real one, such as `my`, `secret` or `test`, are left out. */
const KEY_NAME_WORD_RE =
  /^(?:the|api|app|access|auth|oauth|bearer|jwt|id|refresh|key|token|credentials?|value|example|placeholder|authentication|authorization|scheme)$/i;

/** What documentation prints where a key would go, like `YOUR_API_KEY`. One word outside these forms makes it a secret again. */
function isPlaceholder(token: string): boolean {
  if (token.length > 120) return false;
  if (X_RUN_RE.test(token) || CUT_SHORT_RE.test(token)) return true;
  const value = token.replace(KEY_ISSUER_RE, "");
  if (KEY_VARIABLE_RE.test(value)) return true;
  const words = value.split(/[-_.]|(?<=[a-z])(?=[A-Z0-9])/).filter(Boolean);
  return words.length > 0 && words.every(word => (FILL_IN_RE.test(value) ? /^[a-z]{1,24}$/i : KEY_NAME_WORD_RE).test(word));
}

/** Checks Bearer and Basic credentials while ignoring ordinary English prose after "basic" or "bearer". */
export function containsAuthHeaderSecret(text: string): boolean {
  AUTH_CANDIDATE_RE.lastIndex = 0;
  for (const match of text.matchAll(AUTH_CANDIDATE_RE)) {
    const scheme = (match[1] ?? "").toLowerCase();
    const token = match[2];
    if (!token || isPlaceholder(token)) continue;
    const index = match.index ?? 0;
    const prefix = text.slice(Math.max(0, index - 40), index);
    const hasAuthHeader = AUTH_HEADER_PREFIX_RE.test(prefix);
    if (scheme === "bearer") {
      if (hasAuthHeader) return true;
      // An OAuth challenge, like `Bearer resource_metadata="https://…"`, names a parameter here.
      if (/^[a-z]+(?:_[a-z]+)*=$/.test(token) && /["'\\]/.test(text.charAt(index + match[0].length))) continue;
      if (token.length >= 16 && !PLAIN_ALPHA_WORD_RE.test(token) && !readsAsWords(token, /\//, PLAIN_WORD_RE, 2)) return true;
      continue;
    }
    if (hasAuthHeader) return true;
    if (!STANDARD_B64_RE.test(token) || token.length % 4 === 1) continue;
    if (token.includes("=") && token.length % 4 !== 0) continue;
    const padded = token.includes("=") ? token : token + "=".repeat((4 - (token.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    if (PRINTABLE_BASIC_CREDS_RE.test(decoded) || UNICODE_BASIC_CREDS_RE.test(decoded)) return true;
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

const KNOWN_SECRET_TOKENS_RE = new RegExp(KNOWN_SECRET_TOKEN_RE.source, "g");

/**
 * Two of the token shapes also fit ordinary web content: `sk-` starts page addresses and style names, and
 * a number with a colon starts form addresses. Skip those only when the rest is words (or a UUID after the
 * number) and no secret field name comes right before it.
 */
function containsKnownSecretToken(text: string): boolean {
  for (const match of text.matchAll(KNOWN_SECRET_TOKENS_RE)) {
    if (isPlaceholder(match[0])) continue;
    const shape = /^(?:sk-(?!proj-|ant-)|([0-9]+):)(.+)$/.exec(match[0]);
    const value = shape?.[2];
    const ordinary = value !== undefined &&
      (readsAsWords(value, /[-_]/, PLAIN_WORD_RE, 2) ||
        (shape?.[1] !== undefined && (UUID_RE.test(value) || HEX_ID_RE.test(value))));
    if (!ordinary || SECRET_FIELD_PREFIX_RE.test(text.slice(Math.max(0, match.index - 48), match.index))) return true;
  }
  return false;
}

/** Any number of backslashes, because JSON inside a JSON string escapes its line breaks again. */
const JSON_ESCAPE_RE = /(?<!\\)\\+(?:u([0-9a-fA-F]{4})|([nrtbf"'/]))/g;

/**
 * Requests are scanned as JSON, where a line break is a backslash and an `n`. That letter hides a key at the
 * start of a line, and the backslash hides the end of a login header.
 */
function withoutJsonEscapes(text: string): string {
  return text.replace(JSON_ESCAPE_RE, (_match, hex: string | undefined, char = "") =>
    hex ? String.fromCharCode(Number.parseInt(hex, 16)) : /["'/]/.test(char) ? char : "\n");
}

/** Checks all deterministic non-JWT high-risk secret patterns (auth headers, PEM keys, API/bot tokens). */
export function matchesNonJwtSecretPattern(text: string): boolean {
  const found = (value: string) => containsAuthHeaderSecret(value) ||
    PEM_PRIVATE_KEY_RE.test(value) || containsKnownSecretToken(value);
  return found(text) || (text.includes("\\") && found(withoutJsonEscapes(text)));
}

/** Linear-time check across all deterministic high-risk secret patterns + O(N) JWT & auth-header scan (`F50`). */
export function matchesSecretPattern(text: string): boolean {
  const found = (value: string) => containsJwtSecret(value) || containsAuthHeaderSecret(value) ||
    PEM_PRIVATE_KEY_RE.test(value) || containsKnownSecretToken(value);
  return found(text) || (text.includes("\\") && found(withoutJsonEscapes(text)));
}

/**
 * Returns the last four characters of a secret masked with bullets, or `undefined` when the secret
 * is too short (< 16 characters) so short tokens or passwords are never over-exposed.
 */
export function maskSecretTail(secret?: string): string | undefined {
  return secret && secret.length >= 16 ? `••••${secret.slice(-4)}` : undefined;
}
