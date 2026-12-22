import { message } from "../../../shared/messages.ts";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { verifiedStorageAccount } from "../../../shared/attachment-storage.ts";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { formatBytes } from "../../../shared/format.ts";
import { asRecord } from "../../../shared/record.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { readRoom, startPosition } from "../../core/read-budget.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { attachmentFormat, ocrFallback, onlineOcrParameter, startAtParameter, readTemporaryFiles } from "../../documents/attachment.ts";
import { ensureSignedIn } from "../../engine/renewal.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { availableFileBytes, storeChatFile } from "../../store/chat-files.ts";
import { emit, save, user } from "../../store/db.ts";
import { sourceForAccount, type PlannedCall } from "../access.ts";
import { connectionIsOff } from "../connection-permissions.ts";
import { downloadDestinationHint } from "../download-guidance.ts";
import { providerAccountRoute, type AccountSelector } from "./account-routing.ts";
import { downloadOperations, fileArguments, type FileApp, type ListedFile } from "./listed-files.ts";
import type { ReadReferences } from "./read-references.ts";

export function hostedFileReaders(userId: string, selector: AccountSelector | undefined,
  references: (ctx: ToolContext) => ReadReferences, accountScope: (call: PlannedCall) => string | undefined) {
  return selector ? (["gmail", "outlook", "google-drive"] as const)
    .filter(app => user(userId).connections.some(c => c.app === app && c.state === "ready" && !connectionIsOff(c) &&
      c.accounts?.some(account => account.status === "active" && verifiedStorageAccount(account.composioId, account.connectedAt, app))))
    .flatMap(app => [
      hostedFileReader(app, selector, references, accountScope),
      hostedFileDownloader(app, selector, references, accountScope),
    ]) : [];
}

function resolveHostedFileAccount(
  app: FileApp,
  selector: AccountSelector,
  scope: (call: PlannedCall) => string | undefined,
  args: Record<string, unknown>,
  ctx: ToolContext,
) {
  const state = user(ctx.userId);
  const conn = state.connections.find(c => c.app === app);
  if (!conn || connectionIsOff(conn) || conn.state !== "ready" || state.composioSignOutPending)
    throw new Error("Connect this account before reading files.");
  if (args.account !== undefined && typeof args.account !== "string") throw new Error("Choose a connected account.");
  const route = providerAccountRoute(conn, args.account, selector, state.settings.locale);
  if (!route?.account?.connectedAt || !verifiedStorageAccount(route.id, route.account.connectedAt, app)) {
    throw new Error("Refresh Connections to verify a specific account before reading files.");
  }
  const storage = conn.attachmentStorage?.find(g => g.accountId === route.id && g.connectedAt === route.account?.connectedAt)?.policy ?? "ask";
  if (storage === "block") throw new Error(message(state.settings.locale, "connector.read.blocked"));
  const account = scope({ slug: downloadOperations[app], account: route.id, args: {} });
  if (!account) throw new Error("Refresh Connections to verify a specific account before reading files.");
  return { state, account, accountId: route.id, connectedAt: route.account.connectedAt, label: route.account.alias || route.account.label };
}

