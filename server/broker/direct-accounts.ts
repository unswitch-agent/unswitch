import { authorizeProviderSend, withCredentialCheck } from "./provider-authority.ts";
import { downloadName, MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { parseSafeRecipients, smtpReceipt, type Mailbox } from "../../shared/mail-address.ts";
import { searchMessages, changeMessage, mailPlacement, type MailPlacement, assertReviewedPlacement } from "../connectors/direct/imap-operations.ts";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { ConnectedAccount, DirectAppId } from "../../shared/types.ts";
import { cleanAlias } from "../../shared/format.ts";
import { assertICloudEventUrl, assertSafeICloudUrl, fetchICloudCalendar, isStrongEventTag } from "./direct-caldav-transport.ts";
import {
  buildSafeRfc822,
  downloadMailPart,
  readMailBody,
  buildSmtpTransportOptions,
  type DirectMailAppId,
  validateMailHeaderValue,
  validateMessageId,
} from "./direct-mail-transport.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";
import { EncryptedVaultStore } from "../store/credentials.ts";
import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";
import { mailConnection, mailReader } from "../egress/mail.ts";
import nodemailer, { type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";

import { DIRECT_VAULT_KEY } from "../store/credentials.ts";
const CALDAV_ALLOWED_METHODS = new Set(["PROPFIND", "REPORT", "GET", "PUT", "DELETE"]);
const CALDAV_ALLOWED_HEADERS = new Set(["depth", "content-type", "if-match", "if-none-match", "accept"]);
const PROTON_AUTH_ERROR_RE = /\b(auth|login|password|credentials|535)\b|authentication failed|invalid credentials|no\b.*failed/i;
const PROTON_UNIFORM_CONNECT_ERROR =
  "Could not connect to Proton Mail Bridge on the configured local address. Make sure Proton Mail Bridge is running and check its IMAP/SMTP ports and TLS settings.";

/** Collapses non-auth loopback socket/TLS/protocol errors inside the broker so Proton Bridge calls cannot act as a local port oracle. */
function normalizeProtonBridgeError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (PROTON_AUTH_ERROR_RE.test(raw)) {
    return new Error("Proton Mail Bridge rejected the sign-in. Copy the Bridge email and Bridge password from the Proton Mail Bridge app (not your regular Proton account password).");
  }
  return new Error(PROTON_UNIFORM_CONNECT_ERROR);
}
function movesMailServer(params: Record<string, unknown>, existing: DirectAccountSecret | undefined): boolean {
  if (!existing) return false;
  const moved = (key: "bridgeCertificate" | "imapHost" | "imapPort" | "smtpHost" | "smtpPort", type: "string" | "number") =>
    typeof params[key] === type && params[key] !== existing[key];
  return moved("bridgeCertificate", "string") || moved("imapHost", "string") || moved("imapPort", "number") || moved("smtpHost", "string") || moved("smtpPort", "number");
}

export interface OutboundMailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

function parseBrokerAttachments(raw: unknown): OutboundMailAttachment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new Error("Invalid mail attachments.");
  const out: OutboundMailAttachment[] = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid mail attachment.");
    const rec = item as Record<string, unknown>;
    if (typeof rec.filename !== "string" || !rec.filename.trim() ||
        typeof rec.contentType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(rec.contentType) ||
        typeof rec.contentBase64 !== "string" ||
        typeof rec.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(rec.sha256)) {
      throw new Error("Invalid mail attachment.");
    }
    const filename = validateMailHeaderValue(downloadName(rec.filename), "attachment filename");
    const content = Buffer.from(rec.contentBase64, "base64");
    if (content.toString("base64") !== rec.contentBase64) throw new Error("Invalid mail attachment encoding.");
    totalBytes += content.length;
    if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error("Mail attachments exceed 20 MiB.");
    if (createHash("sha256").update(content).digest("hex") !== rec.sha256) {
      throw new Error("Mail attachment digest mismatch.");
    }
    out.push({ filename, content, contentType: rec.contentType });
  }
  return out;
}

/** Return only the disposition of reviewed recipients. Remote reply text may contain blind addresses. */
export async function submitMail(transport: Pick<Transporter<SMTPTransport.SentMessageInfo>, "sendMail">,
  message: { from: string; to: Mailbox[]; cc: Mailbox[]; bcc: Mailbox[]; subject: string; text: string; inReplyTo?: string; references?: string; attachments?: OutboundMailAttachment[] }) {
  await authorizeProviderSend();
  try {
    const info = await transport.sendMail(message);
    return smtpReceipt(info, [...message.to, ...message.cc], message.bcc);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EENVELOPE" &&
        "command" in error && error.command === "RCPT TO" && "rejected" in error && Array.isArray(error.rejected)) {
      return { failure: "recipients" as const };
    }
    if (error && typeof error === "object" && "code" in error && error.code === "EAUTH") throw new Error("Mail authentication failed.");
    return { failure: "unconfirmed" as const };
  }
}

