import { downloadMail, mailOverview } from "./mail-download.ts";
import { isPermissionRefusal } from "./protocol.ts";
import { authorizeProviderSend, providerAuthority, withCredentialCheck } from "./provider-authority.ts";
import { directBinding, mailEffect } from "./direct-effect.ts";
import { assertCalDavUrl, assertCalDavEventUrl } from "../connectors/direct/caldav-url.ts";
import { MacCalendar } from "./mac-calendar.ts";
import { macCalendarEffect } from "../connectors/direct/mac-calendar-protocol.ts";
import { calendarEffect } from "../connectors/direct/calendar-effect.ts";
import { downloadName, MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { parseSafeRecipients } from "../../shared/mail-address.ts";
import { isWrittenHtml } from "../../shared/page-changes.ts";
import { searchMessages, changeMessage, isInSentMail, mailPlacement, type MailPlacement, assertReviewedPlacement, type SentMessage } from "../connectors/direct/imap-operations.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import type { ConnectedAccount, DirectAppId } from "../../shared/types.ts";
import { cleanAlias } from "../../shared/format.ts";
import { connectorWebTargets } from "../../shared/web-policy.ts";
import { isMicrosoftMail, resolveDirectServers } from "../../shared/direct-servers.ts";
import { createKeyedLock } from "../core/async-lock.ts";
import { serverSettings } from "../connectors/direct/server-settings.ts";
import { googleCalendarUrl } from "../../shared/calendar-providers.ts";
import { Dropbox, type DropboxTokens } from "./dropbox.ts";
import { dropboxFetch, DropboxRootChanged, DropboxSession, type DropboxRoots } from "./dropbox-api.ts";
import { changeDropbox } from "./dropbox-changes.ts";
import { readDropbox } from "./dropbox-files.ts";
import { checkedDropboxRequest, dropboxEffect, changesDropbox, type DropboxRequest } from "../connectors/direct/dropbox-protocol.ts";
import { GoogleCalendar, type GoogleCalendarTokens } from "./google-calendar.ts";
import { MicrosoftMail, type MailTokens } from "./microsoft-mail.ts";
import { assertCalDavBase, verifyGoogleCalendar, discoverCalDavService, fetchCalDavCalendar, assertICloudEventUrl, assertSafeICloudUrl, fetchICloudCalendar, isStrongEventTag } from "./direct-caldav-transport.ts";
import {
  downloadMailPart,
  readMailBodies,
  readMailBody,
  buildSmtpTransportOptions,
  type DirectMailAppId,
  type MailTransportAccount,
  isDirectMailApp,
  normalizeImapError,
  originalFiles,
  validateMailHeaderValue,
  validateMessageId,
  withPreviews,
} from "./direct-mail-transport.ts";
import { isSignInRefused, MAIL_TOO_LARGE, parseReadUids } from "../connectors/direct/mail-rules.ts";
import type { DirectAccountSecret } from "../connectors/direct/store.ts";
import { EncryptedVaultStore } from "../store/credentials.ts";
import { MAX_STANDARD_BODY_BYTES } from "../security/http-gateway.ts";
import { mailConnection, mailReader, verifyMailSubmission } from "../egress/mail.ts";
import { type OutboundMail, type OutboundMailAttachment, rawMail, type SendProgress, submitMail, type Submitted, watchHandover } from "./mail-submission.ts";
import nodemailer from "nodemailer";

import { DIRECT_VAULT_KEY } from "../store/credentials.ts";
const CALDAV_ALLOWED_METHODS = new Set(["PROPFIND", "REPORT", "GET", "PUT", "DELETE"]);
const CALDAV_ALLOWED_HEADERS = new Set(["depth", "content-type", "if-match", "if-none-match", "accept"]);

export function calendarHeaders(params: Record<string, unknown>) {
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
  return headers;
}

function mailBody(args: Record<string, unknown>) {
  if (args.body !== undefined && args.body !== null && typeof args.body !== "string") {
    throw new Error("Mail body must be text.");
  }
  const bodyText = typeof args.body === "string" ? args.body : "";
  if (Buffer.byteLength(bodyText, "utf8") > MAX_STANDARD_BODY_BYTES) throw new Error("Mail body exceeds 2 MiB.");
  return bodyText;
}

/** Formatted mail comes from the mail window, which writes a handful of tags. */
function mailHtml({ html }: Record<string, unknown>) {
  if (html === undefined) return;
  if (typeof html !== "string" || Buffer.byteLength(html, "utf8") > MAX_STANDARD_BODY_BYTES || !isWrittenHtml(html)) throw new Error("This formatting can't be sent.");
  return html;
}

const PROTON_AUTH_ERROR_RE = /\b(auth|login|password|credentials|535)\b|authentication failed|invalid credentials|no\b.*failed/i;
const PROTON_UNIFORM_CONNECT_ERROR =
  "Could not connect to Proton Mail Bridge on the configured local address. Make sure Proton Mail Bridge is running and check its IMAP/SMTP ports and TLS settings.";

/** Collapses non-auth loopback socket/TLS/protocol errors inside the broker so Proton Bridge calls cannot act as a local port oracle. */
function normalizeProtonBridgeError(err: unknown): Error {
  if (isPermissionRefusal(err)) return err;
  const raw = err instanceof Error ? err.message : String(err);
  if (raw === MAIL_TOO_LARGE) return new Error(raw);
  if (isSignInRefused(err) || PROTON_AUTH_ERROR_RE.test(raw)) {
    return new Error("Proton Mail Bridge rejected the sign-in. Copy the Bridge email and Bridge password from the Proton Mail Bridge app (not your regular Proton account password).");
  }
  return new Error(PROTON_UNIFORM_CONNECT_ERROR);
}

/** Only an error's message reaches the runtime, which words it for iCloud and Yahoo. A refused sign-in has to say so there. */
function mailProblem(app: DirectMailAppId, err: unknown, verifying = false): unknown {
  if (app === "imap-mail") return normalizeImapError(err, verifying);
  if (app === "proton-mail") return normalizeProtonBridgeError(err);
  return isSignInRefused(err) ? new Error("Mail authentication failed.") : err;
}
function movesMailServer(params: Record<string, unknown>, existing: DirectAccountSecret | undefined): boolean {
  if (!existing) return false;
  const moved = (key: "bridgeCertificate" | "imapHost" | "imapPort" | "smtpHost" | "smtpPort", type: "string" | "number") =>
    typeof params[key] === type && params[key] !== existing[key];
  return moved("bridgeCertificate", "string") || moved("imapHost", "string") || moved("imapPort", "number") || moved("smtpHost", "string") || moved("smtpPort", "number");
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

export function hasExplicitVerifyCredentials(value: unknown): value is { email: string; password: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { email?: unknown; password?: unknown };
  return typeof candidate.email === "string" && candidate.email.trim().length > 0 &&
    typeof candidate.password === "string" && candidate.password.length > 0;
}

/** Every recipient, blind copies included. A message that is in Sent Mail was taken as a whole. */
function tookAll(result: Submitted): boolean {
  if ("found" in result) return true;
  return !("failure" in result) && result.visible.accepted.length > 0 && !result.visible.rejected.length && !result.visible.unconfirmed.length &&
    !result.blind.rejected && !result.blind.unconfirmed;
}

/** Long enough for a sign-in and a few looks, and short enough that the person still waits for the answer. */
const SENT_MAIL_MS = 20_000;
/** Gmail and Proton put everything they send in Sent Mail by themselves. Elsewhere a message can be sent and not be there. */
const keepsAllSent = (app: DirectMailAppId, { mailProvider }: MailTransportAccount) => app === "proton-mail" || app === "imap-mail" && mailProvider === "gmail";

const dropboxChanged = () => new Error("The Dropbox connection changed. Select the account again.");

type StoredAccount = DirectAccountSecret & { submissions?: string[]; microsoft?: MailTokens; google?: GoogleCalendarTokens;
  dropbox?: DropboxTokens; macCalendarId?: string };

export class DirectAccounts {
  readonly microsoft: MicrosoftMail;
  readonly googleCalendar: GoogleCalendar;
  readonly dropbox: Dropbox;
  readonly macCalendar = new MacCalendar();
  private readonly withRefreshLock = createKeyedLock();

  constructor(private readonly vault: EncryptedVaultStore, private readonly dataDir: string, private readonly fetchCalendar: typeof fetch,
    private readonly fixtureFetch?: typeof fetch) {
    this.microsoft = new MicrosoftMail(dataDir, fixtureFetch);
    this.googleCalendar = new GoogleCalendar(dataDir, fixtureFetch);
    this.dropbox = new Dropbox(dataDir, fixtureFetch);
  }

  cancelEnrollments() {
    this.microsoft.cancel();
    this.googleCalendar.cancel();
    this.dropbox.cancel();
    this.macCalendar.cancel();
  }

  clear() { this.cancelEnrollments(); return this.vault.eraseCredentials([], [DIRECT_VAULT_KEY]); }

  private directReadAll(): StoredAccount[] {
    const raw = this.vault.readBlob<unknown>(DIRECT_VAULT_KEY);
    return Array.isArray(raw) ? (raw as StoredAccount[]) : [];
  }

  private directWriteAll(list: StoredAccount[]): void {
    this.vault.writeBlob(DIRECT_VAULT_KEY, list);
  }

  private directToPublic(s: DirectAccountSecret): ConnectedAccount & { app: DirectAppId; email?: string; folderPath?: string; caldavUrl?: string; calendarProvider?: DirectAccountSecret["calendarProvider"]; macCalendar?: DirectAccountSecret["macCalendar"] } {
    const label = s.macCalendar ? s.macCalendar.title + " (" + s.macCalendar.source + ")" : s.email || (s.folderPath ? path.basename(s.folderPath) : s.id);
    return {
      id: s.id,
      app: s.app,
      label,
      ...(s.alias ? { alias: s.alias } : {}),
      ...(s.email ? { email: s.email } : {}),
      ...(s.macCalendar ? { macCalendar: s.macCalendar } : {}),
      ...(s.app === "caldav-calendar" && !s.macCalendar ? { caldavUrl: s.caldavUrl, calendarProvider: s.calendarProvider } : {}),
      ...(s.folderPath ? { folderPath: s.folderPath } : {}),
      status: "active",
      connectedAt: s.connectedAt,
    };
  }

  directListPublicAccounts(app?: DirectAppId) {
    const all = this.directReadAll();
    return (app ? all.filter((s) => s.app === app) : all).map((s) => this.directToPublic(s));
  }

  directWebTargets() {
    return this.directReadAll().flatMap(s => {
      const hosts = s.app === "imap-mail" ? [s.imapHost, s.smtpHost] :
        s.app === "caldav-calendar" && s.caldavUrl ? [new URL(s.caldavUrl).hostname] : [];
      if (s.app === "imap-mail") {
        if (s.mailProvider === "gmail") hosts.push(...connectorWebTargets.gmail);
        if (isMicrosoftMail(s.mailProvider)) hosts.push(...connectorWebTargets.outlook);
      }
      if (s.app === "caldav-calendar" && s.calendarProvider === "google") hosts.push(...connectorWebTargets["google-calendar"]);
      if (s.app === "mac-calendar" && s.macCalendar) {
        hosts.push(...connectorWebTargets["google-calendar"], ...connectorWebTargets["icloud-calendar"],
          ...connectorWebTargets.outlook.filter(host => !host.includes("/") || /calendar|events|schedule|meeting/i.test(host)));
      }
      return hosts.flatMap(target => target ? [{ app: s.app, name: s.app, target }] : []);
    });
  }

  private saveServer(app: "imap-mail" | "caldav-calendar" | "mac-calendar" | "dropbox", fields: Omit<StoredAccount, "app" | "id" | "connectedAt">) {
    const list = this.directReadAll();
    const existing = list.find(s => s.app === app && (fields.macCalendarId
      ? s.macCalendarId === fields.macCalendarId : fields.dropbox
      ? s.dropbox?.accountId === fields.dropbox.accountId : !!fields.email && s.email === fields.email));
    const next = {
      ...fields, app, id: existing?.id ?? `dir_${randomBytes(6).toString("hex")}`,
      alias: fields.alias ?? existing?.alias,
      connectedAt: Math.max(Date.now(), (existing?.connectedAt ?? 0) + 1),
    };
    this.directWriteAll(existing ? list.map(s => s === existing ? next : s) : [...list, next]);
    return this.directToPublic(next);
  }

  beginGoogleCalendar(params: Record<string, unknown>, emit: (event: unknown) => void, signal: AbortSignal) {
    return this.googleCalendar.begin(params, emit, signal,
      (email, token, deadline) => verifyGoogleCalendar(email, token, deadline, this.dataDir, this.fixtureFetch));
  }

  finishGoogleCalendar(id: unknown, protect: () => void) {
    const enrolled = this.googleCalendar.take(id);
    const caldavUrl = googleCalendarUrl(enrolled.email);
    protect();
    return this.saveServer("caldav-calendar", { ...enrolled, calendarProvider: "google", caldavUrl });
  }

  finishMacCalendar(token: unknown, alias: unknown, protect: () => void) {
    const enrolled = this.macCalendar.take(token);
    protect();
    return this.saveServer("mac-calendar", { ...enrolled, alias: cleanAlias(alias) });
  }

  finishDropbox(id: unknown, protect: () => void) {
    const enrolled = this.dropbox.take(id);
    protect();
    return this.saveServer("dropbox", enrolled);
  }

  finishMicrosoft(id: unknown, protect: () => void) {
    const enrolled = this.microsoft.take(id);
    protect();
    return this.saveServer("imap-mail", { ...enrolled, ...resolveDirectServers(enrolled) });
  }

  directUpsertAccount(params: Record<string, unknown>) {
    const app = String(params.app) as DirectAppId;
    if (app === "mac-calendar") throw new Error("Confirm this calendar on the Mac.");
    if (app === "dropbox") throw new Error("Sign in to Dropbox to add this account.");
    const email = typeof params.email === "string" ? params.email.trim().toLowerCase() : undefined;
    const folderPath = typeof params.folderPath === "string" ? params.folderPath.trim() : undefined;
    const alias = cleanAlias(typeof params.alias === "string" ? params.alias : undefined);
    if (app === "imap-mail" || app === "caldav-calendar") return this.saveServer(app, { ...serverSettings(app, params), alias });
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
    if (app === "imap-mail") this.microsoft.cancel();
    if (app === "caldav-calendar") this.googleCalendar.cancel();
    if (app === "dropbox") this.dropbox.cancel();
    return this.vault.eraseDirectAccounts([accountId]);
  }

  directRemoveAllAccounts(app: DirectAppId): number {
    if (app === "imap-mail") this.microsoft.cancel();
    if (app === "caldav-calendar") this.googleCalendar.cancel();
    if (app === "dropbox") this.dropbox.cancel();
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
    if (app === "imap-mail") return this.verifyTransport({ ...serverSettings(app, params), id: "verify", app, connectedAt: Date.now() }, signal);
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
    return this.verifyTransport(secret, signal);
  }

  async verifyTransport(secret: MailTransportAccount, signal?: AbortSignal) {
    const app = secret.app;
    if (!isDirectMailApp(app)) throw new Error("Unsupported mail app.");
    await authorizeProviderSend();
    try {
      const client = await mailReader(this.dataDir, app, secret, "read", signal);
      try {
        await authorizeProviderSend();
        await client.connect();
        await client.status("INBOX", { messages: true, unseen: true });
      } finally {
        await client.logout().catch(() => client.close());
      }
      if (app === "imap-mail") await verifyMailSubmission(this.dataDir, app, secret, signal);
      return { ok: true };
    } catch (err) {
      throw mailProblem(app, err, true);
    }
  }

  async withAccount<T>(app: DirectAppId, params: Record<string, unknown>,
    ctx: { preparedId?: string; authority?: string; directReview?: (effect: string, owner: string | undefined, payload: Record<string, unknown>, account?: string) => Promise<void> }, work: () => Promise<T>): Promise<T> {
    const check = () => {
      const account = this.directReadAll().find(a => a.app === app && a.id === params.accountId);
      if (app === "mac-calendar" && (!account || account.connectedAt !== params.connectedAt)) {
        throw new Error("The Mac calendar connection changed. Select the calendar again.");
      }
      if (app === "caldav-calendar" && (!account || account.connectedAt !== params.connectedAt)) {
        throw new Error("The CalDAV connection changed. Select the account again.");
      }
      if (app === "dropbox" && (!account || account.connectedAt !== params.connectedAt)) throw dropboxChanged();
      if (!account) throw new Error(app === "icloud-calendar" ? "iCloud Calendar credentials were not found." : "Direct mail account credentials were not found.");
      if (account.connectedAt !== params.connectedAt) throw new Error(app === "icloud-calendar" ? "The iCloud Calendar connection changed. Select the account again." : "The mail connection changed. Select the account again.");
      if (app === "mac-calendar") {
        if (!account.macCalendar || !account.macCalendarId) throw new Error("Reconnect the Mac calendar.");
        return undefined;
      }
      if (params.mac !== undefined || !account.email || (!account.password && !account.microsoft && !account.google && !account.dropbox)) throw new Error("Account credentials were not found.");
      return account.email;
    };
    const owner = check();
    const mail = isDirectMailApp(app);
    if (mail && (params.op === "send" || params.op === "draft")) mailBody((params.args as Record<string, unknown>) ?? {});
    const dropbox = app === "dropbox";
    const effect = mail ? mailEffect(params.op, params.args ?? {}) : dropbox ? dropboxEffect(params) : owner === undefined ? macCalendarEffect(params) : calendarEffect(params, owner);
    const method = mail ? "direct.mailOp" : dropbox ? "direct.dropboxOp" : app === "mac-calendar" ? "direct.macCalendarOp" : "direct.caldavOp";
    if (!ctx.preparedId || !providerAuthority() || ctx.authority !== directBinding(method, params, effect)(ctx.preparedId)) {
      throw new Error("This account operation requires a matching direct connector authorization.");
    }
    if (!ctx.directReview) throw new Error("Missing broker review for this account operation.");
    await ctx.directReview(effect, owner, { ...params, app, ...(!mail && !dropbox && owner !== undefined ? { headers: calendarHeaders(params) } : {}) },
      this.directListPublicAccounts(app).find(({ id }) => id === params.accountId)?.label);
    // Check before even refreshing a token. The same callback and enrollment
    // remain in force for discovery, authentication and every pending send.
    return withCredentialCheck(check, async () => {
      await authorizeProviderSend();
      return work();
    });
  }

  // Only the API access token crosses into mail transports. Re-read after renewals so
  // a concurrent disconnect, account replacement or alias edit cannot be overwritten.
  private async transportAccount(stored: StoredAccount, signal?: AbortSignal): Promise<MailTransportAccount> {
    if (!stored.microsoft) return stored;
    return this.withRefreshLock(stored.id, async () => {
      const current = () => this.directReadAll().find(s => s.app === "imap-mail" && s.id === stored.id && s.connectedAt === stored.connectedAt);
      const row = current();
      if (!row?.microsoft || !isMicrosoftMail(row.mailProvider)) throw new Error("The mail connection changed. Select the account again.");
      const { microsoft, ...settings } = row;
      if (microsoft.expiresAt > Date.now() + 60_000) return { ...settings, accessToken: microsoft.accessToken };
      const renewed = await this.microsoft.refresh(row.mailProvider, microsoft, signal);
      signal?.throwIfAborted();
      const accounts = this.directReadAll();
      const latest = accounts.find(s => s.app === "imap-mail" && s.id === stored.id && s.connectedAt === stored.connectedAt);
      if (latest?.microsoft?.refreshToken !== microsoft.refreshToken) throw new Error("The mail connection changed. Select the account again.");
      latest.microsoft = renewed;
      this.directWriteAll(accounts);
      return { ...settings, accessToken: renewed.accessToken };
    });
  }

  private async forwarded(app: DirectMailAppId, account: MailTransportAccount, original: unknown, signal?: AbortSignal): Promise<OutboundMailAttachment[]> {
    if (original === undefined) return [];
    await authorizeProviderSend();
    const client = await mailReader(this.dataDir, app, account, "read", signal);
    try {
      await authorizeProviderSend();
      await client.connect();
      return await originalFiles(client, original);
    } catch (err) {
      throw mailProblem(app, err);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  /** The message a request describes, with its files. A draft is the same message, kept instead of sent. */
  private async written(app: DirectMailAppId, account: MailTransportAccount, args: Record<string, unknown>, signal?: AbortSignal): Promise<OutboundMail> {
    const inReplyTo = validateMessageId(args.in_reply_to), html = mailHtml(args), text = mailBody(args);
    const message = {
      from: validateMailHeaderValue(account.email ?? "", "from"), to: parseSafeRecipients(args.to, "to", true),
      cc: args.cc ? parseSafeRecipients(args.cc, "cc", false) : [], bcc: args.bcc ? parseSafeRecipients(args.bcc, "bcc", false) : [],
      subject: validateMailHeaderValue(String(args.subject ?? ""), "subject"), text, ...(html ? { html } : {}),
      ...(inReplyTo ? { inReplyTo, references: inReplyTo } : {}),
    };
    const attachments = [...parseBrokerAttachments(args.attachments), ...await this.forwarded(app, account, args.forward, signal)];
    if (attachments.reduce((sum, { content }) => sum + content.length, 0) > MAX_EMAIL_ATTACHMENT_BYTES) throw new Error(MAIL_TOO_LARGE);
    return { ...message, ...(attachments.length ? { attachments } : {}) };
  }

  /** Sends one message. When the server took all of it and then went quiet, Sent Mail can still tell. */
  private async submit(app: DirectMailAppId, account: MailTransportAccount, mail: OutboundMail, signal?: AbortSignal): Promise<Submitted> {
    const messageId = `<${randomUUID()}@${mail.from.split("@").at(-1)}>`, startedAt = Date.now();
    const progress: SendProgress = {}, options = buildSmtpTransportOptions(app, account);
    await authorizeProviderSend();
    let connection: Awaited<ReturnType<typeof mailConnection>>;
    try {
      connection = await mailConnection(this.dataDir, app, options.host, options.port, signal, { protocol: "smtp", onStop: () => { progress.stopped = true; } }, account);
    } catch (error) {
      if (isPermissionRefusal(error)) throw error;
      return { failure: progress.stopped ? "stopped" : "connection" };
    }
    const transport = nodemailer.createTransport({ ...options, connection });
    watchHandover(transport, progress);
    let result: Submitted;
    try { result = await submitMail(transport, { ...mail, messageId }, progress); }
    finally {
      transport.close();
      connection.destroy();
    }
    if (!("failure" in result)) return result;
    // How a connection on this computer ended says something about its ports, so Bridge has one answer for all of it.
    if (app === "proton-mail" && result.failure === "interrupted") return { failure: "connection" };
    if (result.failure !== "unconfirmed") return result;
    const there = await this.lookInSentMail(app, account, { messageId, subject: mail.subject, to: mail.to, startedAt }, signal);
    return there ? { found: messageId } : there === false && keepsAllSent(app, account) ? { failure: "missing" } : result;
  }

  /** Whether a message this app just wrote is in Sent Mail. Nothing when that can't be found out. */
  private async lookInSentMail(app: DirectMailAppId, account: MailTransportAccount, sent: SentMessage, signal?: AbortSignal): Promise<boolean | undefined> {
    const deadline = AbortSignal.timeout(SENT_MAIL_MS);
    try {
      const client = await mailReader(this.dataDir, app, account, "search", signal ? AbortSignal.any([signal, deadline]) : deadline);
      try {
        await authorizeProviderSend();
        await client.connect();
        return await isInSentMail(client, { ...sent, renamed: isMicrosoftMail(account.mailProvider) });
      } finally { await client.logout().catch(() => client.close()); }
    } catch { return undefined; } // The person hears that nobody can tell, which is what a failed look means.
  }

  submissionAccepted(accountId: unknown, effectId: unknown): boolean {
    return typeof effectId === "string" && this.directReadAll().some(row =>
      row.id === accountId && row.submissions?.includes(effectId));
  }

  async directMailOp(params: Record<string, unknown>, signal?: AbortSignal) {
    const app = String(params.app) as DirectMailAppId;
    const accountId = String(params.accountId ?? "");
    const op = String(params.op ?? "");
    const args = (params.args as Record<string, unknown>) ?? {};
    const stored = this.directReadAll().find((s) => s.app === app && s.id === accountId);
    if (stored && stored.connectedAt !== params.connectedAt) throw new Error("The mail connection changed. Select the account again.");
    // The app has the answer in its own encrypted copy. It passed the same checks as the read it stands for, and nothing goes out.
    if (stored && params.kept === true && mailEffect(op, args) === "read") return true;
    const acct = stored && await this.transportAccount(stored, signal);
    if (!acct?.email || (!acct.password && !acct.accessToken)) throw new Error("Direct mail account credentials were not found.");
    // Whatever is asked for, a body that isn't text stops it before any connection.
    mailBody(args);

    if (op === "send") {
      const result = await this.submit(app, acct, await this.written(app, acct, args, signal), signal);
      const id = args.deliveryEffectId;
      if (typeof id === "string" && id.length <= 128 && tookAll(result)) {
        const accounts = this.directReadAll();
        const row = accounts.find(a => a.id === accountId && a.app === app && a.connectedAt === params.connectedAt);
        if (row) {
          row.submissions = [...(row.submissions ?? []), id].slice(-256);
          this.directWriteAll(accounts);
        }
      }
      return result;
    }

    // Files of another message are read over a connection of their own, so the draft is written before this one opens.
    const draft = op === "draft" ? await rawMail(await this.written(app, acct, args, signal)) : undefined;
    await authorizeProviderSend();
    try {
    const client = await mailReader(this.dataDir, app, acct, op, signal);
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
      if (op === "overview") return await mailOverview(client, args);
      if (op === "download") return await downloadMail(client, args);
      const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
      if (op === "search") {
        const rows = await searchMessages(client, args);
        return Array.isArray(args.previews_except) ? await withPreviews(client, folder, rows, args.previews_except) : rows;
      }
      if (draft) {
        const placement = await mailPlacement(client, "draft", undefined);
        await authorizeProviderSend();
        assertReviewedPlacement(placement, args.reviewedPlacement as MailPlacement | undefined);
        if (!await client.append(placement.folder, draft, ["\\Draft", "\\Seen"])) throw new Error("Saving the draft was not confirmed. Check the folder before retrying.");
        return { folder: placement.folder };
      }
      if (op === "read" || op === "readBatch" || op === "attachment") {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          await authorizeProviderSend();
          if (op === "readBatch") {
            const uids = parseReadUids({ uids: args.uids });
            return await readMailBodies(client, uids, args.uid_validity);
          }
          const uid = Number(args.uid);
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
      throw mailProblem(app, err);
    }
  }

  private async googleAccessToken(account: StoredAccount, signal?: AbortSignal) {
    return this.withRefreshLock(account.id, async () => {
      const same = (item: StoredAccount) => item.app === "caldav-calendar" && item.id === account.id &&
        item.connectedAt === account.connectedAt && item.calendarProvider === "google" && item.caldavUrl === account.caldavUrl;
      const tokens = this.directReadAll().find(same)?.google;
      const changed = () => new Error("The Google calendar changed. Select the account again.");
      if (!tokens) throw changed();
      if (tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
      const renewed = await this.googleCalendar.refresh(tokens, signal);
      signal?.throwIfAborted();
      const accounts = this.directReadAll();
      const latest = accounts.find(same);
      if (latest?.google?.refreshToken !== tokens.refreshToken) throw changed();
      latest.google = renewed;
      this.directWriteAll(accounts);
      return renewed.accessToken;
    });
  }

  /** For the broker's own requests to Dropbox. The token never crosses to the runtime. */
  async dropboxAccess({ accountId, connectedAt }: Pick<DropboxRequest, "accountId" | "connectedAt">, signal: AbortSignal, roots?: DropboxRoots) {
    return this.withRefreshLock(accountId, async () => {
      const same = (item: StoredAccount) => item.app === "dropbox" && item.id === accountId && item.connectedAt === connectedAt;
      const tokens = this.directReadAll().find(same)?.dropbox;
      if (!tokens) throw dropboxChanged();
      let next = tokens.expiresAt > Date.now() + 60_000 ? tokens : await this.dropbox.refresh(tokens, signal);
      signal.throwIfAborted();
      if (roots) next = { ...next, ...roots };
      if (next !== tokens) {
        const accounts = this.directReadAll();
        const latest = accounts.find(same);
        if (latest?.dropbox?.refreshToken !== tokens.refreshToken) throw dropboxChanged();
        latest.dropbox = next;
        this.directWriteAll(accounts);
      }
      return { token: next.accessToken, root: next.root, home: next.home };
    });
  }

  async directDropboxOp(params: Record<string, unknown>, signal: AbortSignal) {
    const request = checkedDropboxRequest(params);
    const run = async (roots?: DropboxRoots) => {
      const session = new DropboxSession(dropboxFetch(this.dataDir, this.fixtureFetch), await this.dropboxAccess(request, signal, roots), signal);
      return changesDropbox(request) ? changeDropbox(session, request) : readDropbox(session, request);
    };
    try {
      return await run();
    } catch (error) {
      // The person joined or left a team. Paths start from another folder now, so follow it once.
      // Dropbox refused the request, so a change has not been made and is checked again under the new folder.
      if (!(error instanceof DropboxRootChanged) || (request.op === "list" && request.cursor)) throw error;
      return run(error.roots);
    }
  }

  discoverCalDav(url: string, signal: AbortSignal) {
    return discoverCalDavService(url, this.dataDir, this.fixtureFetch, signal);
  }

  async directMacCalendarOp(params: Record<string, unknown>, signal: AbortSignal) {
    const account = this.directReadAll().find(s => s.app === "mac-calendar" && s.id === params.accountId);
    if (!account?.macCalendarId || account.connectedAt !== params.connectedAt) throw new Error("The Mac calendar connection changed.");
    return this.macCalendar.execute(account.macCalendarId, params, signal);
  }

  async directCaldavOp(params: Record<string, unknown>, signal?: AbortSignal) {
    if (typeof params.body === "string" && Buffer.byteLength(params.body) > MAX_STANDARD_BODY_BYTES) throw new Error("Calendar body exceeds 2 MiB.");
    const app = params.app ?? "icloud-calendar";
    if (app !== "caldav-calendar" && app !== "icloud-calendar") throw new Error("Unsupported calendar app.");
    let credentials: { email: string; password: string } | undefined;
    let google: StoredAccount | undefined;
    if (params.verifyCredentials !== undefined) {
      if (params.method !== "PROPFIND") throw new Error("Verification only supports a calendar discovery request.");
      if (!hasExplicitVerifyCredentials(params.verifyCredentials)) {
        throw new Error("Provide both email and password to verify the calendar.");
      }
      credentials = params.verifyCredentials;
    } else {
      const accountId = String(params.accountId ?? "");
      const acct = this.directReadAll().find((s) => s.app === app && s.id === accountId);
      if (acct && (typeof params.connectedAt !== "number" || acct.connectedAt !== params.connectedAt)) {
        throw new Error("The calendar connection changed. Select the account again.");
      }
      if (app === "caldav-calendar" && acct?.calendarProvider === "google" && acct.email &&
          acct.google && acct.caldavUrl === googleCalendarUrl(acct.email)) {
        google = acct;
      } else if (hasExplicitVerifyCredentials(acct)) credentials = acct;
      else throw new Error("Calendar credentials were not found.");
    }
    // A runtime request cannot replace the enrolled provider, username or server.
    const profile = app === "caldav-calendar" && credentials ? serverSettings(app, { ...credentials }, params.verifyCredentials === undefined) : undefined;
    if (profile && !("caldavUrl" in profile)) throw new Error("Missing calendar address.");
    const base = profile ? assertCalDavBase(profile.caldavUrl) : google?.caldavUrl;
    const url = base ? String(params.url ?? base) : assertSafeICloudUrl(String(params.url ?? "https://caldav.icloud.com/"));
    const method = String(params.method ?? "PROPFIND").toUpperCase();
    if (!CALDAV_ALLOWED_METHODS.has(method)) {
      throw new Error(`Broker refused disallowed CalDAV method: ${method}`);
    }
    const headers = calendarHeaders(params);
    if (method === "DELETE") {
      if (profile?.calendarProvider === "outlook") throw new Error("DavMail cannot verify the version for deletion. Delete the event in Outlook.");
      if (!base) assertICloudEventUrl(url);
      if (!isStrongEventTag(headers["if-match"])) throw new Error("Calendar deletion requires the reviewed event version.");
    } else if (method === "PUT") {
      if (!base) assertICloudEventUrl(url);
      const createOnly = headers["if-none-match"] === "*";
      if (google && createOnly) throw new Error("Google CalDAV does not support safe event creation. Create the event in Google Calendar.");
      if (!createOnly && !isStrongEventTag(headers["if-match"])) {
        throw new Error("Calendar updates require the reviewed event version or create-only precondition.");
      }
    }
    if (google) {
      if (method === "PROPFIND" || method === "REPORT") assertCalDavUrl(base, url);
      else assertCalDavEventUrl(base, url);
      headers["authorization"] = "Bearer " + await this.googleAccessToken(google, signal);
    } else if (credentials) {
      const login = profile?.calendarUsername ?? credentials.email;
      headers["authorization"] = "Basic " + Buffer.from(login + ":" + credentials.password).toString("base64");
    } else throw new Error("Calendar credentials were not found.");
    headers["user-agent"] = "Unswitch/1.0";
    const body = typeof params.body === "string" ? params.body : undefined;
    if (base) return fetchCalDavCalendar(base, url, method, headers, body, this.fixtureFetch, signal, this.dataDir);
    return fetchICloudCalendar(url, method, headers, body, this.fetchCalendar, signal);
  }
}