function hostedFileReader(app: FileApp, selector: AccountSelector,
  references: (ctx: ToolContext) => ReadReferences, scope: (call: PlannedCall) => string | undefined): ToolSpec {
  const drive = app === "google-drive";
  const name = drive ? "google_drive_read_files" : app + "_read_attachments";
  const listing = drive ? "GOOGLEDRIVE_LIST_FILES" : app === "gmail"
    ? "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID (format=full)" : "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS (response_detail=minimal)";
  function plan(args: Record<string, unknown>, ctx: ToolContext) {
    const { account, accountId, connectedAt, label } = resolveHostedFileAccount(app, selector, scope, args, ctx);
    if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 10)
      throw new Error("Choose between one and ten files listed on a verified account.");
    const files: ListedFile[] = args.files.map(item => {
      const ref = asRecord(item);
      if (!ref) throw new Error("Choose a listed file.");
      return references(ctx).files.get(account, app, drive ? undefined : ref.message_id, drive ? ref.file_id : ref.attachment_id);
    });
    if (new Set(files).size !== files.length) throw new Error("Choose each file only once.");
    const supported = files.filter(file => attachmentFormat(file) && (file.bytes ?? 0) <= MAX_EMAIL_ATTACHMENT_BYTES);
    if (!supported.length) throw new Error("No supported files up to 20 MiB. Open the originals in the provider app. Do not install packages.");
    const range = { startPage: typeof args.start_page === "number" ? args.start_page : undefined,
      endPage: typeof args.end_page === "number" ? args.end_page : undefined, startAt: startPosition(args.start_at) };
    // The read planner binds and rechecks storage policy separately. Saving it
    // on this request must not change the identity of the selected files.
    return { account, accountId, connectedAt, label, files, supported, range };
  }
  const identity = (args: Record<string, unknown>, ctx: ToolContext) => JSON.stringify(plan(args, ctx));
  return {
    app, name, scheduledConnector: "composio", label: drive ? "Read Drive files" : "Read email attachments", live: true,
    description: `Read up to ten files listed by ${listing} in this run, on one account. Composio stores temporary copies for 24 hours. Local PDF, DOCX, XLSX, PPTX, text and PNG/JPEG OCR, 20 MiB per file. No saved file. Never use HTTP or install parsers.`,
    parameters: obj({ account: opt(str()), files: drive ? arr(obj({ file_id: str() })) : arr(obj({ message_id: str(), attachment_id: str() })),
      start_page: opt(int()), end_page: opt(int()), start_at: startAtParameter, online_ocr: onlineOcrParameter }),
    readsPrivateData: true, readsUntrustedExternal: true, dismissesDesktopSession: true,
    scheduledScopes: () => ["composio", app, "documents"],
    running: () => "Reading files",
    sources: (args, ctx) => {
      try { return [sourceForAccount(app, plan(args, ctx).accountId)]; }
      catch { return [app]; }
    },
    targetIdentity: identity,
    accountReads: (args, ctx) => {
      const p = plan(args, ctx);
      return [{ app, accountId: p.accountId, connectedAt: p.connectedAt, providerScope: drive ? undefined : "me",
        label: p.label, operation: downloadOperations[app], args: { files: p.supported.map(fileArguments) },
        files: p.supported, temporaryStorage: true }];
    },
    disclosurePayload: (args, ctx) => plan(args, ctx).supported.map(fileArguments),
    review: (args, ctx) => {
      try {
        plan(args, ctx);
        return { outcome: "allow", readOnly: true };
      } catch (err) { return { outcome: "refuse", reason: (err as Error).message }; }
    },
    run: async (args, ctx, signal) => {
      const p = plan(args, ctx);
      if (JSON.stringify(p) !== ctx.reviewedTarget) throw new Error("The file or account changed. Review the read again.");
      await ensureSignedIn("composio");
      return readTemporaryFiles(p.files, async file => {
        if (identity(args, ctx) !== ctx.reviewedTarget) throw new Error("File selection changed.");
        const encoded = await getBrokerClient().call<string>("composio.readAttachment",
          { app, account: p.accountId, selector, id: file.id, message: file.message,
            name: file.name, mime: file.mime, bytes: file.bytes }, { signal });
        return Buffer.from(encoded, "base64");
      }, { ...p.range, maxChars: readRoom(ctx) }, signal, ctx.scheduled ? file => JSON.stringify([file.message, file.id]) : undefined,
      ocrFallback(ctx, args.online_ocr, () => identity(args, ctx) === ctx.reviewedTarget));
    },
  };
}