export function hasExplicitVerifyCredentials(value: unknown): value is { email: string; password: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { email?: unknown; password?: unknown };
  return typeof candidate.email === "string" && candidate.email.trim().length > 0 &&
    typeof candidate.password === "string" && candidate.password.length > 0;
}

export class DirectAccounts {
  constructor(private readonly vault: EncryptedVaultStore, private readonly dataDir: string, private readonly fetchCalendar: typeof fetch) {}

  clear() { return this.vault.eraseCredentials([], [DIRECT_VAULT_KEY]); }

  private directReadAll(): DirectAccountSecret[] {
    const raw = this.vault.readBlob<unknown>(DIRECT_VAULT_KEY);
    return Array.isArray(raw) ? (raw as DirectAccountSecret[]) : [];
  }

  private directWriteAll(list: DirectAccountSecret[]): void {
    this.vault.writeBlob(DIRECT_VAULT_KEY, list);
  }

  private directToPublic(s: DirectAccountSecret): ConnectedAccount & { app: DirectAppId; email?: string; folderPath?: string } {
    const label = s.email || (s.folderPath ? path.basename(s.folderPath) : s.id);
    return {
      id: s.id,
      app: s.app,
      label,
      ...(s.alias ? { alias: s.alias } : {}),
      ...(s.email ? { email: s.email } : {}),
      ...(s.folderPath ? { folderPath: s.folderPath } : {}),
      status: "active",
      connectedAt: s.connectedAt,
    };
  }

  directListPublicAccounts(app?: DirectAppId) {
    const all = this.directReadAll();
    return (app ? all.filter((s) => s.app === app) : all).map((s) => this.directToPublic(s));
  }

  directUpsertAccount(params: Record<string, unknown>) {
    const app = String(params.app) as DirectAppId;
    const email = typeof params.email === "string" ? params.email.trim().toLowerCase() : undefined;
    const folderPath = typeof params.folderPath === "string" ? params.folderPath.trim() : undefined;
    const alias = cleanAlias(typeof params.alias === "string" ? params.alias : undefined);
    const list = this.directReadAll();
    const existing = list.find(
      (s) => s.app === app && ((email && s.email?.toLowerCase() === email) || (folderPath && s.folderPath === folderPath)),
    );
    const next: DirectAccountSecret = {
      id: existing?.id ?? `dir_${randomBytes(6).toString("hex")}`,
      app,
      email: email ?? existing?.email,
      // A saved password stays with the server it was saved for. If the request moves the account
      // to another host or port without entering the password again, there is no password to send.
      password: typeof params.password === "string" && params.password ? params.password : movesMailServer(params, existing) ? undefined : existing?.password,
      bridgeCertificate: typeof params.bridgeCertificate === "string" ? params.bridgeCertificate : existing?.bridgeCertificate,
      imapHost: typeof params.imapHost === "string" ? params.imapHost : existing?.imapHost,
      imapPort: typeof params.imapPort === "number" ? params.imapPort : existing?.imapPort,
      smtpHost: typeof params.smtpHost === "string" ? params.smtpHost : existing?.smtpHost,
      smtpPort: typeof params.smtpPort === "number" ? params.smtpPort : existing?.smtpPort,
      folderPath: folderPath ?? existing?.folderPath,
      alias: alias ?? existing?.alias,
      connectedAt: Math.max(Date.now(), (existing?.connectedAt ?? 0) + 1),
    };
    const updated = existing ? list.map((s) => (s.id === existing.id ? next : s)) : [...list, next];
    this.directWriteAll(updated);
    return this.directToPublic(next);
  }

  directRemoveAccount(app: DirectAppId, accountId: string): boolean {
    const existing = this.directReadAll().find(s => s.id === accountId);
    if (existing && existing.app !== app) return false;
    return this.vault.eraseDirectAccounts([accountId]);
  }

  directRemoveAllAccounts(app: DirectAppId): number {
    const ids = this.directReadAll().filter(s => s.app === app).map(s => s.id);
    this.vault.eraseDirectAccounts(ids);
    return ids.length;
  }

