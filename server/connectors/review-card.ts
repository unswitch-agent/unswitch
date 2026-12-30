import { SUPPORTED_LOCALES } from "../../shared/brand.ts";
import { message, translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { domainToASCII, domainToUnicode } from "node:url";
// Shared approval review-card builders for external tool connectors (Composio, direct mail, and custom MCP).
// Keeps field prioritization, nested critical-field extraction, multi-body rendering, and truncation
// notices identical across all connectors so nothing sensitive (recipients, attachments, permissions,
// nested BCCs, or HTML payloads) is ever hidden.

import type { ActionKind, SourceId } from "../../shared/types.ts";
import type { ApprovalRequest, ReadDisclosureRequest } from "../core/tools.ts";

/** Who receives something, what is attached/exposed, or what executes: always shown in full. */
const CRITICAL_EXACT = new Set([
  "to",
  "cc",
  "bcc",
  "from",
  "sender",
  "reply_to",
  "replyto",
  "in_reply_to",
  "inreplyto",
  "subject",
  "recipient",
  "recipients",
  "attendee",
  "attendees",
  "guest",
  "guests",
  "invitee",
  "invitees",
  "attachment",
  "attachments",
  "files",
  "file_id",
  "file_ids",
  "file_path",
  "filepath",
  "emails",
  "email",
  "email_address",
  "user_id",
  "users",
  "members",
  "channel",
  "channels",
  "channel_id",
  "chat_id",
  "thread_ts",
  "role",
  "permission",
  "permissions",
  "visibility",
  "public",
  "access_level",
  "scope",
  "webhook",
  "webhooks",
  "target",
  "destination",
  "headers",
  "command",
  "cmd",
  "script",
  "sql",
  "amount",
  "account",
  "type",
  "path",
  "url",
  "link",
  "anyone",
  "domain",
]);

const CRITICAL_PATTERN =
  /(?:^|_)(?:to|cc|bcc|recipient|recipients|email|emails|attendee|attendees|guest|guests|invitee|invitees|attachment|attachments|webhook|permission|permissions|visibility|headers|command|script|amount|account|channel|destination|target|path|url|link)(?:s|_id|_ids|_address|_list)?$/i;

/**
 * Words that mark a field as one the person must see whole, wherever they sit in the key and
 * however it is written: "toRecipients", "bcc_emails", "forwardingEmail", "share_with".
 */
const CRITICAL_WORDS = new Set([
  "to", "cc", "bcc", "recipient", "recipients", "email", "emails", "attendee", "attendees", "guest", "guests", "invitee", "invitees",
  "participant", "participants", "attachment", "attachments", "webhook", "webhooks", "permission", "permissions", "visibility",
  "header", "headers", "command", "script", "amount", "account", "channel", "channels", "destination", "target", "path", "url", "link",
  "phone", "with", "forward", "forwarding", "blocks",
  "member", "members", "collaborator", "collaborators", "assignee", "grantee", "public", "anyone", "acl", "sharing",
  "callback", "host", "uri", "file", "code", "sql", "args", "delegate", "rule", "role", "mime",
]);

/** The words of a key, whether it is written snake_case, kebab-case, camelCase or PascalCase. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const snakeKey = (key: string): string => keyWords(key).join("_");

function isCriticalKey(key: string): boolean {
  const words = keyWords(key);
  const snake = words.join("_");
  return CRITICAL_EXACT.has(key.toLowerCase()) || CRITICAL_EXACT.has(snake) || CRITICAL_PATTERN.test(snake) || words.some((w) => CRITICAL_WORDS.has(w) || (w.endsWith("s") && CRITICAL_WORDS.has(w.slice(0, -1))));
}

const isBodyKey = (key: string): boolean => BODY_KEYS.has(key.toLowerCase()) || BODY_KEYS.has(snakeKey(key));

/** Characters that change how text is displayed without showing up themselves: direction overrides, zero-width marks, line/paragraph separators, bare CR, other controls. */
export const INVISIBLE = /(?:\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|\p{Default_Ignorable_Code_Point})/gu;

/** Common non-TLD file extensions that should not cause single-script non-ASCII filenames (e.g. `Отчет.pdf`) to be hidden as mixed-script domains. */
const NON_TLD_FILE_EXTS = new Set([
  "pdf", "docx", "xlsx", "pptx", "txt", "csv", "canvas", "png", "jpg", "jpeg", "gif", "webp", "heic", "avif",
  "json", "yaml", "yml", "xml", "html", "htm", "css", "js", "ts", "mjs", "cjs", "rb", "go",
  "swift", "java", "cpp", "sql", "log", "tmp", "bak", "tar", "gz", "svg", "mp3", "mp4", "wav", "dmg", "pkg", "exe",
]);

/** Makes such characters visible on a review card, so what the person reads is what they approve. Strictly idempotent. */
export function showInvisible(text: string): string {
  const marked = text
    // Collapse floods of 4+ consecutive blank lines (horizontal whitespace only, never matching \n inside the class).
    .replace(/(?:\r?\n(?:[^\S\r\n]|\u2800|\u3164|\u115f|\u1160)*){4,}/gu, run => `\n⟨${run.split("\n").length - 1} line breaks⟩\n`)
    .replace(/[\p{L}\p{M}\p{N}.。．｡-]+/gu, (original, offset: number, whole: string) => {
      // Preserve leading/trailing punctuation dots so ordinary prose ("Olá, João.", "Ação...", "你好。")
      // is never flagged as an internationalized domain name.
      const lead = original.match(/^[.。．｡]+/)?.[0] ?? "";
      const trail = original.slice(lead.length).match(/[.。．｡]+$/)?.[0] ?? "";
      const core = original.slice(lead.length, original.length - trail.length);
      if (!core || !/[.。．｡]/.test(core)) return original;
      const hasNonAsciiDot = /[。．｡]/.test(core);
      const domain = core.replace(/[。．｡]/g, ".");
      const rawLabels = domain.split(".");
      if (rawLabels.length < 2 || rawLabels.some((label) => !label)) return original;
      const hasPunycode = rawLabels.some((label) => /^xn--/i.test(label));
      if (!hasNonAsciiDot && !hasPunycode && !/[^\x00-\x7f]/.test(domain)) return original;

      // Avoid re-annotating domains already formatted by an earlier pass of showInvisible().
      const before = whole.slice(Math.max(0, offset - 32), offset + lead.length);
      const after = whole.slice(offset + original.length - trail.length);
      if ((before.endsWith("⟨mixed-script domain: ") || before.endsWith("⟨invalid non-ASCII domain: ")) && after.startsWith("⟩")) {
        return original;
      }

      const unicodeDomain = domainToUnicode(domain);
      const unicodeLabels = unicodeDomain.split(".");
      const scriptPatterns = [/\p{Script=Latin}/u, /\p{Script=Greek}/u, /\p{Script=Cyrillic}/u, /\p{Script=Armenian}/u, /\p{Script=Cherokee}/u];
      const isIntraMixed = (label: string) =>
        scriptPatterns.filter((pattern) => pattern.test(label)).length > 1 ||
        (/\p{Script=Latin}/u.test(label) && /[\u0250-\u02af\u{1d400}-\u{1d7ff}]/u.test(label));
      const intraMixed = rawLabels.some(isIntraMixed) || unicodeLabels.some(isIntraMixed);
      const hasLatinLabel = rawLabels.some((label) => /\p{Script=Latin}/u.test(label)) || unicodeLabels.some((label) => /\p{Script=Latin}/u.test(label));
      const hasConfusableLabel = [...rawLabels, ...unicodeLabels].some((label) =>
        /\p{Script=Cyrillic}|\p{Script=Greek}|\p{Script=Armenian}|\p{Script=Cherokee}|[\u0250-\u02af\u{1d400}-\u{1d7ff}]/u.test(label));

      // Leave ordinary CJK prose separated by an ideographic period ("こんにちは。世界") untouched
      // when there is no Latin/ASCII/punycode label or confusable script.
      if (hasNonAsciiDot && !hasLatinLabel && !hasPunycode && !hasConfusableLabel && !/[a-zA-Z0-9]/.test(domain)) {
        return original;
      }
      // Leave single-script non-ASCII filenames with non-TLD extensions ("Отчет.pdf") visible as written.
      if (rawLabels.length === 2 && !hasNonAsciiDot && !hasPunycode && !intraMixed && NON_TLD_FILE_EXTS.has((rawLabels[1] ?? "").toLowerCase())) {
        return original;
      }

      const ascii = domainToASCII(domain);
      if (!ascii) return `${lead}⟨invalid non-ASCII domain: ${core}⟩${trail}`;
      if (intraMixed || (hasLatinLabel && hasConfusableLabel)) {
        return `${lead}⟨mixed-script domain: ${ascii}⟩${trail}`;
      }
      // Idempotency: if this token is already paired with its punycode/unicode annotation, keep as-is
      // regardless of original capitalization or fullwidth dot separators.
      const counterpart = hasPunycode ? unicodeDomain : ascii;
      const norm = (s: string) => s.normalize("NFC").replace(/[。．｡]/g, ".").toLowerCase();
      if (norm(after).startsWith(` ⟨${norm(counterpart)}⟩`)) return original;
      if (after.startsWith("⟩") && norm(whole.slice(0, offset + lead.length)).endsWith(`${norm(counterpart)} ⟨`)) return original;
      if (hasPunycode) {
        return unicodeDomain.toLowerCase() !== domain.toLowerCase() ? `${lead}${core} ⟨${unicodeDomain}⟩${trail}` : original;
      }
      return hasNonAsciiDot || ascii !== domain.toLowerCase() ? `${lead}${core} ⟨${ascii}⟩${trail}` : original;
    })
    .replace(/[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u2800\u3000]{8,}/gu, (run, offset: number, whole: string) => {
      // Preserve normal pretty-printed JSON / code leading indentation (pure ASCII spaces at line start under 24 chars).
      const atLineStart = offset === 0 || whole[offset - 1] === "\n";
      if (atLineStart && /^ +$/.test(run) && run.length < 24) return run;
      return `⟨${run.length} blanks⟩`;
    });
  return marked.replace(INVISIBLE, (ch) => `⟨U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

export function reviewLabel(text: string): string {
  const visible = showInvisible(text).replace(/[\r\n\t]/g, ch => `⟨U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
  return visible.length > 80 ? visible.slice(0, 79) + "…" : visible;
}

// Keep provider-supplied argument names distinct from trusted labels in every shipped locale.
const reviewLabels = new Set(SUPPORTED_LOCALES.flatMap(({ code }) => {
  const t = translator(code);
  return [
    t("disclosure.check"), t("schedule.privacy"), t("schedule.address"), t("label.includes"), t("label.tool"),
    t("connector.review.action"), t("connector.review.account"), t("connector.review.why"),
    t("connector.review.note"), t("connector.review.more"), t("connector.review.audience"),
    t("connector.review.sensitive"), t("connector.review.destination"), t("connector.mcp.reference"),
    t("connector.batch.also"), t("connector.batch.allowed"), t("connector.batch.unverified"),
    t("connector.calendar.event"), t("connector.calendar.when"),
  ].map(label => label.toLowerCase());
}));

function argumentLabel(key: string) {
  const visible = reviewLabel(humanise(key));
  const reserved = /^(?:action|account|why asking|note|more|step(?: \d+)?|also|already allowed|unverified operation|privacy check|privacy|destination|tool|includes|who can see this|approved address|address in task instructions|ação|conta|motivo|nota|mais|etapa(?: \d+)?|verificação de privacidade|privacidade|destino|ferramenta|inclui|quem pode ver|endereço aprovado|endereço nas instruções da tarefa|compte|remarque|plus|étape(?: \d+)?|confidentialité|destination|outil|inclut|qui peut voir|konto|grund|hinweis|notiz|mehr|schritt(?: \d+)?|datenschutz|ziel|werkzeug|enthält|wer das sehen kann|azione|account|motivo|altro|passaggio(?: \d+)?|privacy|destinazione|strumento|include|chi può vedere|aktion|acción|cuenta|más|paso(?: \d+)?|privacidad|herramienta|incluye|quién puede ver(?:lo)?)$/iu;
  const label = reserved.test(visible.trim()) || reviewLabels.has(visible.trim().toLowerCase()) ? `Argument · ${visible}` : visible;
  return label.length > 80 ? label.slice(0, 79) + "…" : label;
}

const FIRST = [
  "to",
  "recipient",
  "recipient_email",
  "recipients",
  "cc",
  "bcc",
  "reply_to",
  "in_reply_to",
  "from",
  "sender",
  "subject",
  "channel",
  "channel_id",
  "chat_id",
  "title",
  "summary",
  "name",
  "start",
  "start_time",
  "start_datetime",
  "end",
  "attendees",
  "attachments",
  "email",
  "file_id",
  "file_path",
  "role",
  "visibility",
  "url",
  "command",
  "amount",
];

const BODY_KEYS = new Set([
  "body",
  "message",
  "text",
  "content",
  "html",
  "body_html",
  "htmlbody",
  "html_body",
  "markdown",
  "description",
  "message_body",
  "raw_html",
  "raw",
  "mime",
  "mime_content",
]);

const FIELD_CHARS = 600;
const MAX_VISIBLE_FIELDS = 16;
export const BODY_CHARS = 20_000;

export function humanise(slug: string): string {
  const words = slug.replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const plainValue = (v: unknown): string =>
  typeof v === "string"
    ? v
    : Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")
      ? v.join(", ")
      : JSON.stringify(v) ?? String(v);

export const cut = (text: string, max: number, locale?: string): string =>
  text.length > max ? text.slice(0, max) + " … " + message(locale, "connector.review.moreText", { count: text.length - max }) : text;

/**
 * Recursively surfaces critical fields nested inside sub-objects or arrays (for example
 * `message.bcc`, `recipients[0].email`, or `options.headers`) so they are never hidden behind
 * outer JSON truncation.
 */
function extractNestedCritical(
  node: unknown,
  prefix: string,
  out: { label: string; value: string; source?: "server" | "argument" }[],
  state: { truncated: boolean },
  depth = 0,
): void {
  if (node == null || typeof node !== "object") return;
  if (depth > 5 || out.length >= 24) {
    state.truncated = true;
    return;
  }
  if (Array.isArray(node)) {
    if (node.length > 20) state.truncated = true;
    for (let i = 0; i < Math.min(node.length, 20); i++) {
      extractNestedCritical(node[i], `${prefix}[${i}]`, out, state, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (v === null || v === undefined || v === "") continue;
    const pathLabel = prefix ? `${prefix}.${k}` : k;
    if (isCriticalKey(k)) {
      if (out.length >= 24) {
        state.truncated = true;
        return;
      }
      out.push({ label: argumentLabel(pathLabel), value: plainValue(v), source: "argument" });
      continue;
    }
    if (typeof v === "object") {
      extractNestedCritical(v, pathLabel, out, state, depth + 1);
    }
  }
}

/**
 * Formats tool arguments into review card fields. Nothing is dropped silently: critical fields
 * (including nested recipients, attachments, permissions, headers, commands) are always shown
 * whole, ALL body-like fields (`text`, `html`, `body`, etc.) are surfaced so content cannot hide
 * in an alternate body field, and `partial` warns the user to open the full request and alerts voice mode.
 */
export function fieldsFor(args: Record<string, unknown>, allFields = false, locale?: string): {
  fields: { label: string; value: string; source?: "server" | "argument" }[];
  body?: string;
  partial: boolean;
} {
  const entries = Object.entries(args).filter(([, v]) => allFields || (v !== null && v !== undefined && v !== ""));
  const bodyEntries = entries.filter(([k, v]) => isBodyKey(k) && typeof v === "string");
  const bodyKeySet = new Set(bodyEntries.map(([k]) => k));

  const order = (key: string) => (isCriticalKey(key) ? 0 : 100) + (FIRST.indexOf(snakeKey(key)) + 1 || 99);
  const rest = entries.filter(([k]) => !bodyKeySet.has(k)).sort(([a], [b]) => order(a) - order(b));
  const critical = rest.filter(([k]) => isCriticalKey(k));
  const other = rest.filter(([k]) => !isCriticalKey(k));

  const nestedCritical: { label: string; value: string; source?: "server" | "argument" }[] = [];
  const nestedState = { truncated: false };
  for (const [k, v] of other) {
    if (v && typeof v === "object") extractNestedCritical(v, k, nestedCritical, nestedState);
  }

  const remainingSlots = Math.max(0, MAX_VISIBLE_FIELDS - critical.length - nestedCritical.length);
  const shownOther = allFields ? other : other.slice(0, remainingSlots);
  const fields: { label: string; value: string; source?: "server" | "argument" }[] = [
    ...critical.map(([k, v]) => ({ label: argumentLabel(k), value: plainValue(v), source: "argument" as const })),
    ...nestedCritical,
    ...shownOther.map(([k, v]) => ({ label: argumentLabel(k), value: allFields ? plainValue(v) : cut(plainValue(v), FIELD_CHARS, locale), source: "argument" as const })),
  ];

  const hidden = other.length - shownOther.length;
  if (hidden > 0) {
    fields.push({ label: message(locale, "connector.review.more"), value: message(locale, "connector.review.moreSettings", { count: hidden }), source: "server" });
  }
  if (nestedState.truncated) {
    fields.push({ label: message(locale, "connector.review.note"), value: message(locale, "connector.review.truncated"), source: "server" });
  }

  let body: string | undefined;
  const firstBody = bodyEntries[0];
  if (bodyEntries.length === 1 && firstBody) {
    body = String(firstBody[1]);
  } else if (bodyEntries.length > 1) {
    body = bodyEntries.map(([k, v]) => `[${argumentLabel(k)}]\n${String(v)}`).join("\n\n");
  }

  const partial =
    hidden > 0 ||
    nestedState.truncated ||
    shownOther.some(([, v]) => plainValue(v).length > FIELD_CHARS) ||
    (body?.length ?? 0) > BODY_CHARS;

  return {
    fields: fields.map((f) => ({ label: f.label, value: showInvisible(f.value) })),
    body: body === undefined ? undefined : showInvisible(cut(body, BODY_CHARS, locale)),
    partial,
  };
}

/**
 * Only the fields a person must see to know what an action does and to whom: recipients,
 * attachments, permissions, commands and the like, including ones nested inside other values.
 * Never shortened. Used where several actions share one card and there is no room for every
 * setting of each, so that who receives something is still on the card and not only in the raw text below.
 */
export function criticalFieldsFor(args: Record<string, unknown>, locale?: string): { label: string; value: string }[] {
  const entries = Object.entries(args).filter(([, v]) => v !== null && v !== undefined && v !== "");
  const out: { label: string; value: string }[] = [];
  const nestedState = { truncated: false };
  for (const [k, v] of entries) {
    if (isCriticalKey(k)) out.push({ label: argumentLabel(k), value: plainValue(v) });
    else if (v && typeof v === "object" && !(isBodyKey(k) && typeof v === "string")) extractNestedCritical(v, k, out, nestedState);
  }
  if (nestedState.truncated) {
    out.push({ label: message(locale, "connector.review.note"), value: message(locale, "connector.review.truncated") });
  }
  return out.map((f) => ({ label: f.label, value: showInvisible(f.value) }));
}

export interface SingleActionCardOptions {
  kind: ActionKind;
  app: SourceId;
  targetName: string;
  actionLabel: string;
  args: Record<string, unknown>;
  account?: string;
  lasting?: boolean;
  details?: unknown;
}

function actionDetails(opts: Omit<SingleActionCardOptions, "kind"> & { kind?: ActionKind }, locale?: string) {
  const t = translator(locale);
  const { fields, body, partial } = fieldsFor(opts.args, opts.kind === "send" || opts.kind === "share" || opts.kind === "delete", locale);
  const note = opts.lasting
    ? [{ label: t("connector.review.note"), value: t("connector.review.lasting") }]
    : [];
  return {
    app: opts.app,
    account: opts.account,
    fields: [
      { label: t("connector.review.action"), value: opts.actionLabel },
      ...(opts.account ? [{ label: t("connector.review.account"), value: opts.account }] : []),
      ...fields,
      ...note,
    ],
    body,
    ...jsonDetails(opts.details ?? opts.args),
    partial,
  };
}

export function buildSingleActionCard(opts: SingleActionCardOptions, locale?: string): ApprovalRequest {
  return { ...actionDetails(opts, locale), kind: opts.kind, title: message(locale, `connector.review.${opts.kind}`, { app: opts.targetName }) };
}

/** The provider operation reads. Consent is for the exact data sent to that destination. */
export function buildReadDisclosure(opts: Omit<SingleActionCardOptions, "kind">, locale: string): ReadDisclosureRequest {
  const card = actionDetails(opts, locale);
  const t = translator(locale);
  return { ...card, kind: "read", reason: "read-disclosure", noAlways: true, oneTimeReason: "read-disclosure",
    title: t("connector.review.sendLookup", { app: opts.targetName }),
    fields: [...card.fields, { label: t("connector.review.why"), value: t("connector.review.lookupWarning") }] };
}

/** Placement creates visibility for the entire destination folder's audience. */
export function folderAudienceField(folder: string, locale: string) {
  const t = translator(locale);
  return { label: t("connector.review.audience"), value: t("connector.review.folderAudience", { folder }) };
}
