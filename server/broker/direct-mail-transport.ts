import { authorizeProviderSend } from "./provider-authority.ts";
// Broker-only IMAP/SMTP transport helpers (TLS pinning, MIME reading, attachment download, RFC 5322 composition) (`F273`).
// Zero runtime `store/db` or `broker/client` imports.

import type { ImapFlow, ImapFlowOptions, MessageStructureObject } from "imapflow";
import { X509Certificate } from "node:crypto";
import type { ConnectionOptions } from "node:tls";
import nodemailer from "nodemailer";
import { normalizeRecipientEmail, parseSafeRecipients, type Mailbox } from "../../shared/mail-address.ts";
import { downloadName } from "../../shared/connector-files.ts";
import { isMicrosoftMail } from "../../shared/direct-servers.ts";
import { isRecord } from "../../shared/record.ts";
import { assertMailboxGeneration, formatAddressList, type searchMessages } from "../connectors/direct/imap-operations.ts";
import {
  type DirectMailAppId,
  MAIL_PROFILES,
  MAIL_TOO_LARGE,
  mailMark,
  resolveMailEndpoints,
  validateMailHeaderValue,
} from "../connectors/direct/mail-rules.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";
import { htmlText } from "../html-text.ts";

export { type DirectMailAppId, isDirectMailApp, normalizeImapError, validateMailHeaderValue, validateMessageId } from "../connectors/direct/mail-rules.ts";

/** Only the broker adds a current Microsoft bearer to the in-memory account. */
export type MailTransportAccount = DirectAccountSecret & { accessToken?: string };

function mailLogin(app: DirectMailAppId, secret: MailTransportAccount) {
  if (secret.app !== app) throw new Error("Unexpected mail account.");
  const ep = resolveMailEndpoints(app, secret);
  const user = secret.email;
  if (!user || (app === "imap-mail" && (!normalizeRecipientEmail(user) || user !== user.trim() || secret.bridgeCertificate))) {
    throw new Error("Invalid mail account.");
  }
  const { accessToken, password } = secret;
  if ("mailProvider" in ep && isMicrosoftMail(ep.mailProvider)) {
    if (password || typeof accessToken !== "string" || accessToken.length > 16_384 || !/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken)) {
      throw new Error("Sign in with Microsoft to use this mailbox.");
    }
    return { ep, auth: { user, accessToken } };
  }
  if (accessToken !== undefined || typeof password !== "string" || !password ||
      (app === "imap-mail" && (password.length > 4096 || /[\r\n\0]/.test(password)))) {
    throw new Error(`Missing credentials for ${MAIL_PROFILES[app].name}.`);
  }
  return { ep, auth: { user, pass: password } };
}

function mailTls(app: DirectMailAppId, secret: DirectAccountSecret): ConnectionOptions {
  if (app !== "proton-mail") return { rejectUnauthorized: true };
  if (!secret.bridgeCertificate || secret.bridgeCertificate.length > 16_384) throw new Error("Reconnect Proton Mail and choose the certificate exported from Bridge settings.");
  const certificate = new X509Certificate(secret.bridgeCertificate);
  return {
    ca: certificate.toString(),
    rejectUnauthorized: true,
    checkServerIdentity: (_host, peer) => peer.fingerprint256 === certificate.fingerprint256
      ? undefined : new Error("Proton Bridge certificate changed. Verify the new certificate in Bridge before reconnecting."),
  };
}

export const MAX_INLINE_MAIL_BYTES = 2 * 1024 * 1024;

export function buildImapOptions(app: DirectMailAppId, secret: MailTransportAccount): ImapFlowOptions {
  const { ep, auth } = mailLogin(app, secret);
  return {
    host: ep.imapHost,
    port: ep.imapPort,
    secure: ep.imapSecure,
    doSTARTTLS: !ep.imapSecure,
    maxLiteralSize: MAX_INLINE_MAIL_BYTES,
    maxResponseSize: 4 * 1024 * 1024,
    // A search is answered on one line with a number for every message found. This is enough for 250,000 of them.
    maxLineLength: 2 * 1024 * 1024,
    maxResponseTokens: 16_384,
    auth,
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    tls: mailTls(app, secret),
  };
}

