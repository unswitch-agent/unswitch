import { isPermissionRefusal } from "../../broker/protocol.ts";
import { localRefusal } from "../../models/local-refusals.ts";
import { translator } from "../../../shared/messages.ts";
import { directAttachmentReader } from "./read-attachments.ts";
import type { Submitted } from "../../broker/mail-submission.ts";
import type { ReadMailBatchEntry, ReadMailBodyResult, downloadMailPart } from "../../broker/direct-mail-transport.ts";
import { formatRecipients } from "../../../shared/mail-address.ts";
import { type MailPlacement, type searchMessages } from "./imap-operations.ts";
import { readKeptMail, searchKeptMail } from "./kept-answers.ts";
import { messageIdentity, placementQuery, sendFileIds, submissionContent } from "./mail-authorization.ts";
import {
  type DirectMailAppId,
  MAIL_PROFILES,
  MAIL_TOO_LARGE,
  mailUnconfirmed,
  MAX_MAIL_READ_BATCH,
  normalizeImapError,
  parseReadUids,
} from "./mail-rules.ts";
export {
  type DirectMailAppId,
  isDirectMailApp,
  validateLoopbackHost,
  validatePort,
} from "./mail-rules.ts";
import { emailBody } from "../../html-text.ts";
import { mailLinkWriter } from "../mail-links.ts";
import { downloadDestinationHint } from "../download-guidance.ts";
import { credentialFinding } from "../../disclosure/precheck.ts";
// Direct local IMAP/SMTP connector for hosted mailboxes and the local Proton Mail Bridge.
// All live IMAP/SMTP network calls and credential injection run exclusively inside
// the outside Vault Broker (`server/broker/direct-accounts.ts` and `server/broker/direct-mail-transport.ts`).

import { createHash } from "node:crypto";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { formatBytes } from "../../../shared/format.ts";
import { canKeepDraft, canRetry, type SendFailure, sendReasonKey, sendStatusKey } from "../../../shared/mail-send.ts";
import { isRecord } from "../../../shared/record.ts";
import { recipientSendScopes } from "../../../shared/sensitive-changes.ts";
import { getBrokerClient } from "../../broker/client.ts";
import type { ToolContext, ToolOutcome, ToolSpec } from "../../core/tools.ts";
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

const MAX_SHOWN_SUBJECT = 120;
const MAX_OUTBOUND_MAIL_BYTES = MAX_STANDARD_BODY_BYTES;

export function explainMailError(app: DirectMailAppId, err: unknown, verifying = false): Error {
  // The vault stopped it before the mail server heard of it, and says why.
  if (isPermissionRefusal(err) || err instanceof Error && (err.message === MAIL_TOO_LARGE || localRefusal(err.message))) return err;
  if (app === "imap-mail") return normalizeImapError(err, verifying);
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
  if (/econnrefused|econnreset|ehostunreach|enetunreach|enetdown|enotfound|eai_again|etimedout|timeout/.test(lower)) {
    return new Error(`Could not reach ${MAIL_PROFILES[app].name}. Check your internet connection and try again.`);
  }
  const firstLine = raw.split("\n")[0].slice(0, 300).trim();
  return new Error(firstLine ? wrapUntrusted("mail-error", firstLine, MAIL_PROFILES[app].name) : `${MAIL_PROFILES[app].name} reported a problem.`);
}

/** The server was not reached, or broke off. Someone who said no, or a sign-in that ended, is something else. */
const gaveNoAnswer = (err: unknown) => err instanceof Error && (err.message === mailUnconfirmed || /^Could not (?:reach|connect to) /.test(err.message));

async function brokerMailOp<T>(
  app: DirectMailAppId,
  secret: DirectAccountSecret,
  op: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
  kept?: true,
): Promise<T> {
  try {
    return await getBrokerClient().call<T>("direct.mailOp", {
      app,
      accountId: secret.id,
      connectedAt: secret.connectedAt,
      op,
      args,
      ...(kept ? { kept } : {}),
    }, { signal });
  } catch (err) {
    throw explainMailError(app, err);
  }
}

/**
 * The answer is on this computer. The vault still decides whether this chat may have it, just as if it came from the server.
 * It is only asked once the answer is certain, because one approval covers one read.
 */
