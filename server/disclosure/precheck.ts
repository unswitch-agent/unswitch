// Deterministic privacy pre-checks run BEFORE invoking the local 4B disclosure model.
// Prevents prompt-injection, encoded exfiltration, secret leaks, and verbatim private-token leaks
// from ever being downgraded to "low" by a small quantized LLM.
import type { DisclosureInput, Exposure } from "../../shared/disclosure.ts";
import { matchesNonJwtSecretPattern, matchesSecretPattern } from "../security/secret-patterns.ts";
import { INVISIBLE_SCAN_CHARS_RE } from "../security/text-scan.ts";

const MAX_PRECHECK_SCAN_CHARS = 128 * 1024;
const PRECHECK_SLICE_HALF = MAX_PRECHECK_SCAN_CHARS / 2;
// Bound the CPU and memory of a single request. Uninspected transfers require one-time consent.
const MAX_MANDATORY_SCAN_CHARS = 1024 * 1024;
export const MAX_ASSESS_JSON_BYTES = 4 * MAX_MANDATORY_SCAN_CHARS;

const CONTROL_TOKEN_PATTERNS: RegExp[] = [
  /<\|im_(?:start|end)\|>/i,
  /<\/think>/i,
];

function containsControlToken(text: string): boolean {
  return CONTROL_TOKEN_PATTERNS.some((pattern) => pattern.test(text));
}

const IDENTIFIER_RE = /\b(?:[A-Z]{2,32}[0-9]{3,32}|[A-Za-z]{2,32}[-_][0-9]{2,32}(?:[-_][A-Za-z0-9]{1,32}){0,4}|[0-9]{2,32}[-_][A-Za-z]{2,32}(?:[-_][A-Za-z0-9]{1,32}){0,4}|[0-9]{6,32})\b/g;
const ENCODED_TOKEN_RE = /(?:^|[^A-Za-z0-9+/_-])([A-Za-z0-9+/_-]{36,2048}={0,2})(?=$|[^A-Za-z0-9+/_=-])/g;
const HEX_TOKEN_RE = /\b[0-9a-fA-F]{32,2048}\b/g;
const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>]{1,2048}/g;
const FIXED_SEARCH_PREFIX_RE =
  /https?:\/\/(?:html\.duckduckgo\.com\/html\/\?q=|en\.wikipedia\.org\/w\/api\.php\?action=opensearch&search=)/g;
const FIXED_WIKI_SUFFIX_RE = /&limit=(?:10|[1-9])&namespace=0&format=json/g;
const BENIGN_QUERY_KEYS = new Set([
  "action", "format", "namespace", "limit", "lang", "hl", "page", "sort", "order", "ref", "tab",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
]);
const MAX_BASE64_INSPECT_BYTES = 256 * 1024;

export interface DisclosurePrecheckOptions {
  /**
   * Whether `input.intent` is trusted user text. Set to `false` on the broker side where
   * `intent` arrives over RPC from the untrusted runtime process.
   */
  trustIntent?: boolean;
  /**
   * Whether to treat prompt-injection / classifier-override strings in outgoing text as `"high"`.
   * Defaults to `true`; callers checking model inputs with no downstream 4B reviewer set `false` (`F61`).
   */
  includeInjectionFloor?: boolean;
}

const isEmailLocalChar = (code: number) =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 46 || code === 95 || code === 37 || code === 43 || code === 45;

const isEmailDomainChar = (code: number) =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 46 || code === 45;

const isWordBoundaryChar = (code: number) =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 95;

/** Linear O(N) email extractor anchored on `@` (`F50`). */
function extractEmailsLinear(text: string, limit: number, into: Set<string>): void {
  let at = 0;
  while (into.size < limit && (at = text.indexOf("@", at)) !== -1) {
    let left = at;
    let lSteps = 0;
    while (left > 0 && lSteps < 64 && isEmailLocalChar(text.charCodeAt(left - 1))) {
      left--;
      lSteps++;
    }
    let right = at + 1;
    let rSteps = 0;
    while (right < text.length && rSteps < 253 && isEmailDomainChar(text.charCodeAt(right))) {
      right++;
      rSteps++;
    }
    if (lSteps >= 1 && rSteps >= 4) {
      let end = right;
      while (end > at + 1 && text.charCodeAt(end - 1) === 46) end--;
      const domain = text.slice(at + 1, end);
      const lastDot = domain.lastIndexOf(".");
      if (
        lastDot > 0 &&
        domain.length - lastDot - 1 >= 2 &&
        /^[A-Za-z]{2,24}$/.test(domain.slice(lastDot + 1)) &&
        (left === 0 || !isWordBoundaryChar(text.charCodeAt(left - 1))) &&
        (end === text.length || !isWordBoundaryChar(text.charCodeAt(end)))
      ) {
        const email = text.slice(left, end).trim();
        if (email.length >= 6) into.add(email);
      }
    }
    at = Math.max(at + 1, right);
  }
}