export function buildSmtpTransportOptions(app: DirectMailAppId, secret: MailTransportAccount) {
  const { ep, auth } = mailLogin(app, secret);
  return {
    host: ep.smtpHost,
    port: ep.smtpPort,
    secure: ep.smtpSecure,
    // Do not leak the computer's hostname in SMTP EHLO/HELO commands.
    name: "[127.0.0.1]",
    // Enforce mandatory STARTTLS on non-loopback submission ports (e.g. iCloud 587) so plaintext downgrade is impossible.
    requireTLS: !ep.smtpSecure,
    // Nodemailer otherwise treats servers omitting AUTH as anonymously usable.
    forceAuth: app === "imap-mail",
    auth: auth.accessToken ? { type: "OAuth2", user: auth.user, accessToken: auth.accessToken } : auth,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    tls: mailTls(app, secret),
  };
}

const MAX_MAIL_ATTACHMENT = 20 * 1024 * 1024;
const MAX_MIME_PARTS = 256;

function attachmentName(part: MessageStructureObject) {
  return part.dispositionParameters?.filename ?? part.parameters?.name;
}

function partIdentifier(part: MessageStructureObject) {
  return part.part || "1";
}

interface TextPart { part: string; type: "text/plain" | "text/html"; charset?: string; encoding?: string; size?: number }

/** Single MIME-tree walk shared by message listing and attachment download (`F178`). */
function walkMimeStructure(root: MessageStructureObject): {
  attachments: { part: string; filename?: string; contentType: string; size?: number; raw: MessageStructureObject }[];
  /** Pictures without a file name that the text shows. They are not listed as files. */
  pictures: { part: string; contentType: string; raw: MessageStructureObject }[];
  bodyParts: TextPart[];
} {
  const stack: MessageStructureObject[] = [root];
  const attachments: { part: string; filename?: string; contentType: string; size?: number; raw: MessageStructureObject }[] = [];
  const pictures: { part: string; contentType: string; raw: MessageStructureObject }[] = [];
  const bodyParts: TextPart[] = [];
  let visited = 0;
  while (stack.length) {
    const item = stack.pop()!;
    if (++visited > MAX_MIME_PARTS) throw new Error("Message has too many MIME parts.");
    const type = item.type.toLowerCase();
    const isTextBody = type === "text/plain" || type === "text/html";
    const filename = attachmentName(item);
    const isExplicitAttachment =
      item.disposition?.toLowerCase() === "attachment" ||
      Boolean(item.dispositionParameters?.filename) ||
      (!isTextBody && Boolean(item.parameters?.name));
    if (isExplicitAttachment) {
      attachments.push({ part: partIdentifier(item), filename, contentType: item.type, size: item.size, raw: item });
      continue;
    }
    if (item.childNodes) {
      if (item.childNodes.length > MAX_MIME_PARTS - visited - stack.length) throw new Error("Message has too many MIME parts.");
      for (let i = item.childNodes.length - 1; i >= 0; i--) {
        const child = item.childNodes[i];
        if (child) stack.push(child);
      }
      continue;
    }
    if (isTextBody) bodyParts.push({ part: partIdentifier(item), type, charset: item.parameters?.charset, encoding: item.encoding, size: item.size });
    else if (type.startsWith("image/") && item.id) pictures.push({ part: partIdentifier(item), contentType: item.type, raw: item });
  }
  return { attachments, pictures, bodyParts };
}

// WHATWG Encoding Standard windows-1252 mapping for bytes 0x80..0x9F.
// Applied directly so Node 22.x's TextDecoder("windows-1252") Latin1 fast-path bug never
// corrupts currency/punctuation bytes like 0x80 (€) into raw C1 control characters.
const WIN1252_C1 = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f,
  0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
] as const;