function hostedFileDownloader(app: FileApp, selector: AccountSelector,
  references: (ctx: ToolContext) => ReadReferences, scope: (call: PlannedCall) => string | undefined): ToolSpec {
  const drive = app === "google-drive";
  const name = drive ? "google_drive_download_file" : app + "_download_attachment";
  const listing = drive ? "GOOGLEDRIVE_LIST_FILES or GOOGLEDRIVE_FIND_FILE" : app === "gmail"
    ? "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID (format=full)" : "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS (response_detail=minimal)";
  function plan(args: Record<string, unknown>, ctx: ToolContext) {
    const { state, account, accountId, connectedAt, label } = resolveHostedFileAccount(app, selector, scope, args, ctx);
    const file = references(ctx).files.get(account, app, drive ? undefined : args.message_id, drive ? args.file_id : args.attachment_id);
    if ((file.bytes ?? 0) > MAX_EMAIL_ATTACHMENT_BYTES) {
      throw new Error("This file exceeds the 20 MiB download limit. Open the original in the provider app.");
    }
    if ((file.bytes ?? 0) > availableFileBytes(state, ctx.chatId)) {
      throw new Error("Attachment storage limit reached.");
    }
    return { account, accountId, connectedAt, label, file };
  }
  const identity = (args: Record<string, unknown>, ctx: ToolContext) => JSON.stringify(plan(args, ctx));
  return {
    app, name, scheduledConnector: "composio", label: drive ? "Download Drive file" : "Download email attachment", live: true,
    description: `Download one file (up to 20 MiB) listed by ${listing} in this run on a verified account into this chat's Files. ${downloadDestinationHint} Composio stores a temporary copy for 24 hours. Use ${drive ? "google_drive_read_files" : app + "_read_attachments"} instead when you only need to read text.`,
    parameters: drive
      ? obj({ account: opt(str()), file_id: str() })
      : obj({ account: opt(str()), message_id: str(), attachment_id: str() }),
    readsPrivateData: true, readsUntrustedExternal: true, dismissesDesktopSession: true,
    scheduledScopes: () => ["composio", app],
    running: () => drive ? "Downloading Drive file" : "Downloading attachment",
    sources: (args, ctx) => {
      try { return [sourceForAccount(app, plan(args, ctx).accountId)]; }
      catch { return [app]; }
    },
    targetIdentity: identity,
    accountReads: (args, ctx) => {
      const p = plan(args, ctx);
      return [{ app, accountId: p.accountId, connectedAt: p.connectedAt, providerScope: drive ? undefined : "me",
        label: p.label, operation: downloadOperations[app], args: fileArguments(p.file),
        files: [p.file], temporaryStorage: true, savesCopy: true }];
    },
    disclosurePayload: (args, ctx) => fileArguments(plan(args, ctx).file),
    review: (args, ctx) => {
      try {
        plan(args, ctx);
        return { outcome: "allow", readOnly: true };
      } catch (err) { return { outcome: "refuse", reason: (err as Error).message }; }
    },
    run: async (args, ctx, signal) => {
      const p = plan(args, ctx);
      if (JSON.stringify(p) !== ctx.reviewedTarget) throw new Error("The file or account changed. Review the download again.");
      await ensureSignedIn("composio");
      const encoded = await getBrokerClient().call<string>("composio.readAttachment",
        { app, account: p.accountId, selector, id: p.file.id, message: p.file.message,
          name: p.file.name, mime: p.file.mime, bytes: p.file.bytes }, { signal });
      const bytes = Buffer.from(encoded, "base64");
      try {
        signal?.throwIfAborted();
        if (identity(args, ctx) !== ctx.reviewedTarget) throw new Error("The file or account changed. Review the download again.");
        const artifact = storeChatFile(user(ctx.userId), ctx.chatId, p.file.name, p.file.mime || "application/octet-stream", bytes, "connector");
        emit(ctx.userId, { type: "artifact", artifact });
        save();
        return {
          artifactId: artifact.id,
          ...(ctx.scheduled ? { citationKeys: [JSON.stringify([p.file.message, p.file.id])] } : {}),
          text: wrapUntrusted(
            "attachment",
            `Saved ${artifact.title} (${formatBytes(artifact.file!.bytes)}) in this chat, ready to download or upload. The file_id is ${artifact.id}.`,
            "a file from a connected account",
          ),
          summary: "Attachment saved to chat",
        };
      } finally {
        bytes.fill(0);
      }
    },
  };
}
