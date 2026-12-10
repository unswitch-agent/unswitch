import { batchResults } from "./batch-result.ts";
import { providerAccountRoute, type AccountSelector } from "./account-routing.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { attachmentRecipients, FILE_CHUNK_BYTES, type AttachmentPlan } from "./file-stage.ts";
// Only a file uploaded or generated in this chat can enter this upload path (downloaded external
// connector attachments stay blocked). The caller never supplies remote code, a filesystem path,
// an upload URL or an object-storage key.
import { createHash } from "node:crypto";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { formatBytes } from "../../../shared/format.ts";
import { recipientSendScopes, sensitiveLabel } from "../../../shared/sensitive-changes.ts";
import { sensitiveDecision } from "../../../shared/standing-grants.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { resolveAttachableArtifact, resolveEmailAttachments } from "../../store/chat-files.ts";
import { user } from "../../store/db.ts";
import { sourceForAccount } from "../access.ts";
import { buildSingleActionCard, folderAudienceField } from "../review-card.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { callComposioTool } from "./client.ts";
import { observeBuiltInAccountHandles } from "./status.ts";

type Transport = typeof callComposioTool;

interface ProviderEnvelope {
  successful?: boolean;
  error?: unknown;
  data?: {
    session?: { id?: string; session_id?: string };
    session_id?: string;
  };
}

function envelope(value: unknown): ProviderEnvelope {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ProviderEnvelope : {};
}