  directSetAlias(app: DirectAppId, accountId: string, alias: string): boolean {
    const list = this.directReadAll();
    const target = list.find((s) => s.app === app && s.id === accountId);
    if (!target) return false;
    const nextAlias = cleanAlias(alias);
    const next = list.map((s) => (s === target ? { ...s, alias: nextAlias } : s));
    this.directWriteAll(next);
    return true;
  }

  async directVerifyMail(params: Record<string, unknown>, signal?: AbortSignal) {
    const app = String(params.app) as DirectMailAppId;
    const secret: DirectAccountSecret = {
      id: "verify",
      app,
      email: String(params.email ?? ""),
      password: String(params.password ?? ""),
      bridgeCertificate: typeof params.bridgeCertificate === "string" ? params.bridgeCertificate : undefined,
      imapHost: typeof params.imapHost === "string" ? params.imapHost : undefined,
      imapPort: typeof params.imapPort === "number" ? params.imapPort : undefined,
      smtpHost: typeof params.smtpHost === "string" ? params.smtpHost : undefined,
      smtpPort: typeof params.smtpPort === "number" ? params.smtpPort : undefined,
      connectedAt: Date.now(),
    };
    await authorizeProviderSend();
    try {
      const client = await mailReader(this.dataDir, app, secret, signal);
      try {
        await authorizeProviderSend();
        await client.connect();
        await client.status("INBOX", { messages: true, unseen: true });
      } finally {
        await client.logout().catch(() => client.close());
      }
      return { ok: true };
    } catch (err) {
      if (app === "proton-mail") throw normalizeProtonBridgeError(err);
      throw err;
    }
  }

  withAccount<T>(app: DirectAppId, params: Record<string, unknown>, work: () => T): T {
    const check = () => {
      const account = this.directReadAll().find(a => a.app === app && a.id === params.accountId);
      if (!account) throw new Error(app === "icloud-calendar" ? "iCloud Calendar credentials were not found." : "Direct mail account credentials were not found.");
      if (account.connectedAt !== params.connectedAt) throw new Error(app === "icloud-calendar" ? "The iCloud Calendar connection changed. Select the account again." : "The mail connection changed. Select the account again.");
    };
    return withCredentialCheck(check, work);
  }

