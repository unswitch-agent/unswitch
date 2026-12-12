import { directAttachmentReader } from "./read-attachments.ts";
import type { submitMail } from "../../broker/direct-accounts.ts";
import type { downloadMailPart } from "../../broker/direct-mail-transport.ts";
import { formatRecipients, parseSafeRecipients, type Mailbox } from "../../../shared/mail-address.ts";
export { parseSafeRecipients } from "../../../shared/mail-address.ts";
import { type MailPlacement, type searchMessages } from "./imap-operations.ts";
import {
  type DirectMailAppId,
  MAIL_PROFILES,
  validateMailHeaderValue,
  validateMessageId,
} from "./mail-rules.ts";
export {
  type DirectMailAppId,
  isDirectMailApp,
  resolveMailEndpoints,
  validateLoopbackHost,
  validateMailHeaderValue,
  validateMessageId,
  validatePort,
} from "./mail-rules.ts";
import { htmlText, pickRicherEmailBody } from "../../html-text.ts";
// Direct local IMAP/SMTP connector for iCloud Mail, Proton Mail (via local Proton Mail Bridge),
// and Yahoo Mail. All live IMAP/SMTP network calls and credential injection run exclusively inside
// the outside Vault Broker (`server/broker/direct-accounts.ts` and `server/broker/direct-mail-transport.ts`).

import { createHash } from "node:crypto";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { formatBytes } from "../../../shared/format.ts";
import { recipientSendScopes } from "../../../shared/sensitive-changes.ts";
import { getBrokerClient } from "../../broker/client.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { resolveEmailAttachments, storeChatFile } from "../../store/chat-files.ts";
import { emit, save, user } from "../../store/db.ts";
import { buildSingleActionCard, folderAudienceField } from "../review-card.ts";
import { sourceForAccount } from "../access.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { MAX_STANDARD_BODY_BYTES } from "../../security/http-gateway.ts";
import {
  type DirectAccountSecret,
  directAccountReads,
  directChangeReads,
  directSources,
  resolveDirectAccounts,
  reviewDirectAction,
  secretDisplayLabel,
  touchDirectUsed,
} from "./store.ts";

const MAX_OUTBOUND_MAIL_BYTES = MAX_STANDARD_BODY_BYTES;

function explainMailError(app: DirectMailAppId, err: unknown, _secret?: Partial<DirectAccountSecret>): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (/auth|login|password|credentials|invalid|rejected|535|no\b.*failed/.test(lower)) {
    if (app === "icloud-mail") {
      return new Error("iCloud Mail rejected the sign-in. Use your Apple ID email and an Apple App-Specific Password generated at account.apple.com (not your regular Apple password).");
    }
    if (app === "yahoo-mail") {
      return new Error("Yahoo Mail rejected the sign-in. Use your Yahoo email and a Yahoo App Password generated in Yahoo Account Security (regular passwords are blocked for IMAP).");
    }
    return new Error("Proton Mail Bridge rejected the sign-in. Copy the Bridge email and Bridge password from the Proton Mail Bridge app (not your regular Proton account password).");
  }
  if (app === "proton-mail") {
    // Return one uniform message for loopback socket/TLS/protocol errors so Bridge setup cannot act as a local port oracle.
    return new Error("Could not connect to Proton Mail Bridge on the configured local address. Make sure Proton Mail Bridge is running and check its IMAP/SMTP ports and TLS settings.");
  }
  if (/econnrefused|ehostunreach|enotfound|etimedout|timeout/.test(lower)) {
    return new Error(`Could not reach ${MAIL_PROFILES[app].name}. Check your internet connection and try again.`);
  }
  const firstLine = raw.split("\n")[0].slice(0, 300).trim();
  return new Error(firstLine ? wrapUntrusted("mail-error", firstLine, MAIL_PROFILES[app].name) : `${MAIL_PROFILES[app].name} reported a problem.`);
}

async function brokerMailOp<T>(
  app: DirectMailAppId,
  secret: DirectAccountSecret,
  op: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await getBrokerClient().call<T>("direct.mailOp", {
      app,
      accountId: secret.id,
      connectedAt: secret.connectedAt,
      op,
      args,
    }, { signal });
  } catch (err) {
    throw explainMailError(app, err, secret);
  }
}