async function openUploadSession(userId: string, slug: string, call: Transport, signal?: AbortSignal) {
  const lookup = await call("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: `Upload a file for ${slug}` }], session: { generate_id: true } }, signal);
  observeBuiltInAccountHandles(userId, lookup.structured, lookup.text);
  const result = envelope(lookup.structured);
  const session = result.data?.session?.id ?? result.data?.session?.session_id ?? result.data?.session_id;
  if (result.successful === false || result.error || typeof session !== "string" || !/^[\w-]{1,180}$/.test(session)) throw new Error("Composio could not open a file upload session.");
  return session;
}

export function fileTransfer(app: "gmail" | "onedrive", call: Transport, selector?: AccountSelector): ToolSpec {
  const gmail = app === "gmail";
  const slug = gmail ? "GMAIL_SEND_EMAIL" : "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE";
  const kind = gmail ? "send" : "write";
  const label = gmail ? "Send Gmail with attachment" : "Upload file to OneDrive";
  function target(args: Record<string, unknown>, ctx: ToolContext) {
    const state = user(ctx.userId);
    const locale = state.settings.locale;
    const conn = state.connections.find(c => c.app === app);
    if (!conn || conn.uninstalled || conn.disconnected || conn.state !== "ready" || conn.access === "read") {
      throw new Error("This file transfer needs an enabled writable connection and your approval.");
    }
    const route = providerAccountRoute(conn, typeof args.account === "string" ? args.account : undefined, selector, locale);
    if (!route?.account) throw new Error("File transfers require a connection with verified account selection. Open the provider app to transfer this file.");
    const account = route.account;
    const additional = args.additional_file_ids ?? [];
    if (!Array.isArray(additional) || additional.length > 9 || (!gmail && additional.length)) throw new Error("Choose up to ten Gmail attachments or one OneDrive file.");
    const ids = [...new Set([args.file_id, ...additional])];
    const files = gmail
      ? resolveEmailAttachments(ctx.userId, ctx.chatId, ids, locale, MAX_EMAIL_ATTACHMENT_BYTES)
      : ids.map(id => resolveAttachableArtifact(ctx.userId, ctx.chatId, id, locale));
    const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    if (gmail && totalBytes > MAX_EMAIL_ATTACHMENT_BYTES) {
      throw new Error(`Gmail accepts up to 20 MiB of attachments in total (selected: ${formatBytes(totalBytes)}).`);
    }
    const fields: Record<string, unknown> = gmail ? { include_signature: false, subject: String(args.subject || ""), body: String(args.body || "") } :
      { folder: String(args.folder || "/"), conflict_behavior: "fail" };
    if (gmail) {
      const to = attachmentRecipients(args.to), cc = attachmentRecipients(args.cc), bcc = attachmentRecipients(args.bcc);
      if (!to.length && !cc.length && !bcc.length || !fields.subject && !fields.body) throw new Error("Provide a recipient and a subject or message.");
      if (to.length) fields.recipient_email = to[0];
      if (to.length > 1) fields.extra_recipients = to.slice(1);
      if (cc.length) fields.cc = cc;
      if (bcc.length) fields.bcc = bcc;
    }
    return { conn, account, files, fields, route, locale };
  }
  function prepare(args: Record<string, unknown>, ctx: ToolContext): AttachmentPlan {
    const { account, fields, files, route } = target(args, ctx);
    if (!account.connectedAt) throw new Error("Refresh the connection to verify this account before transferring a file.");
    return { app, chatId: ctx.chatId, fields, accountId: route.id, connectedAt: account.connectedAt,
      selector: route.selector,
      files: files.map(f => ({ file_id: f.id, name: f.name, mimetype: f.mimetype, bytes: f.bytes, sha256: f.sha256 })) };
  }
  return {
    name: gmail ? "gmail_send_chat_attachment" : "onedrive_upload_chat_file", label, app, live: true,
    scheduledScopes: () => ["composio", app],
    readsPrivateData: true,
    readsUntrustedExternal: true,
    description: `${label} using the file_id of a file uploaded or generated in this chat (including podcast audio episodes and generated Word, PDF, Excel, or PowerPoint files). For email, check Sent before retrying an uncertain send.`,
    parameters: gmail ? obj({ file_id: str(), additional_file_ids: opt(arr(str())),
      to: opt(arr(str())), cc: opt(arr(str())), bcc: opt(arr(str())), subject: opt(str()), body: opt(str()), account: opt(str()) }) :
      obj({ file_id: str(), folder: opt(str()), account: opt(str()) }),
    running: () => label,
    sources: (args, ctx) => {
      try { return [sourceForAccount(app, target(args, ctx).route.id)]; }
      catch { return [app]; }
    },
    // Uploading local or generated bytes does not read the destination mailbox or drive,
    // but generated attachments carry inspectable text (transcript / document source) for disclosure checks.
    disclosurePayload: (args, ctx) => {
      const { account: _localSelector, ...payload } = args;
      try {
        const { files } = target(args, ctx);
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
    targetIdentity: (args, ctx) => JSON.stringify(prepare(args, ctx)),
    review: (args, ctx) => {
      try {
        const { conn, account, files, locale } = target(args, ctx);
        const plan: AttachmentPlan = ctx.reviewedTarget ? JSON.parse(ctx.reviewedTarget) : prepare(args, ctx);
        const byId = new Map(files.map(f => [f.id, f]));
        const opaqueContent = files.some(f => f.opaque);
        const cardArgs = {
          ...plan.fields,
          attachments: plan.files.map(f => ({
            ...f,
            source: byId.get(f.file_id)?.sourceLabel ?? "Uploaded by you",
          })),
          account_id: plan.accountId,
          connected_at: plan.connectedAt,
          via: "Composio file storage",
        };
        const fullDetails = {
          ...cardArgs,
          attachments: plan.files.map(f => {
            const resolved = byId.get(f.file_id);
            return {
              ...f,
              source: resolved?.sourceLabel ?? "Uploaded by you",
              ...(resolved?.inspectableText ? { content: resolved.inspectableText } : {}),
            };
          }),
        };
        const card = buildSingleActionCard({ app, kind, targetName: conn.name, actionLabel: label, account: account.label, args: cardArgs, details: fullDetails });
        if (!gmail) {
          card.fields.push(folderAudienceField(String(plan.fields.folder), locale));
          return { outcome: "ask", sendsContent: true, opaqueContent, request: { ...card, noAlways: true, oneTimeReason: "one-time-upload" } };
        }
        const scopes = recipientSendScopes([plan.fields.recipient_email, plan.fields.extra_recipients, plan.fields.cc, plan.fields.bcc]);
        const decision = sensitiveDecision(conn, plan.accountId, scopes);
        const trustedDisclosure = conn.disclosurePolicy === "trust";
        const hasPrivate = Boolean(ctx.privateDataRead || [...(ctx.privateSources ?? [])].length > 0);
        const outbound = !trustedDisclosure && hasPrivate;
        if (scopes.length) {
          card.actionScopes = scopes;
          const scopeLabel = locale === "pt-BR" ? "Alteração sensível" : "Sensitive change";
          card.fields.push(...scopes.map(scope => ({ label: scopeLabel, value: sensitiveLabel(scope, locale) })));
        }
        if (decision.allowed && !outbound) {
          return {
            outcome: "allow",
            sendsContent: true,
            opaqueContent,
            disclosureTarget: () => ({ app: "gmail", name: conn.name, account: account.label, details: fullDetails }),
          };
        }
        if (outbound) {
          const disclosureTrustTarget = decision.allowed || decision.missing.length > 0
            ? { kind: "connection" as const, app: "gmail" as const, label: conn.name }
            : undefined;
          return {
            outcome: "ask",
            sendsContent: true,
            opaqueContent,
            request: {
              ...card,
              fields: [...card.fields, {
                label: locale === "pt-BR" ? "Motivo" : "Why asking",
                value: locale === "pt-BR"
                  ? `Verifique os dados enviados antes de compartilhar informações com ${conn.name}.`
                  : `Check the outgoing arguments before sharing information with ${conn.name}.`,
              }],
              noAlways: !disclosureTrustTarget,
              ...(disclosureTrustTarget ? { disclosureTrustTarget } : { oneTimeReason: "ungrantable-action" as const }),
            },
          };
        }
        const offered = decision.missing.map(g => ({ ...g, app: "gmail" as const }));
        return {
          outcome: "ask",
          sendsContent: true,
          opaqueContent,
          sensitiveGrants: offered.length ? offered : undefined,
          request: {
            ...card,
            noAlways: !offered.length,
            ...(!offered.length ? { oneTimeReason: "ungrantable-action" as const } : {}),
          },
        };
      } catch (e) { return { outcome: "refuse", reason: (e as Error).message }; }
    },
    run: async (args, ctx, signal) => {
      const resolved = target(args, ctx);
      const plan = prepare(args, ctx);
      if (JSON.stringify(plan) !== ctx.reviewedTarget) throw new Error("The attachment or destination changed. Review the transfer again.");
      const byId = new Map(resolved.files.map(f => [f.id, f]));
      const buffers = plan.files.map(f => {
        const artifact = byId.get(f.file_id);
        if (!artifact) throw new Error("The attachment changed. Review the transfer again.");
        const bytes = artifact.readBytes();
        if (bytes.length !== f.bytes || createHash("sha256").update(bytes).digest("hex") !== f.sha256)
          throw new Error("The attachment changed. Review the transfer again.");
        return Array.from({ length: Math.max(1, Math.ceil(bytes.length / FILE_CHUNK_BYTES)) },
          (_, i) => bytes.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES));
      });
      const chunks = buffers.map(file => file.map(bytes => createHash("sha256").update(bytes).digest("hex")));
      const session = await openUploadSession(ctx.userId, slug, call, signal);
      const broker = getBrokerClient();
      const id = await broker.call<string>("composio.transferBegin", { session, plan, chunks }, { signal });
      const step = (params: Record<string, unknown>) => broker.call<{ text: string; structured: unknown }>("composio.transferStep", { id, ...params }, { signal });
      try {
        for (const [index, file] of buffers.entries()) {
          const current = resolveAttachableArtifact(ctx.userId, ctx.chatId, plan.files[index].file_id, resolved.locale, {
            convertWavToMp3: plan.files[index].mimetype === "audio/mpeg",
          });
          if (current.sha256 !== plan.files[index].sha256) throw new Error("The attachment changed. Review the transfer again.");
          for (const [i, bytes] of file.entries())
            await step({ action: "write", index, offset: i * FILE_CHUNK_BYTES, encoded: bytes.toString("base64") });
          await step({ action: "seal", index });
        }
        target(args, ctx);
        const uncertain = gmail ? "Gmail delivery could not be confirmed. Check Sent before retrying." :
          "OneDrive did not confirm the upload. Check the destination folder before retrying.";
        const output = await step({ action: "deliver" }).catch(() => { throw new Error(uncertain); });
        if (batchResults([{ slug }], output.structured)[0].status !== "confirmed") throw new Error(uncertain);
        return { text: wrapUntrusted("composio", output.text.slice(0, 8000), "an external connected app"), summary: label };
      } finally {
        await broker.call("composio.transferClose", { id }).catch(() => undefined);
      }
    },
  };
}