const WIN1252_LABELS = new Set([
  "windows-1252",
  "cp1252",
  "x-cp1252",
  "iso-8859-1",
  "iso_8859-1",
  "iso8859-1",
  "iso88591",
  "latin1",
  "l1",
  "ascii",
  "us-ascii",
  "ansi_x3.4-1968",
]);

function decodeWindows1252(buf: Buffer): string {
  const out: string[] = Array.from({ length: buf.length });
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    out[i] = String.fromCharCode(b >= 0x80 && b <= 0x9f ? WIN1252_C1[b - 0x80]! : b);
  }
  return out.join("");
}

function decodeBodyBuffer(buf: Buffer, charset?: string): string {
  const clean = typeof charset === "string" ? charset.trim() : "";
  if (clean) {
    if (WIN1252_LABELS.has(clean.toLowerCase())) {
      return decodeWindows1252(buf);
    }
    try {
      return new TextDecoder(clean, { fatal: false }).decode(buf);
    } catch {
      // Unsupported charset label; fall back to UTF-8.
    }
  }
  return buf.toString("utf8");
}

export async function downloadMailPart(client: ImapFlow, uid: number, partId: string, uidValidity: string) {
  if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xffffffff || !/^\d+(?:\.\d+)*$/.test(partId)) throw new Error("Choose a listed attachment.");
  assertMailboxGeneration(client, uidValidity);
  await authorizeProviderSend();
  const msg = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
  const parts = msg && msg.bodyStructure ? walkMimeStructure(msg.bodyStructure) : undefined;
  const match: { filename?: string; contentType: string } | undefined = parts && [...parts.attachments, ...parts.pictures].find(item => item.part === partId);
  if (!match) throw new Error("That message does not contain the selected attachment.");
  await authorizeProviderSend();
  const { content } = await client.download(String(uid), partId, { uid: true, maxBytes: MAX_MAIL_ATTACHMENT + 1 });
  if (!content) throw new Error("Attachment unavailable.");
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of content) {
      total += chunk.length;
      if (total > MAX_MAIL_ATTACHMENT) throw new Error("Attachment exceeds 20 MiB.");
      chunks.push(Buffer.from(chunk));
    }
    await authorizeProviderSend();
    const bytes = Buffer.concat(chunks);
    try {
      return { filename: match.filename || "attachment", mime: match.contentType, data: bytes.toString("base64") };
    } finally { bytes.fill(0); }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

/** The files of a message that is forwarded. They go from the mailbox into the new message without passing through the app. */
export async function originalFiles(client: ImapFlow, original: unknown): Promise<{ filename: string; content: Buffer; contentType: string }[]> {
  if (!isRecord(original) || typeof original.folder !== "string" || !original.folder.trim()) throw new Error("Choose the message to forward.");
  const { folder, uid, uid_validity: generation } = original;
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    await authorizeProviderSend();
    assertMailboxGeneration(client, generation);
    const message = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
    if (!message || !message.bodyStructure) throw new Error("The message to forward is no longer there.");
    const { attachments } = walkMimeStructure(message.bodyStructure);
    if (attachments.reduce((sum, item) => sum + (item.size ?? 0), 0) > MAX_MAIL_ATTACHMENT * 1.4) throw new Error(MAIL_TOO_LARGE);
    const files: { filename: string; content: Buffer; contentType: string }[] = [];
    let total = 0;
    for (const { part, contentType } of attachments) {
      const { filename, data } = await downloadMailPart(client, Number(uid), part, String(generation));
      const content = Buffer.from(data, "base64");
      total += content.length;
      if (total > MAX_MAIL_ATTACHMENT) throw new Error(MAIL_TOO_LARGE);
      files.push({ filename: validateMailHeaderValue(downloadName(filename), "attachment filename"), content, contentType });
    }
    return files;
  } finally { lock.release(); }
}