const mayUseKept = (app: DirectMailAppId, account: DirectAccountSecret, op: "search" | "read" | "readBatch", args: Record<string, unknown>, signal?: AbortSignal) =>
  brokerMailOp<true>(app, account, op, args, signal, true);

const ago = (at: number) => { const minutes = Math.round((Date.now() - at) / 60_000); return minutes < 1 ? "less than a minute ago" : minutes < 60 ? `${minutes} min ago` : `at ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`; };

/** The broker verifies IMAP and, for new IMAP/SMTP accounts, authenticated submission before saving. */
export async function verifyDirectMailAccount(app: DirectMailAppId, secret: DirectAccountSecret): Promise<void> {
  try {
    await getBrokerClient().call("direct.verifyMail", {
      app,
      email: secret.email,
      password: secret.password,
      mailProvider: secret.mailProvider,
      imapHost: secret.imapHost,
      bridgeCertificate: secret.bridgeCertificate,
      imapPort: secret.imapPort,
      smtpHost: secret.smtpHost,
      smtpPort: secret.smtpPort,
    });
  } catch (err) {
    throw explainMailError(app, err, true);
  }
}

/**
 * What the chat gets when a message did not clearly go out. The reason goes to the assistant and on a card, with the ways
 * out as buttons. Sending again by itself could send it twice, so the assistant leaves that to the person.
 */
