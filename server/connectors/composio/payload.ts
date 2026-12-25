import { EmailLinks, htmlText, pickRicherEmailBody, redactCredentialUrlsInText } from "../../html-text.ts";
import { asRecord } from "../../../shared/record.ts";
import { parseJson } from "../review-card.ts";

// Safe local cleanup of large Composio MCP responses:
// Strips verbose HTML newsletter bloat and redundant Gmail MIME payloads into concise readable text,
// and caps output at MAX_COMPOSIO_RESULT_CHARS. (Composio remote workbench/bash tools are never
// exposed and `sync_response_to_workbench: false` is enforced on every request.)

/** Local character ceiling for Composio tool responses after HTML/MIME cleanup. */
export const MAX_COMPOSIO_RESULT_CHARS = 60_000;

// Creating or looking up a Zoom meeting can return a host login alongside
// the ordinary attendee link. Strip host credentials before any preview,
// mixed-batch evidence, transcript or model response is derived.
export function withoutZoomCredentials(result: { text: string; structured: unknown }) {
  const privateField = /^(?:start_?url|host_?key|zak|download_?access_?token)$/i;
  const clean = (key: string, value: unknown): unknown => {
    if (privateField.test(key)) return undefined;
    if (typeof value !== "string" || !/(?:[?&]zak=|\b(?:start_?url|host_?key|zak|download_?access_?token)\b)/i.test(value)) return value;
    // Some Composio versions send the action's data as a JSON string.
    const nested = parseJson(value);
    return nested && typeof nested === "object" ? JSON.stringify(nested, clean) : "[redacted]";
  };
  const data = result.structured ?? parseJson(result.text);
  if (data == null) return { text: String(clean("", result.text)), structured: undefined };
  const text = JSON.stringify(data, clean);
  return { text, structured: JSON.parse(text) as unknown };
}

const KEEP_EMAIL_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "message-id",
  "in-reply-to",
  "list-id",
  "content-type",
]);

const DUPLICATE_HTML_KEYS = ["messageHtml", "message_html", "htmlBody", "bodyHtml", "body_html", "rawHtml", "html_body", "html"];

const HTML_DOC_RE = /<(?:!doctype\s+html|html\b|style\b|table\b)/i;
const HTML_MARKER_RE = /<(?:!doctype|html|head|body|table|tr|td|th|div|style|p|br)\b/i;
const HTML_TAG_RE = /<[a-zA-Z!/][^<>]*>/g;

export function looksLikeHtml(value: string): boolean {
  if (value.length < 300) return false;
  if (HTML_DOC_RE.test(value)) return true;
  if (!HTML_MARKER_RE.test(value)) return false;
  const tags = value.match(HTML_TAG_RE);
  return Boolean(tags && tags.length >= 6);
}

/** Converts verbose email/page HTML (CSS, MSO comments, nested tables) into clean readable text. */
export const stripHtmlToText = (raw: string) => htmlText(raw).text;

function decodeBase64Url(data: string): string {
  if (!data) return "";
  try {
    const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return "";
  }
}

interface MimeAttachment {
  filename: string;
  mimeType: string;
  size?: unknown;
  attachmentId?: unknown;
}

function walkMimePart(part: unknown, plains: string[], htmls: string[], attachments: MimeAttachment[]): void {
  if (!part || typeof part !== "object" || Array.isArray(part)) return;
  const rec = part as Record<string, unknown>;
  const mimeType = typeof rec.mimeType === "string" ? rec.mimeType.toLowerCase() : "";
  const filename = typeof rec.filename === "string" ? rec.filename : "";
  const body = rec.body && typeof rec.body === "object" && !Array.isArray(rec.body) ? (rec.body as Record<string, unknown>) : {};
  const attachmentId = body.attachmentId;
  if (filename || attachmentId) {
    attachments.push({ filename: filename || "unnamed", mimeType, size: body.size, attachmentId });
    return;
  }
  if (typeof body.data === "string" && body.data) {
    const compactB64 = body.data.replace(/[\r\n]/g, "");
    const decoded = /^[A-Za-z0-9+/_-]+={0,2}$/.test(compactB64) ? decodeBase64Url(compactB64) : body.data;
    if (mimeType.startsWith("text/plain")) plains.push(decoded);
    else if (mimeType.startsWith("text/html")) htmls.push(decoded);
  }
  if (Array.isArray(rec.parts)) {
    for (const child of rec.parts) walkMimePart(child, plains, htmls, attachments);
  }
}

/** The two versions of a Gmail message's text, and the names of its files. */
export function gmailParts(data: Record<string, unknown>): { plain: string; html: string; files: string[] } {
  const plains: string[] = [], htmls: string[] = [], attachments: MimeAttachment[] = [];
  walkMimePart(data.payload, plains, htmls, attachments);
  const whole = typeof data.messageText === "string" ? data.messageText : "";
  if (whole && !plains.length && !htmls.length) (looksLikeHtml(whole) ? htmls : plains).push(whole);
  return { plain: plains.join("\n\n"), html: htmls.join("\n"), files: attachments.map(item => item.filename) };
}