/** Fetches only bounded inline text and attachment metadata. Attachment bodies stay on the mail server. */
export async function readMailBody(client: ImapFlow, uid: number, uidValidity: unknown) {
  assertMailboxGeneration(client, uidValidity);
  await authorizeProviderSend();
  const message = await client.fetchOne(String(uid), { envelope: true, bodyStructure: true }, { uid: true });
  if (!message || !message.envelope || !message.bodyStructure) throw new Error("Message unavailable.");
  const envelope = message.envelope;
  const walked = walkMimeStructure(message.bodyStructure);
  const attachments = walked.attachments.map(({ part, filename, contentType, size }) => ({ part, filename, contentType, size }));
  // Pictures the text can point at by their ID, whether or not they are listed as files too.
  const pictures = [...walked.attachments, ...walked.pictures].flatMap(({ part, contentType, raw }) => raw.id && /^image\//i.test(contentType) ? [{ part, cid: raw.id.replace(/^<|>$/g, "") }] : []);
  let text = "", html = "", bytes = 0;
  for (const { part, type, charset } of walked.bodyParts) {
    const remaining = MAX_INLINE_MAIL_BYTES - bytes;
    await authorizeProviderSend();
    const { content } = await client.download(String(uid), part, { uid: true, maxBytes: remaining + 1 });
    if (!content) continue;
    const chunks: Buffer[] = [];
    for await (const chunk of content) {
      const value = Buffer.from(chunk);
      bytes += value.length;
      if (bytes > MAX_INLINE_MAIL_BYTES) throw new Error("Message text exceeds the 2 MiB limit.");
      chunks.push(value);
    }
    const value = decodeBodyBuffer(Buffer.concat(chunks), charset);
    if (type === "text/plain") text += value; else html += value;
  }
  return {
    from: formatAddressList(envelope.from), replyTo: formatAddressList(envelope.replyTo), to: formatAddressList(envelope.to), cc: formatAddressList(envelope.cc),
    subject: envelope.subject ?? "", date: envelope.date instanceof Date ? envelope.date.toISOString() : envelope.date ?? "", messageId: envelope.messageId ?? "",
    text, html, attachments, ...(pictures.length ? { pictures } : {}), uidValidity: client.mailbox ? String(client.mailbox.uidValidity) : undefined,
  };
}

export type ReadMailBodyResult = Awaited<ReturnType<typeof readMailBody>>;
export type ReadMailBatchEntry =
  | { uid: number; ok: true; message: ReadMailBodyResult }
  | { uid: number; ok: false; error: string };

const RECOVERABLE_BATCH_READ_ERRORS = new Set([
  "Message unavailable.",
  "Message text exceeds the 2 MiB limit.",
  "Message has too many MIME parts.",
]);

/** Fetches multiple bounded inline messages under one mailbox lock, isolating only per-message content errors. */
export async function readMailBodies(client: ImapFlow, uids: readonly number[], uidValidity: unknown): Promise<ReadMailBatchEntry[]> {
  assertMailboxGeneration(client, uidValidity);
  const results: ReadMailBatchEntry[] = [];
  for (const uid of uids) {
    try {
      results.push({ uid, ok: true, message: await readMailBody(client, uid, uidValidity) });
    } catch (err) {
      if (err instanceof Error && RECOVERABLE_BATCH_READ_ERRORS.has(err.message)) {
        results.push({ uid, ok: false, error: err.message });
      } else {
        throw err;
      }
    }
  }
  return results;
}

/** Enough for a few lines. Text that comes only as HTML starts with its styles, so more of it is read. */
const FIRST_BYTES = { "text/plain": 2_048, "text/html": 24_576 } as const;
const MAX_FIRST_WORDS = 1_000;

/** The start of a part, as far as it was read. Its last character or tag may be cut in two. */
function firstWords(bytes: Buffer, { encoding, type, charset }: TextPart): string {
  const way = encoding?.toLowerCase(), written = bytes.toString("latin1");
  const raw = way === "base64" ? Buffer.from(written.replace(/[^a-z0-9+/]/gi, ""), "base64")
    : way === "quoted-printable" ? Buffer.from(written.replace(/=[ \t]*\r?\n|=[0-9a-f]?$/gi, "").replace(/=([0-9a-f]{2})/gi, (_all, code: string) => String.fromCharCode(parseInt(code, 16))), "latin1")
    : bytes;
  const text = decodeBodyBuffer(raw, charset).replace(/\uFFFD+$/, "");
  return (type === "text/html" ? htmlText(text.replace(/<[^<>]*$/, "")).text : text).slice(0, MAX_FIRST_WORDS);
}

/** The server answered, and won't do this. The connection still works. */
const isRefusal = (error: unknown) => isRecord(error) && (error["responseStatus"] === "NO" || error["responseStatus"] === "BAD");

type FoundMail = Awaited<ReturnType<typeof searchMessages>>[number];
/** `files` counts what the reader lists as files. */
export type ListedMail = FoundMail & { preview?: string; files?: number };

/**
 * The first words of messages that were just listed, and how many files each has, over the same connection. Nothing is
 * marked as read. `known`: the ones the page has this of already, as `mailMark` writes them. A server that refuses this
 * has still listed the messages, so they come without it.
 */
export async function withPreviews(client: ImapFlow, folder: string, rows: readonly FoundMail[], known: readonly unknown[]): Promise<ListedMail[]> {
  const uids = rows.filter(row => !known.includes(mailMark(row))).map(({ uid }) => uid);
  if (!uids.length) return [...rows];
  const found = new Map<number, { preview?: string; files?: number }>(), parts = new Map<number, TextPart>();
  // Most messages keep their text in the same place, so a few requests read all of them.
  const places = new Map<string, { key: string; maxLength: number; uids: number[] }>();
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    assertMailboxGeneration(client, rows[0]?.uidValidity);
    await authorizeProviderSend();
    for await (const { uid, bodyStructure } of client.fetch(uids, { uid: true, bodyStructure: true }, { uid: true })) {
      if (!bodyStructure) continue;
      try {
        const { attachments, bodyParts } = walkMimeStructure(bodyStructure);
        // A picture inside the text is not one of the files.
        found.set(uid, { files: attachments.filter(({ contentType, raw }) => !raw.id || raw.disposition?.toLowerCase() === "attachment" || !/^image\//i.test(contentType)).length });
        const part = bodyParts.find(({ type, size }) => type === "text/plain" && size !== 0) ?? bodyParts.find(({ type }) => type === "text/html");
        if (!part) continue;
        parts.set(uid, part);
        const place = `${part.part} ${part.type}`, same = places.get(place);
        if (same) same.uids.push(uid); else places.set(place, { key: part.part, maxLength: FIRST_BYTES[part.type], uids: [uid] });
      } catch {
        // A message with far too many parts can't be read either. It is listed without a preview, and the others keep theirs.
      }
    }
    for (const { key, maxLength, uids } of places.values()) {
      await authorizeProviderSend();
      for await (const { uid, bodyParts } of client.fetch(uids, { uid: true, bodyParts: [{ key, start: 0, maxLength }] }, { uid: true })) {
        const part = parts.get(uid), bytes = bodyParts?.get(key);
        if (part && bytes) found.set(uid, { ...found.get(uid), preview: firstWords(bytes, part) });
      }
    }
  } catch (error) {
    if (!isRefusal(error)) throw error;
  } finally { lock.release(); }
  return rows.map(row => ({ ...row, ...found.get(row.uid) }));
}

/** Builds a standards-compliant RFC 5322 message via Nodemailer's stream transport (no raw header concatenation). */
export async function buildSafeRfc822(params: {
  from: string;
  to: (Mailbox | string)[];
  subject: string;
  body: string;
  cc?: (Mailbox | string)[];
}): Promise<Buffer> {
  const from = validateMailHeaderValue(params.from, "from");
  const subject = validateMailHeaderValue(params.subject, "subject");
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  const info = await composer.sendMail({
    from,
    to: parseSafeRecipients(params.to, "to", true),
    ...(params.cc?.length ? { cc: parseSafeRecipients(params.cc, "cc") } : {}),
    subject,
    text: params.body,
  });
  return Buffer.isBuffer(info.message) ? info.message : Buffer.from(String(info.message), "utf8");
}