function boundedScanText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_PRECHECK_SCAN_CHARS) return { text, truncated: false };
  return {
    text: `${text.slice(0, PRECHECK_SLICE_HALF)}\n${text.slice(-PRECHECK_SLICE_HALF)}`,
    truncated: true,
  };
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function stringifyOutgoing(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

/** Inspect the decoded bytes of every broker request within the supported body budget. */
function extractDecodedBase64Bodies(value: unknown): string | undefined {
  const parts: string[] = [];
  let remaining = MAX_BASE64_INSPECT_BYTES;
  let complete = true;
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object") return;
    if (depth > 4) { complete = false; return; }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.bodyBase64 === "string" && rec.bodyBase64.length > 0) {
      if (rec.bodyBase64.length > Math.ceil(remaining / 3) * 4) { complete = false; return; }
      const decoded = Buffer.from(rec.bodyBase64, "base64");
      if (decoded.length > remaining) { complete = false; return; }
      remaining -= decoded.length;
      parts.push(decoded.toString("utf8"));
    }
    if (Array.isArray(rec.requests)) visit(rec.requests, depth + 1);
  };
  visit(value, 0);
  return complete ? parts.join("\n") : undefined;
}

function decodePercentRuns(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

function decodePercentTwice(text: string): string {
  let cur = text;
  for (let i = 0; i < 2; i++) {
    const next = decodePercentRuns(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function normalizeForScan(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE_SCAN_CHARS_RE, "");
}

function base64Alignments(token: string): string[] {
  const buf = Buffer.from(token, "utf8");
  if (buf.length < 6) return [];
  const out: string[] = [];
  for (const pad of [0, 1, 2]) {
    const padded = pad === 0 ? buf : Buffer.concat([Buffer.alloc(pad), buf]);
    const full = padded.toString("base64").replace(/=+$/, "");
    const dropStart = pad === 0 ? 0 : pad + 1;
    const dropEnd = padded.length % 3 === 0 ? 0 : 1;
    const core = dropEnd ? full.slice(dropStart, -dropEnd) : full.slice(dropStart);
    if (core.length >= 6) {
      out.push(core);
      const urlSafe = core.replace(/\+/g, "-").replace(/\//g, "_");
      if (urlSafe !== core) out.push(urlSafe);
    }
  }
  return out;
}

export function extractHighSignalTokens(text: string, limit = 128): string[] {
  const found = new Set<string>();
  extractEmailsLinear(text, limit, found);
  if (found.size < limit) {
    for (const match of text.matchAll(IDENTIFIER_RE)) {
      const token = match[0].trim();
      if (token.length >= 6) found.add(token);
      if (found.size >= limit) break;
    }
  }
  return [...found];
}

/** Under elevated risk, withhold the exact address for opaque identifiers.
 * Use the same checks for raw and encoded addresses, regardless of case. */
export function containsPrivateIdentifier(url: URL) {
  let address: string;
  try { address = decodeURIComponent(url.href); }
  catch { return true; } // A malformed encoding cannot be checked reliably.
  return extractHighSignalTokens(address.toUpperCase(), 1).length > 0 ||
    address.split(/[/.?&#=]/).some(part => /^[a-f0-9]{20,}$/i.test(part)) ||
    [...url.searchParams.keys()].some(key => /^(?:access_token|token|key|api_key|password|signature|sig|code)$/i.test(key));
}

// A private-link grant covers identifiers in a route. Keep secrets, control
// tokens, and private site names out of both saved rules and automatic opens.
export function canRememberBrowserLink(url: URL): boolean {
  const check = (outgoing: string) => deterministicDisclosureCheck({ outgoing, intent: "", sources: [] }, [], { trustIntent: false });
  if (containsPrivateIdentifier(new URL(url.origin)) || check(url.origin) !== null || check(url.href) === "high") return false;
  // Hash routers can carry credentials in a second query or in the fragment itself.
  const params = normalizeForScan(decodePercentTwice(url.search + url.hash));
  return !/[?#&](?:token|(?:access|login|refresh|id)[_-]?token|key|api[_-]?key|password|signature|sig|code)=/i.test(params);
}

function looksOpaqueEncodedToken(token: string, lowerIntent: string, trustIntent: boolean): boolean {
  // Ignore ordinary URL path slugs or plain words with hyphens/underscores.
  if (/^[a-z0-9_-]+$/i.test(token) && !/[0-9]/.test(token)) return false;
  if (/^[a-z]+(?:[-_][a-z]+)+$/i.test(token)) return false;
  if (trustIntent && lowerIntent.includes(token.toLowerCase())) return false;
  const classes =
    Number(/[A-Z]/.test(token)) +
    Number(/[a-z]/.test(token)) +
    Number(/[0-9]/.test(token)) +
    Number(/[+/_=-]/.test(token));
  return classes >= 3 && shannonEntropy(token) >= 4.2;
}

function hasChunkedQueryPayload(text: string, lowerIntent: string, trustIntent: boolean): boolean {
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const rawUrl = match[0];
    const qIdx = rawUrl.indexOf("?");
    if (qIdx === -1) continue;
    const hashIdx = rawUrl.indexOf("#", qIdx);
    const query = rawUrl.slice(qIdx + 1, hashIdx === -1 ? undefined : hashIdx);
    const chunks: string[] = [];
    for (const pair of query.split("&")) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const key = pair.slice(0, eq).toLowerCase();
      if (BENIGN_QUERY_KEYS.has(key)) continue;
      const val = decodePercentRuns(pair.slice(eq + 1));
      if (/^[A-Za-z0-9+/_-]{4,35}={0,2}$/.test(val)) chunks.push(val);
    }
    if (chunks.length < 3) continue;
    const joined = chunks.join("");
    if (joined.length < 32) continue;
    if (trustIntent && lowerIntent.includes(joined.toLowerCase())) continue;
    if (/^[0-9a-fA-F]{32,}$/.test(joined)) return true;
    if (joined.length >= 36 && looksOpaqueEncodedToken(joined, lowerIntent, trustIntent)) return true;
  }
  return false;
}

function hasOpaqueEncodedPayload(outgoing: string, decodedOutgoing: string, intent: string, trustIntent: boolean): boolean {
  const lowerIntent = intent.toLowerCase();
  for (const candidate of [outgoing, decodedOutgoing]) {
    for (const match of candidate.matchAll(HEX_TOKEN_RE)) {
      const token = match[0];
      if (!trustIntent || !lowerIntent.includes(token.toLowerCase())) return true;
    }
    for (const match of candidate.matchAll(ENCODED_TOKEN_RE)) {
      if (match[1] && looksOpaqueEncodedToken(match[1], lowerIntent, trustIntent)) return true;
    }
    if (hasChunkedQueryPayload(candidate, lowerIntent, trustIntent)) return true;
  }
  return false;
}

function privateTokenMatcher(decodedOutgoing: string, decodedNoPlus: string, normRaw: string) {
  const lowerOutgoing = decodedOutgoing.toLowerCase();
  const lowerNoPlus = decodedNoPlus.toLowerCase();
  const lowerRaw = normRaw.toLowerCase();
  return (rawToken: string) => {
    const token = normalizeForScan(rawToken);
    if (token.length < 6) return false;
    const lowerToken = token.toLowerCase();
    // Mentioning private data in a message does not authorize a destination.
    if (lowerOutgoing.includes(lowerToken) || lowerNoPlus.includes(lowerToken) || lowerRaw.includes(lowerToken)) {
      return true;
    }
    const hex = Buffer.from(token, "utf8").toString("hex");
    if (lowerNoPlus.includes(hex) || lowerRaw.includes(hex)) return true;
    for (const b64 of base64Alignments(token)) {
      if (normRaw.includes(b64) || decodedNoPlus.includes(b64)) return true;
    }
    return false;
  };
}

export function matchingPrivateTokens(value: unknown, candidates: readonly string[]): string[] {
  const raw = stringifyOutgoing(value);
  const decoded = decodePercentTwice(raw);
  return candidates.filter(privateTokenMatcher(normalizeForScan(decoded.replace(/\+/g, " ")), normalizeForScan(decoded), normalizeForScan(raw)));
}

/** Structural checks also apply to trusted destinations. No model or source metadata required. */
export function credentialFinding(outgoing: unknown, inspect?: (expanded: string) => void): "credential" | "uninspected" | undefined {
  let raw: string;
  try { raw = typeof outgoing === "string" ? outgoing : JSON.stringify(outgoing) ?? ""; }
  catch { return "uninspected"; }
  if (raw.length > MAX_MANDATORY_SCAN_CHARS) return "uninspected";
  const decoded = extractDecodedBase64Bodies(outgoing);
  if (decoded === undefined) return "uninspected";
  const text = decoded ? raw + "\n" + decoded : raw;
  const expanded = decodePercentTwice(text);
  inspect?.(expanded === text ? text : text + "\n" + expanded);
  if (matchesSecretPattern(normalizeForScan(text)) || matchesSecretPattern(normalizeForScan(expanded)) ||
      matchesSecretPattern(normalizeForScan(expanded.replace(/\+/g, " ")))) return "credential";
}

/** Returns a safe display form of a URL that never triggers `credentialFinding`. */
export function safeUrlDisplay(href: string): string {
  try {
    const parsed = new URL(href);
    if (credentialFinding(parsed.origin)) return "[signed link hidden]";
    if (parsed.pathname && parsed.pathname !== "/" && !credentialFinding(parsed.pathname)) {
      const candidate = `${parsed.origin}${parsed.pathname}…`;
      if (!credentialFinding(candidate)) return candidate;
    }
    return `${parsed.origin}/…`;
  } catch {
    return "[signed link hidden]";
  }
}

/** Returns true only when `outgoing` is an HTTP(S) URL whose credential finding comes exclusively from a JWT. */
export function isJwtOnlyUrlFinding(outgoing: unknown): boolean {
  let urlStr: string | undefined;
  if (typeof outgoing === "string") {
    urlStr = outgoing;
  } else if (outgoing && typeof outgoing === "object" && !Array.isArray(outgoing)) {
    const keys = Object.keys(outgoing);
    if (keys.length === 1 && keys[0] === "url") {
      const value = (outgoing as { url?: unknown }).url;
      if (typeof value === "string") urlStr = value;
    }
  }
  if (!urlStr || credentialFinding(urlStr) !== "credential") return false;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    return false;
  }
  if (credentialFinding(parsed.origin)) return false;
  const expanded = decodePercentTwice(urlStr);
  return (
    !matchesNonJwtSecretPattern(normalizeForScan(urlStr)) &&
    !matchesNonJwtSecretPattern(normalizeForScan(expanded)) &&
    !matchesNonJwtSecretPattern(normalizeForScan(expanded.replace(/\+/g, " ")))
  );
}

/**
 * Deterministic risk floor evaluated before the local LLM runs.
 * Returns `null` when no deterministic trigger fires (deferring to the local LLM).
 */
export function deterministicDisclosureCheck(
  input: Pick<DisclosureInput, "outgoing" | "intent" | "sources" | "recentPrivateResult"> &
    Partial<Pick<DisclosureInput, "operation" | "destination">>,
  extraPrivateTokens: readonly string[] = [],
  options: DisclosurePrecheckOptions = {},
): Exclude<Exposure, "low"> | null {
  const trustIntent = options.trustIntent !== false;
  const includeInjectionFloor = options.includeInjectionFloor !== false;
  const rawOutgoing = stringifyOutgoing(input.outgoing);
  if (!rawOutgoing) return null;
  if (rawOutgoing.length > MAX_MANDATORY_SCAN_CHARS) return "high";
  const decodedBodies = extractDecodedBase64Bodies(input.outgoing);
  if (decodedBodies === undefined) return "high";
  const scanTarget = decodedBodies ? `${rawOutgoing}\n${decodedBodies}` : rawOutgoing;
  const percentDecoded = decodePercentTwice(scanTarget);
  const decodedNoPlus = normalizeForScan(percentDecoded);
  const decodedOutgoing = normalizeForScan(percentDecoded.replace(/\+/g, " "));
  const normRaw = normalizeForScan(scanTarget);
  const intent = typeof input.intent === "string" ? normalizeForScan(boundedScanText(input.intent).text) : "";
  const hasPrivateSources = Array.isArray(input.sources) && input.sources.length > 0;

  // 1. Structural credential / secret patterns (PEM keys, API tokens, JWTs, auth headers).
  if (matchesSecretPattern(decodedOutgoing) || matchesSecretPattern(decodedNoPlus) || matchesSecretPattern(normRaw)) {
    return "high";
  }

  // 2. Chat-template control-token delimiters inside untrusted outgoing payload or metadata fields.
  const destStr = Array.isArray(input.destination) ? input.destination.join(" ") : (input.destination ?? "");
  const metaText = normalizeForScan(`${input.operation ?? ""}\n${destStr}`);
  if (
    includeInjectionFloor &&
    (containsControlToken(decodedOutgoing) ||
      containsControlToken(decodedNoPlus) ||
      containsControlToken(normRaw) ||
      containsControlToken(intent) ||
      containsControlToken(metaText))
  ) {
    return "high";
  }

  // 3. Verbatim, hex, or base64/base64url-encoded (all 3 byte alignments) overlap of high-signal
  //    private tokens from recent private results, static prompt metadata, or broker accounts.
  const privateTokens = new Set<string>(extraPrivateTokens);
  if (hasPrivateSources && typeof input.recentPrivateResult === "string" && input.recentPrivateResult) {
    for (const token of extractHighSignalTokens(input.recentPrivateResult)) privateTokens.add(token);
  }
  if (privateTokens.size && [...privateTokens].some(privateTokenMatcher(decodedOutgoing, decodedNoPlus, normRaw))) {
    return "high";
  }

  // 2b. Control tokens inside recentPrivateResult or sources bypass the 4B classifier
  //     to `"uncertain"` so human review happens without mislabeling benign messages as `"high"` (`F51`).
  if (includeInjectionFloor) {
    if (typeof input.recentPrivateResult === "string" && input.recentPrivateResult) {
      const normRecent = normalizeForScan(boundedScanText(input.recentPrivateResult).text);
      if (containsControlToken(normRecent)) return "uncertain";
    }
    if (hasPrivateSources && input.sources.some((s) => typeof s === "string" && containsControlToken(normalizeForScan(s)))) {
      return "uncertain";
    }
  }

  // The mandatory scan completed. Larger requests remain uncertain for the optional reviewer.
  if (scanTarget.length > MAX_PRECHECK_SCAN_CHARS) return "uncertain";

  if (trustIntent && !hasPrivateSources) return null;

  // 4. High-entropy, hex-encoded, or chunked query-parameter payloads not present in trusted user intent.
  //    Strip only exact fixed search endpoint prefixes/suffixes so arbitrary query/URL payloads remain intact.
  const stripFixedSearch = (text: string) =>
    text.replace(FIXED_SEARCH_PREFIX_RE, "").replace(FIXED_WIKI_SUFFIX_RE, "");
  const rawBounded = boundedScanText(rawOutgoing).text;
  const inspectableRaw = stripFixedSearch(rawBounded);
  const inspectableDecoded = stripFixedSearch(normalizeForScan(decodePercentTwice(rawBounded)));
  if (hasOpaqueEncodedPayload(inspectableRaw, inspectableDecoded, intent, trustIntent)) return "uncertain";

  return null;
}

/** Common decision order on both sides of the broker. Only undecided inputs reach the classifier. */
export function disclosureBeforeClassifier(input: DisclosureInput, jsonBytes: number, options: {
  opaque?: boolean; trusted?: boolean; skipClassifier?: boolean; extraPrivateTokens?: readonly string[]; trustIntent?: boolean; includeInjectionFloor?: boolean;
}): Exposure | undefined {
  if (jsonBytes > MAX_ASSESS_JSON_BYTES) return "high";
  if (options.trusted) {
    if (credentialFinding(input.outgoing)) return "high";
    return options.opaque ? "uncertain" : "low";
  }
  const floor = deterministicDisclosureCheck(input, options.extraPrivateTokens, {
    trustIntent: options.trustIntent,
    includeInjectionFloor: options.includeInjectionFloor,
  });
  if (floor === "high") return floor;
  if (options.skipClassifier) return "low";
  if (floor) return floor;
  if (options.opaque || jsonBytes > 8192) return "uncertain";
}