/** Verifies IMAP credentials live inside the Vault Broker before saving a direct mail account. */
export async function verifyDirectMailAccount(app: DirectMailAppId, secret: DirectAccountSecret): Promise<void> {
  try {
    await getBrokerClient().call("direct.verifyMail", {
      app,
      email: secret.email,
      password: secret.password,
      imapHost: secret.imapHost,
      bridgeCertificate: secret.bridgeCertificate,
      imapPort: secret.imapPort,
      smtpHost: secret.smtpHost,
      smtpPort: secret.smtpPort,
    });
  } catch (err) {
    throw explainMailError(app, err, secret);
  }
}

const stripHtml = (html: string) => htmlText(html).text;

/** Builds the complete ToolSpec list for one connected direct mail app. */
export function buildDirectMailTools(app: DirectMailAppId): ToolSpec[] {
  const profile = MAIL_PROFILES[app];
  const p = profile.prefix;
  const reader = directAttachmentReader(app, async (account, { folder, uid, uid_validity, part }, signal) => {
    const result = await brokerMailOp<Awaited<ReturnType<typeof downloadMailPart>>>(app, account, "attachment",
      { folder, uid, uid_validity, part }, signal);
    return Buffer.from(result.data, "base64");
  });

  const accountParam = opt(
    str({
      description: `Optional ${profile.name} account email or label when multiple ${profile.name} accounts are connected.`,
    }),
  );

  const accountHint = (args: Record<string, unknown>) => {
    try {
      const matched = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
      return secretDisplayLabel(matched);
    } catch {
      return typeof args.account === "string" && args.account.trim() ? args.account.trim() : undefined;
    }
  };

  function messageTarget(args: Record<string, unknown>) {
    const [account] = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true });
    return JSON.stringify([account.id, account.connectedAt, account.email, args.folder ?? "INBOX", args.uid_validity, args.uid]);
  }

  async function placementTarget(args: Record<string, unknown>, ctx: ToolContext, operation: "draft" | "update" | "delete") {
    const identity = messageTarget(args);
    const action = operation === "draft" ? "draft" : operation === "delete" ? "trash" : String(args.action).trim().toLowerCase();
    if (operation === "delete" && args.permanently_delete === true) return identity;
    if (operation === "update" && !["archive", "move"].includes(action)) return identity;
    const conn = user(ctx.userId).connections.find(c => c.app === app);
    if (conn?.state !== "ready" || conn.access === "read") return identity;
    const [account] = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true });
    const placement = await brokerMailOp<MailPlacement>(app, account, "placement", { action, destination_folder: args.destination_folder });
    if (!placement?.folder || !["share", "delete"].includes(placement.kind)) throw new Error("Could not verify the destination folder.");
    return JSON.stringify({ identity, placement });
  }
  const reviewedPlacement = (ctx: ToolContext): MailPlacement | undefined =>
    ctx.reviewedTarget ? JSON.parse(ctx.reviewedTarget)?.placement : undefined;

  function placementCard(ctx: ToolContext, options: Parameters<typeof buildSingleActionCard>[0]) {
    const placement = reviewedPlacement(ctx);
    const card = buildSingleActionCard(placement ? { ...options, args: { ...options.args, destination_folder: placement.folder } } : options);
    if (placement) card.fields.push(folderAudienceField(placement.folder, user(ctx.userId).settings.locale));
    return card;
  }

  function resolveSendAttachments(args: Record<string, unknown>, ctx: ToolContext) {
    const additional = args.additional_file_ids;
    if (additional !== undefined && !Array.isArray(additional)) {
      throw new Error("Provide additional_file_ids as a list of file IDs.");
    }
    const rawIds = [
      ...(args.file_id !== undefined ? [args.file_id] : []),
      ...(additional ?? []),
    ];
    if (!rawIds.length) return [];
    const unique = [...new Set(rawIds)];
    if (unique.length > 10) throw new Error("Choose up to ten email attachments.");
    const locale = user(ctx.userId).settings.locale;
    const files = resolveEmailAttachments(ctx.userId, ctx.chatId, unique, locale, MAX_EMAIL_ATTACHMENT_BYTES);
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      throw new Error(`Email attachments may total up to 20 MiB (selected: ${formatBytes(totalBytes)}).`);
    }
    return files;
  }

  function sendAttachmentTarget(args: Record<string, unknown>, ctx: ToolContext) {
    const [account] = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true });
    const files = resolveSendAttachments(args, ctx).map(f => ({
      file_id: f.id,
      name: f.name,
      mimetype: f.mimetype,
      bytes: f.bytes,
      sha256: f.sha256,
    }));
    return JSON.stringify([account.id, account.connectedAt, files]);
  }

  return [
    {
      name: `${p}_list_folders`,
      label: `List ${profile.name} folders`,
      app,
      live: true,
      description: `List mailboxes/folders (such as INBOX, Sent, Drafts, Archive, Trash) and unread counts in ${profile.name}.`,
      parameters: obj({ account: accountParam }),
      running: () => `Checking ${profile.name} folders`,
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "List mail folders", args, "all"),
      review: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, profile.name, args.account);
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];
        for (const acct of accounts) {
          const rows = (
            await brokerMailOp<{ path: string; specialUse?: string; unseen?: number; messages?: number }[]>(
              app,
              acct,
              "listFolders",
            )
          ).map((b) => {
            const counts = b.messages !== undefined ? ` (${b.unseen ?? 0} unread / ${b.messages} total)` : "";
            return `- ${b.path}${b.specialUse ? ` [${b.specialUse}]` : ""}${counts}`;
          });
          const section = `${accounts.length > 1 ? `## ${secretDisplayLabel(acct)}\n` : ""}${rows.join("\n") || "(no folders)"}`;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("mail", sections.join("\n\n"), profile.name),
          ...(accounts.length > 1 ? { accountEvidence } : {}),
          summary: `Listed ${profile.name} folders`,
        };
      },
    },
    {
      name: `${p}_search`,
      label: `Search ${profile.name}`,
      app,
      live: true,
      description: `Search or list messages in ${profile.name}. Leave filters empty to list recent messages from INBOX. Returns message UIDs you can pass to ${p}_read.`,
      parameters: obj({
        folder: opt(str({ description: "Mailbox path (default: INBOX)." })),
        query: opt(str({ description: "Text to search for in subject or body." })),
        from: opt(str({ description: "Filter by sender name or email." })),
        subject: opt(str({ description: "Filter by subject text." })),
        unread_only: opt(str({ description: "Set to 'true' to show only unread messages." })),
        since: opt(str({ description: "Only messages on or after this YYYY-MM-DD date." })),
        limit: opt(int({ description: "Maximum messages to return (default 20, max 50)." })),
        account: accountParam,
      }),
      running: (a) => `Searching ${profile.name}${a.query ? ` for “${String(a.query).slice(0, 40)}”` : ""}`,
      sources: (args) => directSources(app, args.account, "all"),
      accountReads: (args) => directAccountReads(app, "Search mail", args, "all"),
      review: (args, ctx) => {
        let accountId: string | undefined;
        try {
          const accts = resolveDirectAccounts(app, profile.name, args.account);
          if (accts.length === 1) accountId = accts[0].id;
        } catch {
          // Handled during accountReads / run.
        }
        return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, accountId, searchArgs: args });
      },
      run: async (args, ctx) => {
        const accounts = resolveDirectAccounts(app, profile.name, args.account);
        const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
        let totalFound = 0;
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];

        for (const acct of accounts) {
          const items = await brokerMailOp<Awaited<ReturnType<typeof searchMessages>>>(app, acct, "search", args);
          totalFound += items.length;
          const header = accounts.length > 1 ? `## ${secretDisplayLabel(acct)} (${folder})\n` : `Folder: ${folder}\n`;
          const body = items.length
            ? items
                .map(
                  (m) =>
                    `- UID ${m.uid} (UID validity ${m.uidValidity})${m.unread ? " [UNREAD]" : ""}${m.flagged ? " [STARRED]" : ""} | ${m.date} | From: ${m.from} | Subject: ${m.subject}`,
                )
                .join("\n")
            : "(no matching messages)";
          const section = header + body;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }

        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("mail", sections.join("\n\n"), profile.name),
          ...(accounts.length > 1 ? { accountEvidence } : {}),
          summary: totalFound ? `Found ${totalFound} ${totalFound === 1 ? "message" : "messages"}` : "No messages matched",
        };
      },
    },
    {
      name: `${p}_read`,
      label: `Read ${profile.name} message`,
      app,
      live: true,
      description: `Read the full content, headers, and attachment list of one ${profile.name} message by UID.`,
      parameters: obj({
        uid: int({ description: "Message UID returned by search." }),
        uid_validity: str({ description: "Mailbox generation returned with the search result." }),
        folder: opt(str({ description: "Mailbox path (default: INBOX)." })),
        account: accountParam,
      }),
      running: () => `Reading message in ${profile.name}`,
      sources: (args) => directSources(app, args.account, "single"),
      accountReads: (args) => directAccountReads(app, "Read message", args, "single"),
      review: (args, ctx) => {
        let accountId: string | undefined;
        try {
          accountId = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0].id;
        } catch {
          // Handled during accountReads / run.
        }
        return reviewDirectAction(ctx.userId, app, null, undefined, {
          ...ctx,
          accountId,
          searchArgs: typeof args.folder === "string" && args.folder.trim() ? { folder: args.folder } : undefined,
        });
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const uid = Number(args.uid);
        if (!Number.isInteger(uid) || uid <= 0) throw new Error("Provide a valid positive message UID.");
        const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";

        const formatReadMessage = (parsed: {
          from: string;
          to: string;
          cc: string;
          subject: string;
          date: string;
          messageId: string;
          text: string;
          html: string;
          uidValidity?: string;
          attachments: { part?: string; filename?: string; contentType?: string; size?: number }[];
        }) => {
          reader.observe(ctx, acct, folder, uid, parsed);
          const plainPart = parsed.text.trim();
          const htmlPart = parsed.html ? stripHtml(parsed.html) : "";
          const bodyRaw = pickRicherEmailBody(plainPart, htmlPart) || "(empty message body)";
          const cappedBody = bodyRaw.length > 60_000 ? `${bodyRaw.slice(0, 60_000)}\n\n[Message truncated at 60,000 characters.]` : bodyRaw;
          const attachments = parsed.attachments.map((a) => `${a.filename || "unnamed"} (part ${a.part}, ${a.contentType}, ${a.size} bytes)`);
          return [
            `Account: ${secretDisplayLabel(acct)}`,
            `Folder: ${folder} | UID: ${uid} | UID validity: ${parsed.uidValidity}`,
            `From: ${parsed.from || "(unknown)"}`,
            ...(parsed.to ? [`To: ${parsed.to}`] : []),
            ...(parsed.cc ? [`Cc: ${parsed.cc}`] : []),
            `Date: ${parsed.date || "(unknown)"}`,
            `Subject: ${parsed.subject || "(no subject)"}`,
            ...(parsed.messageId ? [`Message-ID: ${parsed.messageId}`] : []),
            ...(attachments.length ? [`Attachments: ${attachments.join(", ")}`] : []),
            "",
            cappedBody,
          ].join("\n");
        };

        const text = formatReadMessage(
          await brokerMailOp<{
            from: string;
            to: string;
            cc: string;
            subject: string;
            date: string;
            messageId: string;
            text: string;
            html: string;
            uidValidity?: string;
            attachments: { part?: string; filename?: string; contentType?: string; size?: number }[];
          }>(app, acct, "read", { folder, uid, uid_validity: args.uid_validity }),
        );

        touchDirectUsed(ctx.userId, app);
        return { text: wrapUntrusted("mail", text, profile.name), summary: `Read message in ${profile.name}` };
      },
    },
    reader.tool,
    {
      name: `${p}_download_attachment`, label: `Download ${profile.name} attachment`, app, live: true,
      description: "Only on an explicit request to keep a file, save one attachment to Files (20 MiB). For analysis use the temporary read tool.",
      parameters: obj({ account: accountParam, folder: opt(str()), uid: int(), uid_validity: str(), part: str() }),
      running: () => "Downloading mail attachment",
      sources: (args) => directSources(app, args.account, "single"),
      accountReads: args => directAccountReads(app, "Download mail attachment", args, "single"),
      review: (args, ctx) => {
        let accountId: string | undefined;
        try {
          accountId = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0].id;
        } catch {
          // Handled during accountReads / run.
        }
        return reviewDirectAction(ctx.userId, app, null, undefined, {
          ...ctx,
          accountId,
          searchArgs: typeof args.folder === "string" && args.folder.trim() ? { folder: args.folder } : undefined,
        });
      },
      run: async (args, ctx, signal) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const folder = String(args.folder || "INBOX");
        const data = await brokerMailOp<Awaited<ReturnType<typeof downloadMailPart>>>(app, acct, "attachment", {
          folder,
          uid: args.uid,
          part: args.part,
          uid_validity: args.uid_validity,
        });
        signal?.throwIfAborted();
        const artifact = storeChatFile(user(ctx.userId), ctx.chatId, data.filename, data.mime, Buffer.from(data.data, "base64"), "connector");
        emit(ctx.userId, { type: "artifact", artifact });
        save();
        return {
          artifactId: artifact.id,
          text: wrapUntrusted("mail", `Ready to download: ${artifact.title} (file_id: ${artifact.id}).`, profile.name),
          summary: "Attachment ready to download",
        };
      },
    },
    {
      name: `${p}_send`,
      targetIdentity: (args, ctx) => sendAttachmentTarget(args, ctx),
      label: `Send ${profile.name} email`,
      app,
      live: true,
      description: `Send an email from ${profile.name}. Optionally attach uploaded files or chat-generated files/podcast audio via file_id (up to 10 attachments, 20 MiB total).`,
      parameters: obj({
        to: str({ description: "Recipient email address(es), comma-separated." }),
        subject: str({ description: "Email subject line." }),
        body: str({ description: "Plain text body of the email." }),
        cc: opt(str({ description: "Optional CC email address(es), comma-separated." })),
        bcc: opt(str({ description: "Optional BCC email address(es), comma-separated." })),
        in_reply_to: opt(str({ description: "Optional Message-ID header when replying to an existing thread." })),
        file_id: opt(str({ description: "Optional file_id of an uploaded file, generated document, or generated podcast recording in this chat to attach." })),
        additional_file_ids: opt(arr(str({ description: "Optional additional file_ids from this chat to attach (up to 10 total, 20 MiB max)." }))),
        account: accountParam,
      }),
      running: (a) => `Sending email via ${profile.name}${a.to ? ` to ${String(a.to).slice(0, 40)}` : ""}`,
      sources: (args) => directSources(app, args.account, "single"),
      disclosurePayload: (args, ctx) => {
        const { account: _localSelector, ...payload } = args;
        try {
          const files = resolveSendAttachments(args, ctx);
          if (!files.length) return payload;
          return {
            ...payload,
            attachments: files.map(f => ({
              name: f.name,
              mimetype: f.mimetype,
              source: f.source,
              ...(f.inspectableText ? { content: f.inspectableText } : {}),
            })),
          };
        } catch {
          return payload;
        }
      },
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let toList: Mailbox[];
        let ccList: Mailbox[];
        let bccList: Mailbox[];
        let subject: string;
        let inReplyTo: string | undefined;
        let files: ReturnType<typeof resolveSendAttachments>;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
          toList = parseSafeRecipients(args.to, "to", true);
          ccList = args.cc ? parseSafeRecipients(args.cc, "cc") : [];
          bccList = args.bcc ? parseSafeRecipients(args.bcc, "bcc") : [];
          subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
          inReplyTo = validateMessageId(args.in_reply_to);
          files = resolveSendAttachments(args, ctx);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid email parameters." };
        }
        const scopes = recipientSendScopes([toList, ccList, bccList]);
        return reviewDirectAction(
          ctx.userId,
          app,
          "send",
          () => {
            const summaryArgs = {
              to: formatRecipients(toList),
              ...(ccList.length ? { cc: formatRecipients(ccList) } : {}),
              ...(bccList.length ? { bcc: formatRecipients(bccList) } : {}),
              ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
              subject,
              body: String(args.body ?? ""),
              ...(files.length
                ? {
                    attachments: files.map(f => ({
                      file_id: f.id,
                      name: f.name,
                      mimetype: f.mimetype,
                      bytes: f.bytes,
                      sha256: f.sha256,
                      source: f.sourceLabel,
                    })),
                  }
                : {}),
            };
            const fullDetails = files.length
              ? {
                  ...summaryArgs,
                  attachments: files.map(f => ({
                    file_id: f.id,
                    name: f.name,
                    mimetype: f.mimetype,
                    bytes: f.bytes,
                    sha256: f.sha256,
                    source: f.sourceLabel,
                    ...(f.inspectableText ? { content: f.inspectableText } : {}),
                  })),
                }
              : summaryArgs;
            return buildSingleActionCard({
              kind: "send",
              app,
              targetName: profile.name,
              actionLabel: files.length ? "Send email with attachment" : "Send email",
              account: accountHint(args),
              args: summaryArgs,
              details: fullDetails,
            });
          },
          {
            ...ctx,
            sendsContent: true,
            opaqueContent: files.some(f => f.opaque),
            accountId: acct.id,
            sensitive: scopes,
          },
        );
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const toList = parseSafeRecipients(args.to, "to", true);
        const ccList = args.cc ? parseSafeRecipients(args.cc, "cc") : [];
        const bccList = args.bcc ? parseSafeRecipients(args.bcc, "bcc") : [];
        const subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
        const inReplyTo = validateMessageId(args.in_reply_to);
        const body = String(args.body ?? "");
        if (Buffer.byteLength(body, "utf8") > MAX_OUTBOUND_MAIL_BYTES) throw new Error("Email body exceeds the 2 MiB limit.");
        const files = resolveSendAttachments(args, ctx);
        const currentTarget = JSON.stringify([
          acct.id,
          acct.connectedAt,
          files.map(f => ({ file_id: f.id, name: f.name, mimetype: f.mimetype, bytes: f.bytes, sha256: f.sha256 })),
        ]);
        if (ctx.reviewedTarget !== undefined && currentTarget !== ctx.reviewedTarget) {
          throw new Error("The email account or attachment changed. Review the send again.");
        }
        const attachments = files.map(f => {
          const data = f.readBytes();
          if (data.length !== f.bytes || createHash("sha256").update(data).digest("hex") !== f.sha256) {
            throw new Error("The attachment changed. Review the send again.");
          }
          return {
            filename: f.name,
            contentType: f.mimetype,
            contentBase64: data.toString("base64"),
            sha256: f.sha256,
          };
        });
        const info = await brokerMailOp<Awaited<ReturnType<typeof submitMail>>>(app, acct, "send", {
          to: toList,
          cc: ccList,
          bcc: bccList,
          subject,
          body,
          in_reply_to: inReplyTo,
          ...(attachments.length ? { attachments } : {}),
        });
        const pt = user(ctx.userId).settings.locale === "pt-BR";
        if ("failure" in info) {
          if (info.failure === "recipients") throw new Error(pt ? "O servidor recusou todos os destinatários." : "The mail server rejected all recipients.");
          throw new Error(pt ? "O envio não foi confirmado. Confira o estado dos destinatários antes de tentar novamente."
            : "Mail submission could not be confirmed. Check recipient status before retrying.");
        }
        touchDirectUsed(ctx.userId, app);
        const partial = info.visible.rejected.length + info.visible.unconfirmed.length + info.blind.rejected + info.blind.unconfirmed > 0;
        const summary = partial
          ? (pt ? "O servidor não confirmou todos os destinatários" : "The mail server did not confirm all recipients")
          : (pt ? "O servidor aceitou a mensagem para todos os destinatários" : "The mail server accepted the message for all recipients");
        const labels = pt ? { accepted: "Aceitos", rejected: "Recusados", unconfirmed: "Sem confirmação" }
          : { accepted: "Accepted", rejected: "Rejected", unconfirmed: "Unconfirmed" };
        const lines = [summary];
        for (const status of ["accepted", "rejected", "unconfirmed"] as const) {
          const entries = [...info.visible[status]];
          if (info.blind[status]) entries.push(`${pt ? "Cco" : "Bcc"} (${info.blind[status]})`);
          if (entries.length) lines.push(`${labels[status]}: ${entries.join(", ")}`);
        }
        lines.push(`Message-ID: ${info.messageId}`);
        if (partial) lines.push(pt ? "Confira os destinatários antes de tentar novamente. Não reenvie a quem já foi aceito."
          : "Check the recipient results before retrying. Do not resend to accepted recipients.");
        return { text: lines.join("\n"), summary };
      },
    },
    {
      name: `${p}_draft`,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${p}_draft`, args),
      targetReadsAccount: true,
      targetIdentity: (args, ctx) => placementTarget(args, ctx, "draft"),
      label: `Save ${profile.name} draft`,
      app,
      live: true,
      description: `Save a draft email into the Drafts folder of ${profile.name}.`,
      parameters: obj({
        to: str({ description: "Recipient email address(es), comma-separated." }),
        subject: str({ description: "Email subject line." }),
        body: str({ description: "Plain text body of the draft." }),
        cc: opt(str({ description: "Optional CC email address(es)." })),
        account: accountParam,
      }),
      running: () => `Saving draft in ${profile.name}`,
      sources: (args) => directSources(app, args.account, "single"),
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let toList: Mailbox[];
        let ccList: Mailbox[];
        let subject: string;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
          toList = parseSafeRecipients(args.to, "to", true);
          ccList = args.cc ? parseSafeRecipients(args.cc, "cc") : [];
          subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid draft parameters." };
        }
        return reviewDirectAction(
          ctx.userId,
          app,
          "write",
          () =>
            placementCard(ctx, {
              kind: "write",
              app,
              targetName: profile.name,
              actionLabel: "Save draft",
              account: accountHint(args),
              args: {
                to: formatRecipients(toList),
                ...(ccList.length ? { cc: formatRecipients(ccList) } : {}),
                subject,
                body: String(args.body ?? ""),
              },
            }),
          { ...ctx, sendsContent: true, sensitive: [{ effect: "folderDraft", target: reviewedPlacement(ctx)?.folder ?? null }], accountId: acct.id },
        );
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const toList = parseSafeRecipients(args.to, "to", true);
        const ccList = args.cc ? parseSafeRecipients(args.cc, "cc") : [];
        const subject = validateMailHeaderValue(String(args.subject ?? ""), "subject");
        const body = String(args.body ?? "");
        if (Buffer.byteLength(body, "utf8") > MAX_OUTBOUND_MAIL_BYTES) throw new Error("Draft body exceeds the 2 MiB limit.");
        const { folder: draftsPath } = await brokerMailOp<{ folder: string }>(app, acct, "draft", { to: toList, cc: ccList, subject, body, reviewedPlacement: reviewedPlacement(ctx) });

        touchDirectUsed(ctx.userId, app);
        return {
          privateEvidence: secretDisplayLabel(acct) + " " + draftsPath,
          text: wrapUntrusted("mail", `Saved draft in ${secretDisplayLabel(acct)} (${draftsPath}) addressed to ${formatRecipients(toList)} with subject "${subject}".`, profile.name),
          summary: `Saved draft in ${profile.name}`,
        };
      },
    },
    {
      name: `${p}_update_message`,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${p}_update_message`, args),
      label: `Organize ${profile.name} message`,
      app,
      live: true,
      description: `Mark a ${profile.name} message read/unread, star/unstar it, archive it, or move it to another folder.`,
      parameters: obj({
        uid_validity: str({ description: "Mailbox UID validity returned by the search or read." }),
        uid: int({ description: "Message UID." }),
        action: str({ description: "One of: mark_read, mark_unread, star, unstar, archive, move." }),
        folder: opt(str({ description: "Current mailbox path (default: INBOX)." })),
        destination_folder: opt(str({ description: "Target mailbox path (required when action is 'move')." })),
        account: accountParam,
      }),
      running: () => `Updating message in ${profile.name}`,
      sources: (args) => directSources(app, args.account, "single"),
      targetReadsAccount: true,
      targetIdentity: (args, ctx) => placementTarget(args, ctx, "update"),
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Choose which account to update." };
        }
        const action = String(args.action ?? "").trim().toLowerCase();
        const placement = reviewedPlacement(ctx);
        const moves = action === "move" || action === "archive";
        const kind = moves ? placement?.kind ?? "share" : "write";
        if (!moves && !["mark_read", "mark_unread", "star", "unstar"].includes(action))
          return { outcome: "refuse", reason: "Choose a supported message action." };
        return reviewDirectAction(ctx.userId, app, kind, () => placementCard(ctx, {
          kind, app, targetName: profile.name, account: accountHint(args),
          actionLabel: moves ? `Move message to ${placement?.folder ?? args.destination_folder ?? "Archive"}` : `Update message (${action})`,
          args: { uid: args.uid, uid_validity: args.uid_validity, folder: args.folder ?? "INBOX", action },
        }), { ...ctx, accountId: acct.id, sensitive: !moves ? undefined : placement?.disposition === "unverified" ? [] :
          [{ effect: placement?.disposition === "junk" ? "junkMail" : kind === "delete" ? "trashMail" : "moveMail", target: placement?.folder ?? null }] });
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const { note } = await brokerMailOp<{ note: string }>(app, acct, "update", {
          ...args,
          reviewedPlacement: reviewedPlacement(ctx),
        });
        touchDirectUsed(ctx.userId, app);
        return { text: wrapUntrusted("mail", `${secretDisplayLabel(acct)}: ${note}`, profile.name), summary: note };
      },
    },
    {
      name: `${p}_delete_message`,
      accountReads: (args, ctx) => directChangeReads(ctx.userId, app, `${p}_delete_message`, args),
      label: `Delete ${profile.name} message`,
      app,
      live: true,
      description: `Move a ${profile.name} message to Trash. To purge a message already in Trash, request permanent deletion explicitly.`,
      parameters: obj({
        uid_validity: str({ description: "Mailbox UID validity returned by the search or read." }),
        permanently_delete: opt(bool({ description: "Permanently delete a message already in Trash. Uses the account’s permanent deletion permission." })),
        uid: int({ description: "Message UID to delete." }),
        folder: opt(str({ description: "Current mailbox path (default: INBOX)." })),
        account: accountParam,
      }),
      running: () => `Deleting message in ${profile.name}`,
      sources: (args) => directSources(app, args.account, "single"),
      targetReadsAccount: true,
      targetIdentity: (args, ctx) => placementTarget(args, ctx, "delete"),
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Choose which account to delete from." };
        }
        const purge = args.permanently_delete === true;
        return reviewDirectAction(ctx.userId, app, "delete", () => placementCard(ctx, {
          kind: "delete", app, targetName: profile.name,
          actionLabel: purge ? "Permanently delete message from Trash" : "Move message to Trash",
          account: secretDisplayLabel(acct),
          args: { uid: args.uid, uid_validity: args.uid_validity, folder: args.folder ?? "INBOX", permanently_delete: purge },
        }), { ...ctx, accountId: acct.id, sensitive: purge ? [{ effect: "deleteMail", target: null }] : [{ effect: "trashMail", target: reviewedPlacement(ctx)?.folder ?? null }] });
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const { note } = await brokerMailOp<{ note: string }>(app, acct, "delete", { ...args, reviewedPlacement: reviewedPlacement(ctx) });
        touchDirectUsed(ctx.userId, app);
        return { text: wrapUntrusted("mail", `${secretDisplayLabel(acct)}: ${note}`, profile.name), summary: note };
      },
    },
  ];
}

export function readyDirectMailAppTools(userId: string, app: DirectMailAppId): ToolSpec[] {
  const conn = user(userId).connections.find((c) => c.app === app);
  return conn?.state === "ready" ? buildDirectMailTools(app) : [];
}