function notSent({ failure, code }: SendFailure, { app, account, subject, locale }: { app: DirectMailAppId; account: DirectAccountSecret; subject: string; locale: string }): ToolOutcome {
  const t = translator(locale), status = t(sendStatusKey(failure));
  const ways = [...(canRetry(failure) ? [`“${t("mail.send.retry")}”`] : []), ...(canKeepDraft(failure) ? [`“${t("mail.send.keepDraft")}”`] : [`“${t("mail.send.connections")}”`])];
  return {
    isError: true,
    summary: status,
    text: [`${status}. ${t(sendReasonKey(app, failure))}`, ...(code ? [t("mail.send.code", { code })] : []),
      `A card next to your reply offers ${ways.join(" and ")}. Say in one or two sentences what happened and what the person can do. Do not send it again or save a draft unless they ask.`].join("\n"),
    unsent: { app, account: secretDisplayLabel(account), ...(subject.trim() ? { subject: subject.trim().slice(0, MAX_SHOWN_SUBJECT) } : {}), problem: failure, ...(code ? { code } : {}) },
  };
}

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
      description: `Choose a ${profile.name} account by ID, email or label. Required for individual message actions when multiple accounts are connected.`,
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

  async function placementTarget(args: Record<string, unknown>, ctx: ToolContext, operation: "draft" | "update" | "delete") {
    const [account] = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true });
    const identity = messageIdentity(account, args);
    const query = placementQuery(operation, args);
    if (!query) return identity;
    const conn = user(ctx.userId).connections.find(c => c.app === app);
    if (conn?.state !== "ready" || conn.access === "read") return identity;
    const placement = await brokerMailOp<MailPlacement>(app, account, "placement", query);
    if (!placement?.folder || !["share", "delete"].includes(placement.kind)) throw new Error("Could not verify the destination folder.");
    const files = operation === "draft" ? fileIdentities(resolveSendAttachments(args, ctx)) : [];
    return JSON.stringify({ identity, placement, ...(files.length ? { files } : {}) });
  }
  const reviewedPlacement = (ctx: ToolContext): MailPlacement | undefined =>
    ctx.reviewedTarget ? JSON.parse(ctx.reviewedTarget)?.placement : undefined;

  function placementCard(ctx: ToolContext, options: Parameters<typeof buildSingleActionCard>[0]) {
    const placement = reviewedPlacement(ctx);
    const locale = user(ctx.userId).settings.locale;
    const into = placement && { destination_folder: placement.folder };
    const card = buildSingleActionCard({ ...options, args: { ...options.args, ...into }, ...(isRecord(options.details) ? { details: { ...options.details, ...into } } : {}) }, locale);
    if (placement) card.fields.push(folderAudienceField(placement.folder, locale));
    return card;
  }

  function resolveSendAttachments(args: Record<string, unknown>, ctx: ToolContext) {
    const unique = sendFileIds(args);
    if (!unique.length) return [];
    const locale = user(ctx.userId).settings.locale;
    const files = resolveEmailAttachments(ctx.userId, ctx.chatId, unique, locale, MAX_EMAIL_ATTACHMENT_BYTES);
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    if (totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      throw new Error(`Email attachments may total up to 20 MiB (selected: ${formatBytes(totalBytes)}).`);
    }
    return files;
  }

  const fileIdentities = (files: ReturnType<typeof resolveSendAttachments>) =>
    files.map(f => ({ file_id: f.id, name: f.name, mimetype: f.mimetype, bytes: f.bytes, sha256: f.sha256 }));

  function sendAttachmentTarget(args: Record<string, unknown>, ctx: ToolContext) {
    const [account] = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true });
    return JSON.stringify([account.id, account.connectedAt, fileIdentities(resolveSendAttachments(args, ctx))]);
  }

  /** What leaves with a message, for the check on its content. The chosen account stays here. */
  function outgoingPayload({ account: _localSelector, ...payload }: Record<string, unknown>, ctx: ToolContext) {
    try {
      const files = resolveSendAttachments(payload, ctx);
      if (!files.length) return payload;
      return {
        ...payload,
        attachments: files.map(f => ({ name: f.name, mimetype: f.mimetype, source: f.source, ...(f.inspectableText ? { content: f.inspectableText } : {}) })),
      };
    } catch {
      return payload; // The review refuses these files by itself, and says why.
    }
  }

  /** A message as its card shows it. The details also hold what can be read of each file. */
  function reviewedMessage(message: ReturnType<typeof submissionContent>, files: ReturnType<typeof resolveSendAttachments>) {
    const { to, cc, bcc, in_reply_to: inReplyTo, subject, body } = message;
    const shown = (withText: boolean) => ({
      to: formatRecipients(to),
      ...(cc.length ? { cc: formatRecipients(cc) } : {}),
      ...(bcc.length ? { bcc: formatRecipients(bcc) } : {}),
      ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
      subject,
      body,
      ...(files.length ? { attachments: fileIdentities(files).map((file, index) => ({ ...file, source: files[index]?.sourceLabel,
        ...(withText && files[index]?.inspectableText ? { content: files[index].inspectableText } : {}) })) } : {}),
    });
    return { args: shown(false), details: shown(true) };
  }

  /** The files as they were reviewed. One that has changed since then stays here. */
  const attachable = (files: ReturnType<typeof resolveSendAttachments>, again: string) => files.map(f => {
    const data = f.readBytes();
    if (data.length !== f.bytes || createHash("sha256").update(data).digest("hex") !== f.sha256) throw new Error(`The attachment changed. ${again}`);
    return { filename: f.name, contentType: f.mimetype, contentBase64: data.toString("base64"), sha256: f.sha256 };
  });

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
      description: `Search or list messages in ${profile.name}. Leave filters empty to list recent messages from INBOX. Returns message UIDs you can pass to ${p}_read (pass uids: [...] to read up to ${MAX_MAIL_READ_BATCH} messages in one call when summarizing or triaging).`,
      parameters: obj({
        folder: opt(str({ description: "Mailbox path (default: INBOX)." })),
        query: opt(str({ description: "Text to search for in subject or body." })),
        from: opt(str({ description: "Filter by sender name or email." })),
        subject: opt(str({ description: "Filter by subject text." })),
        unread_only: opt(bool({ description: "Set to true to show only unread messages." })),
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
      run: async (args, ctx, signal) => {
        const accounts = resolveDirectAccounts(app, profile.name, args.account);
        const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";
        let totalFound = 0;
        const observations: import("../../../shared/types/triggers.ts").ProviderObservation[] = [];
        const citationKeys: string[] = [];
        const sections: string[] = [];
        const accountEvidence: { source: string; text: string }[] = [];

        const search = async (acct: DirectAccountSecret): Promise<{ items: Awaited<ReturnType<typeof searchMessages>>; note?: string }> => {
          const kept = await searchKeptMail(ctx.userId, app, acct, args);
          if (kept) {
            await mayUseKept(app, acct, "search", args, signal);
            return { items: kept.items, note: `From the encrypted copy on this computer, checked ${ago(kept.checkedAt)}.` };
          }
          try {
            return { items: await brokerMailOp(app, acct, "search", args, signal) };
          } catch (err) {
            const old = gaveNoAnswer(err) && !signal?.aborted ? await searchKeptMail(ctx.userId, app, acct, args, true) : undefined;
            if (!old) throw err;
            await mayUseKept(app, acct, "search", args, signal);
            return { items: old.items, note: `The mail server gave no answer. This is from the encrypted copy on this computer, last checked ${ago(old.checkedAt)}, so newer or older messages can be missing. Say so.` };
          }
        };

        for (const acct of accounts) {
          const { items, note } = await search(acct);
          for (const item of items) citationKeys.push(item.uidValidity ? JSON.stringify([folder, item.uidValidity, item.uid]) : "");
          if (folder.toUpperCase() === "INBOX") {
            for (const item of items) {
              if (item.parentId && item.messageId) observations.push({
                app, accountId: acct.id, connectedAt: acct.connectedAt,
                kind: "mail-thread-reply", target: item.parentId, receivedAt: item.receivedAt, messageId: item.messageId,
              });
            }
          }
          totalFound += items.length;
          const header = accounts.length > 1 ? `## ${secretDisplayLabel(acct)} (${folder})\n` : `Folder: ${folder}\n`;
          const body = items.length
            ? items
                .map(
                  (m) =>
                    `- UID ${m.uid} (UID validity ${m.uidValidity})${m.unread ? " [UNREAD]" : ""}${m.flagged ? " [STARRED]" : ""} | ${m.date} ${m.messageId ? " | Message-ID: " + m.messageId : ""} | From: ${m.from} | Subject: ${m.subject}`,
                )
                .join("\n")
            : "(no matching messages)";
          const section = `${header}${note ? `${note}\n` : ""}${body}`;
          sections.push(section);
          accountEvidence.push({ source: sourceForAccount(app, acct.id), text: section });
        }

        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("mail", sections.join("\n\n"), profile.name),
          ...(accounts.length > 1 ? { accountEvidence } : {}),
          observations,
          citationKeys,
          summary: totalFound ? `Found ${totalFound} ${totalFound === 1 ? "message" : "messages"}` : "No messages matched",
        };
      },
    },
    {
      name: `${p}_read`,
      label: `Read ${profile.name} message`,
      app,
      live: true,
      description: `Read the full content, headers, and attachment list of one ${profile.name} message by uid, or up to ${MAX_MAIL_READ_BATCH} messages from the same folder in one call by uids. Prefer uids when summarizing or triaging multiple messages.`,
      parameters: obj({
        uid: opt(int({ description: "Message UID returned by search." })),
        uids: opt(arr(int({ description: `Up to ${MAX_MAIL_READ_BATCH} message UIDs from the same folder to read in one batch.` }))),
        uid_validity: str({ description: "Mailbox generation returned with the search result." }),
        folder: opt(str({ description: "Mailbox path (default: INBOX)." })),
        account: accountParam,
      }),
      running: (a) => Array.isArray(a.uids) && a.uids.length > 1
        ? `Reading ${a.uids.length} messages in ${profile.name}`
        : `Reading message in ${profile.name}`,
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
      run: async (args, ctx, signal) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const uids = parseReadUids(args);
        const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "INBOX";

        const formatReadMessage = (uid: number, parsed: ReadMailBodyResult, bodyCap: number, truncNote: string) => {
          reader.observe(ctx, acct, folder, uid, parsed);
          const bodyRaw = emailBody(parsed.text, parsed.html, mailLinkWriter(ctx)) || "(empty message body)";
          const cappedBody = bodyRaw.length > bodyCap ? `${bodyRaw.slice(0, bodyCap)}\n\n${truncNote}` : bodyRaw;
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

        const kept = await readKeptMail(ctx.userId, app, acct, folder, uids, args.uid_validity);
        if (uids.length === 1) {
          const uid = uids[0]!, wanted = { folder, uid, uid_validity: args.uid_validity }, [held] = kept ?? [];
          if (held) await mayUseKept(app, acct, "read", wanted, signal);
          const parsed = held?.message ?? await brokerMailOp<ReadMailBodyResult>(app, acct, "read", wanted, signal);
          const text = formatReadMessage(uid, parsed, 60_000, "[Message truncated at 60,000 characters.]");
          touchDirectUsed(ctx.userId, app);
          return { text: wrapUntrusted("mail", text, profile.name), summary: `Read message in ${profile.name}`,
            citationKeys: parsed.uidValidity ? [JSON.stringify([folder, parsed.uidValidity, uid])] : [] };
        }

        const wanted = { folder, uids, uid_validity: args.uid_validity };
        if (kept) await mayUseKept(app, acct, "readBatch", wanted, signal);
        const batch: ReadMailBatchEntry[] = kept ?? await brokerMailOp<ReadMailBatchEntry[]>(app, acct, "readBatch", wanted, signal);
        const citationKeys: string[] = [];
        let okCount = 0;
        const sections = batch.map((entry) => {
          if (!entry.ok) return `Folder: ${folder} | UID: ${entry.uid}\n[Could not read message: ${entry.error}]`;
          okCount++;
          if (entry.message.uidValidity) citationKeys.push(JSON.stringify([folder, entry.message.uidValidity, entry.uid]));
          const formatted = formatReadMessage(
            entry.uid,
            entry.message,
            4_000,
            `[Message truncated at 4,000 characters in batch read. Call ${p}_read with uid=${entry.uid} for the full message.]`,
          );
          if (credentialFinding(formatted) === "credential") {
            const safeHeaderLines = formatted
              .split("\n")
              .slice(0, 8)
              .filter((line) => /^(?:Account|Folder|UID|From|Date|Subject): /.test(line) && !credentialFinding(line));
            const header = safeHeaderLines.length ? safeHeaderLines.join("\n") : `Folder: ${folder} | UID: ${entry.uid}`;
            return `${header}\n\n[Message body withheld because it contains text that looks like a credential or secret.]`;
          }
          return formatted;
        });
        touchDirectUsed(ctx.userId, app);
        return {
          text: wrapUntrusted("mail", sections.join("\n\n---\n\n"), profile.name),
          summary: `Read ${okCount} ${okCount === 1 ? "message" : "messages"} in ${profile.name}`,
          citationKeys,
        };
      },
    },
    reader.tool,
    {
      name: `${p}_download_attachment`, label: `Download ${profile.name} attachment`, app, live: true,
      description: `Only on an explicit request to keep a file, save one attachment to Files (20 MiB). ${downloadDestinationHint} For analysis use the temporary read tool.`,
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
      disclosurePayload: outgoingPayload,
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let message: ReturnType<typeof submissionContent>;
        let files: ReturnType<typeof resolveSendAttachments>;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
          message = submissionContent(args);
          files = resolveSendAttachments(args, ctx);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "Invalid email parameters." };
        }
        const scopes = recipientSendScopes([message.to, message.cc, message.bcc]);
        return reviewDirectAction(
          ctx.userId,
          app,
          "send",
          () => buildSingleActionCard({
            kind: "send",
            app,
            targetName: profile.name,
            actionLabel: files.length ? "Send email with attachment" : "Send email",
            account: accountHint(args),
            ...reviewedMessage(message, files),
          }, user(ctx.userId).settings.locale),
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
        const message = submissionContent(args);
        if (Buffer.byteLength(message.body, "utf8") > MAX_OUTBOUND_MAIL_BYTES) throw new Error("Email body exceeds the 2 MiB limit.");
        const files = resolveSendAttachments(args, ctx);
        const currentTarget = JSON.stringify([acct.id, acct.connectedAt, fileIdentities(files)]);
        if (ctx.reviewedTarget !== undefined && currentTarget !== ctx.reviewedTarget) {
          throw new Error("The email account or attachment changed. Review the send again.");
        }
        const attachments = attachable(files, "Review the send again.");
        const info = await brokerMailOp<Submitted>(app, acct, "send", {
          ...message,
          ...(ctx.deliveryEffectId ? { deliveryEffectId: ctx.deliveryEffectId } : {}),
          ...(attachments.length ? { attachments } : {}),
        });
        const locale = user(ctx.userId).settings.locale, t = translator(locale);
        if ("failure" in info) return notSent(info, { app, account: acct, subject: message.subject, locale });
        if ("found" in info) {
          touchDirectUsed(ctx.userId, app);
          return { text: `${t("mail.send.found")}\nMessage-ID: ${info.found}`, summary: t("mail.send.found"), confirmedAction: true };
        }
        touchDirectUsed(ctx.userId, app);
        const partial = info.visible.rejected.length + info.visible.unconfirmed.length + info.blind.rejected + info.blind.unconfirmed > 0;
        const summary = t(partial ? "connector.mail.partial" : "connector.mail.allAccepted");
        const lines = [summary];
        for (const status of ["accepted", "rejected", "unconfirmed"] as const) {
          const entries = [...info.visible[status]];
          if (info.blind[status]) entries.push(`${t("connector.mail.bcc")} (${info.blind[status]})`);
          if (entries.length) lines.push(`${t(`connector.mail.${status}`)}: ${entries.join(", ")}`);
        }
        lines.push(`Message-ID: ${info.messageId}`);
        if (partial) lines.push(t("connector.mail.checkRecipients"));
        return { text: lines.join("\n"), summary, confirmedAction: !partial && info.visible.accepted.length > 0 };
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
      description: `Save a draft email into the Drafts folder of ${profile.name}, with files from this chat if any.`,
      parameters: obj({
        to: str({ description: "Recipient email address(es), comma-separated." }),
        subject: str({ description: "Email subject line." }),
        body: str({ description: "Plain text body of the draft." }),
        cc: opt(str({ description: "Optional CC email address(es)." })),
        bcc: opt(str({ description: "Optional BCC email address(es)." })),
        in_reply_to: opt(str({ description: "Optional Message-ID header when the draft answers an existing thread." })),
        file_id: opt(str({ description: "Optional file_id of a file in this chat to keep with the draft." })),
        additional_file_ids: opt(arr(str({ description: "Optional additional file_ids from this chat (up to 10 total, 20 MiB max)." }))),
        account: accountParam,
      }),
      running: () => `Saving draft in ${profile.name}`,
      sources: (args) => directSources(app, args.account, "single"),
      disclosurePayload: outgoingPayload,
      review: (args, ctx) => {
        let acct: DirectAccountSecret;
        let message: ReturnType<typeof submissionContent>;
        let files: ReturnType<typeof resolveSendAttachments>;
        try {
          acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
          message = submissionContent(args);
          files = resolveSendAttachments(args, ctx);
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
              actionLabel: files.length ? "Save draft with attachment" : "Save draft",
              account: accountHint(args),
              ...reviewedMessage(message, files),
            }),
          // A saved choice for drafts was made for words. The vault holds files to the same rule.
          { ...ctx, sendsContent: true, opaqueContent: files.some(f => f.opaque), forceAsk: files.length > 0,
            sensitive: [{ effect: "folderDraft", target: reviewedPlacement(ctx)?.folder ?? null }], accountId: acct.id },
        );
      },
      run: async (args, ctx) => {
        const acct = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
        const message = submissionContent(args);
        if (Buffer.byteLength(message.body, "utf8") > MAX_OUTBOUND_MAIL_BYTES) throw new Error("Draft body exceeds the 2 MiB limit.");
        const attachments = attachable(resolveSendAttachments(args, ctx), "Review the draft again.");
        const { folder: draftsPath } = await brokerMailOp<{ folder: string }>(app, acct, "draft", {
          ...message, ...(attachments.length ? { attachments } : {}), reviewedPlacement: reviewedPlacement(ctx),
        });

        touchDirectUsed(ctx.userId, app);
        return {
          privateEvidence: secretDisplayLabel(acct) + " " + draftsPath,
          text: wrapUntrusted("mail", `Saved draft in ${secretDisplayLabel(acct)} (${draftsPath}) addressed to ${formatRecipients(message.to)} with subject "${message.subject}"${attachments.length ? ` and ${attachments.length} attached file(s)` : ""}.`, profile.name),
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