  async directMailOp(params: Record<string, unknown>, signal?: AbortSignal) {
    const app = String(params.app) as DirectMailAppId;
    const accountId = String(params.accountId ?? "");
    const op = String(params.op ?? "");
    const args = (params.args as Record<string, unknown>) ?? {};
    const acct = this.directReadAll().find((s) => s.app === app && s.id === accountId);
    if (acct && acct.connectedAt !== params.connectedAt) throw new Error("The mail connection changed. Select the account again.");
    if (!acct?.email || !acct.password) throw new Error("Direct mail account credentials were not found.");

    if (args.body !== undefined && args.body !== null && typeof args.body !== "string") {
      throw new Error("Mail body must be text.");
    }
    const bodyText = typeof args.body === "string" ? args.body : "";
    if (Buffer.byteLength(bodyText, "utf8") > MAX_STANDARD_BODY_BYTES) throw new Error("Mail body exceeds 2 MiB.");
    if (op === "send") {
      const toList = parseSafeRecipients(args.to, "to", true);
      const ccList = args.cc ? parseSafeRecipients(args.cc, "cc", false) : [];
      const bccList = args.bcc ? parseSafeRecipients(args.bcc, "bcc", false) : [];
      const subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
      const inReplyTo = validateMessageId(args.in_reply_to);
      const attachments = parseBrokerAttachments(args.attachments);
      const from = validateMailHeaderValue(acct.email, "from");
      const options = buildSmtpTransportOptions(app, acct);
      await authorizeProviderSend();
      try {
        const connection = await mailConnection(this.dataDir, app, options.host, options.port, signal, "POST");
        const transport = nodemailer.createTransport({ ...options, connection });
        try {
          return await submitMail(transport, { from, to: toList, cc: ccList, bcc: bccList, subject, text: bodyText,
            ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
            ...(attachments.length ? { attachments } : {}) });
        } finally {
          transport.close();
          connection.destroy();
        }
      } catch (err) {
        if (app === "proton-mail") throw normalizeProtonBridgeError(err);
        throw err;
      }
    }

    await authorizeProviderSend();
    try {
    const client = await mailReader(this.dataDir, app, acct, signal);
    try {
      await authorizeProviderSend();
      await client.connect();
      await authorizeProviderSend();
      if (op === "listFolders") {
        const boxes = await client.list();
        const out: { path: string; specialUse?: string; unseen?: number; messages?: number }[] = [];
        for (const box of boxes.slice(0, 40)) {
          await authorizeProviderSend();
          const status = await client.status(box.path, { messages: true, unseen: true }).catch(() => null);
          out.push({
            path: box.path,
            ...(box.specialUse ? { specialUse: box.specialUse } : {}),
            ...(status ? { unseen: status.unseen ?? 0, messages: status.messages ?? 0 } : {}),
          });
        }
        return out;
      }
      if (op === "placement") return await mailPlacement(client, args.action, args.destination_folder);
      if (op === "search") return await searchMessages(client, args);
      if (op === "draft") {
        const toList = parseSafeRecipients(args.to, "to", true);
        const ccList = args.cc ? parseSafeRecipients(args.cc, "cc", false) : [];
        const subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
        const raw = await buildSafeRfc822({ from: acct.email, to: toList, cc: ccList, subject, body: bodyText });
        const placement = await mailPlacement(client, "draft", undefined);
        await authorizeProviderSend();
        assertReviewedPlacement(placement, args.reviewedPlacement as MailPlacement | undefined);
        if (!await client.append(placement.folder, raw, ["\\Draft", "\\Seen"])) throw new Error("Saving the draft was not confirmed. Check the folder before retrying.");
        return { folder: placement.folder };
      }
      if (op === "read" || op === "attachment") {
        const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
        const uid = Number(args.uid);
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          await authorizeProviderSend();
          if (op === "attachment") return await downloadMailPart(client, uid, String(args.part), String(args.uid_validity));
          return await readMailBody(client, uid, args.uid_validity);
        } finally {
          lock.release();
        }
      }
      if (op === "update" || op === "delete") return await changeMessage(client, op, args, args.reviewedPlacement as MailPlacement | undefined);
      throw new Error(`Unsupported direct mail op: ${op}`);
    } finally {
      await client.logout().catch(() => client.close());
    }
    } catch (err) {
      if (app === "proton-mail") throw normalizeProtonBridgeError(err);
      throw err;
    }
  }

  async directCaldavOp(params: Record<string, unknown>, signal?: AbortSignal) {
    if (typeof params.body === "string" && Buffer.byteLength(params.body) > MAX_STANDARD_BODY_BYTES) throw new Error("Calendar body exceeds 2 MiB.");
    let email = "";
    let password = "";
    if (params.verifyCredentials !== undefined) {
      if (params.method !== "PROPFIND") throw new Error("Verification only supports a calendar discovery request.");
      if (!hasExplicitVerifyCredentials(params.verifyCredentials)) {
        throw new Error("Provide both email and password to verify iCloud Calendar.");
      }
      email = params.verifyCredentials.email;
      password = params.verifyCredentials.password;
    } else {
      const accountId = String(params.accountId ?? "");
      const acct = this.directReadAll().find((s) => s.app === "icloud-calendar" && s.id === accountId);
      if (acct && (typeof params.connectedAt !== "number" || acct.connectedAt !== params.connectedAt)) {
        throw new Error("The iCloud Calendar connection changed. Select the account again.");
      }
      if (!acct?.email || !acct.password) throw new Error("iCloud Calendar credentials were not found.");
      email = acct.email;
      password = acct.password;
    }
    const url = assertSafeICloudUrl(String(params.url ?? "https://caldav.icloud.com/"));
    const method = String(params.method ?? "PROPFIND").toUpperCase();
    if (!CALDAV_ALLOWED_METHODS.has(method)) {
      throw new Error(`Broker refused disallowed CalDAV method: ${method}`);
    }
    const headers: Record<string, string> = {};
    if (params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)) {
      for (const [k, v] of Object.entries(params.headers as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        const lower = k.toLowerCase();
        if (CALDAV_ALLOWED_HEADERS.has(lower) && !/[\r\n]/.test(v)) {
          headers[lower] = v;
        }
      }
    }
    if (method === "DELETE") {
      assertICloudEventUrl(url);
      if (!isStrongEventTag(headers["if-match"])) throw new Error("Calendar deletion requires the reviewed event version.");
    } else if (method === "PUT") {
      assertICloudEventUrl(url);
      const createOnly = headers["if-none-match"] === "*";
      if (!createOnly && !isStrongEventTag(headers["if-match"])) {
        throw new Error("Calendar updates require the reviewed event version or create-only precondition.");
      }
    }
    headers["authorization"] = `Basic ${Buffer.from(`${email}:${password}`, "utf8").toString("base64")}`;
    headers["user-agent"] = "Unswitch/1.0";
    const body = typeof params.body === "string" ? params.body : undefined;
    return fetchICloudCalendar(url, method, headers, body, this.fetchCalendar, signal);
  }
}