function compactFields(obj: Record<string, unknown>, links: EmailLinks, gmail: boolean) {
  const out: Record<string, unknown> = {};
  const outlook = typeof obj.contentType === "string" && /^html$/i.test(obj.contentType.trim()) && typeof obj.content === "string";
  for (const [k, v] of Object.entries(obj)) {
    if (k === "payload" && gmail) continue;
    if (k === "__mailAnchors") {
      // The offload reader supplies untrusted pairs. Apply exactly the same
      // literal URL checks as for HTML received directly from the provider.
      const candidates = asRecord(v);
      if (candidates?.omitted === true) links.noteOmission();
      if (Array.isArray(candidates?.pairs)) for (const pair of candidates.pairs.slice(0, 24)) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          links.add(pair[0], pair[1], pair[2] === true);
        }
      }
      continue;
    }
    if (outlook && k === "contentType") out[k] = "text";
    else if (typeof v === "string" && ((outlook && k === "content") ||
        (DUPLICATE_HTML_KEYS.includes(k) && v.includes("<")) ||
        (k === "messageText" && (looksLikeHtml(v) || /<a\s[^<>]*\bhref\s*=/i.test(v))))) {
      out[k] = htmlText(v, links).text;
    } else out[k] = compactPayloadValue(v, links.reference);
  }
  return out;
}

function finishEmail(obj: Record<string, unknown>, links: EmailLinks): Record<string, unknown> {
  if (typeof obj.snippet === "string") obj.snippet = redactCredentialUrlsInText(obj.snippet, links.reference);
  if (typeof obj.bodyPreview === "string") obj.bodyPreview = redactCredentialUrlsInText(obj.bodyPreview, links.reference);
  const mt = obj.messageText;
  if (typeof mt !== "string" || !mt.trim()) {
    const key = obj.contentType === "text" ? "content" : DUPLICATE_HTML_KEYS.find(k => typeof obj[k] === "string");
    if (key && typeof obj[key] === "string") obj[key] = links.withBody(obj[key]);
    else {
      const onlyLinks = links.withBody("");
      if (onlyLinks) obj.messageText = onlyLinks;
    }
    return obj;
  }
  let current = mt;
  for (const key of DUPLICATE_HTML_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const curLen = current.trim().length;
      const valLen = val.trim().length;
      if (valLen > curLen * 1.15 || valLen > curLen + 80) {
        current = val;
      }
      delete obj[key];
    }
  }
  obj.messageText = links.withBody(current);
  return obj;
}

function compactGmailMessage(obj: Record<string, unknown>, reference?: EmailLinks["reference"]): Record<string, unknown> | null {
  const payload = obj.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (!("headers" in p) && !("parts" in p) && !("mimeType" in p)) return null;

  const links = new EmailLinks(reference);
  const out = compactFields(obj, links, true);
  if (Array.isArray(p.headers)) {
    const kept: Record<string, string> = {};
    for (const h of p.headers) {
      if (h && typeof h === "object" && !Array.isArray(h)) {
        const rec = h as Record<string, unknown>;
        const name = typeof rec.name === "string" ? rec.name : "";
        if (name && KEEP_EMAIL_HEADERS.has(name.toLowerCase()) && !(name in kept)) {
          kept[name] = typeof rec.value === "string" ? rec.value : String(rec.value ?? "");
        }
      }
    }
    if (Object.keys(kept).length) out.headers = kept;
  }

  const plains: string[] = [];
  const htmls: string[] = [];
  const attachments: MimeAttachment[] = [];
  walkMimePart(p, plains, htmls, attachments);
  if (attachments.length) out.attachments = attachments;

  const plainText = plains
    .map((x) => x.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim();
  const htmlTextValue = htmls
    .map((x) => (x.trim() ? htmlText(x, links).text : ""))
    .filter(Boolean)
    .join("\n\n")
    .trim();
  const best = pickRicherEmailBody(plainText, htmlTextValue);
  const existing = out.messageText;
  const existingTrimmed = typeof existing === "string" ? existing.trim() : "";
  if (best && (!existingTrimmed || best.length > existingTrimmed.length * 1.1 || best.length > existingTrimmed.length + 80)) {
    out.messageText = best;
  }
  return finishEmail(out, links);
}

/** Recursively strips verbose HTML & redundant Gmail MIME blobs from JSON payloads. */
export function compactPayloadValue(value: unknown, reference?: EmailLinks["reference"]): unknown {
  if (typeof value === "string") {
    return looksLikeHtml(value) ? stripHtmlToText(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => compactPayloadValue(item, reference));
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const gmail = compactGmailMessage(rec, reference);
    if (gmail) return gmail;
    const links = new EmailLinks(reference);
    return finishEmail(compactFields(rec, links, false), links);
  }
  return value;
}

export function cleanComposioResponse(text: string, structured: unknown, reference?: EmailLinks["reference"]): { text: string; structured: unknown } {
  const parsed = structured !== undefined && structured !== null ? structured : parseJson(text);
  if (parsed !== undefined && parsed !== null) {
    const compacted = compactPayloadValue(parsed, reference);
    return { text: JSON.stringify(compacted), structured: compacted };
  }
  if (looksLikeHtml(text)) {
    return { text: stripHtmlToText(text), structured: undefined };
  }
  return { text, structured };
}

/** Single source of truth for capping Composio tool output at MAX_COMPOSIO_RESULT_CHARS (`F171`). */
export function capComposioText(text: string): string {
  return text.length > MAX_COMPOSIO_RESULT_CHARS
    ? `${text.slice(0, MAX_COMPOSIO_RESULT_CHARS)}\n[The result was cut here because it was long.]`
    : text;
}

/** Strips HTML/MIME bloat from a Composio MCP response and caps output at MAX_COMPOSIO_RESULT_CHARS. */
export function resolveComposioPayload(result: { text: string; structured: unknown }): { text: string; structured: unknown } {
  const cleaned = cleanComposioResponse(result.text, result.structured);
  return { text: capComposioText(cleaned.text), structured: cleaned.structured };
}
