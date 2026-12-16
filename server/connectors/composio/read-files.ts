import { message } from "../../../shared/messages.ts";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { verifiedStorageAccount } from "../../../shared/attachment-storage.ts";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../../shared/connector-files.ts";
import { asRecord } from "../../../shared/record.ts";
import { getBrokerClient } from "../../broker/client.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { attachmentFormat, ocrFallback, onlineOcrParameter, readTemporaryFiles } from "../../documents/attachment.ts";
import { ensureSignedIn } from "../../engine/renewal.ts";
import { user } from "../../store/db.ts";
import { sourceForAccount, type PlannedCall } from "../access.ts";
import { connectionIsOff } from "../connection-permissions.ts";
import { providerAccountRoute, type AccountSelector } from "./account-routing.ts";
import { downloadOperations, fileArguments, type FileApp, type ListedFile } from "./listed-files.ts";
import type { ReadReferences } from "./read-references.ts";

export function hostedFileReaders(userId: string, selector: AccountSelector | undefined,
  references: (ctx: ToolContext) => ReadReferences, accountScope: (call: PlannedCall) => string | undefined) {
  return selector ? (["gmail", "outlook", "google-drive"] as const)
    .filter(app => user(userId).connections.some(c => c.app === app && c.state === "ready" && !connectionIsOff(c) &&
      c.accounts?.some(account => account.status === "active" && verifiedStorageAccount(account.composioId, account.connectedAt))))
    .map(app => hostedFileReader(app, selector, references, accountScope)) : [];
}

function hostedFileReader(app: FileApp, selector: AccountSelector,
  references: (ctx: ToolContext) => ReadReferences, scope: (call: PlannedCall) => string | undefined): ToolSpec {
  const drive = app === "google-drive";
  const name = drive ? "google_drive_read_files" : app + "_read_attachments";
  const listing = drive ? "GOOGLEDRIVE_LIST_FILES" : app === "gmail"
    ? "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID (format=full)" : "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS (response_detail=minimal)";
  function plan(args: Record<string, unknown>, ctx: ToolContext) {
    const state = user(ctx.userId);
    const conn = state.connections.find(c => c.app === app);
    if (!conn || connectionIsOff(conn) || conn.state !== "ready" || state.composioSignOutPending)
      throw new Error("Connect this account before reading files.");
    if (args.account !== undefined && typeof args.account !== "string") throw new Error("Choose a connected account.");
    const route = providerAccountRoute(conn, args.account, selector, state.settings.locale);
    if (!route?.account?.connectedAt || !verifiedStorageAccount(route.id, route.account.connectedAt)) throw new Error("Refresh Connections to verify a specific account before reading files.");
    const storage = conn.attachmentStorage?.find(g => g.accountId === route.id && g.connectedAt === route.account?.connectedAt)?.policy ?? "ask";
    if (storage === "block") throw new Error(message(state.settings.locale, "connector.read.blocked"));
    const account = scope({ slug: downloadOperations[app], account: route.id, args: {} });
    if (!account || !Array.isArray(args.files) || args.files.length < 1 || args.files.length > 10)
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
      endPage: typeof args.end_page === "number" ? args.end_page : undefined };
    // The read planner binds and rechecks storage policy separately. Saving it
    // on this request must not change the identity of the selected files.
    return { account, accountId: route.id, connectedAt: route.account.connectedAt, label: route.account.alias || route.account.label,
      files, supported, range };
  }
  const identity = (args: Record<string, unknown>, ctx: ToolContext) => JSON.stringify(plan(args, ctx));
  return {
    app, name, scheduledConnector: "composio", label: drive ? "Read Drive files" : "Read email attachments", live: true,
    description: `Read up to ten files listed by ${listing} in this run, on one account. Composio stores temporary copies for 24 hours. Local PDF, DOCX, XLSX, PPTX, text and PNG/JPEG OCR, 20 MiB per file. No saved file. Never use HTTP or install parsers.`,
    parameters: obj({ account: opt(str()), files: drive ? arr(obj({ file_id: str() })) : arr(obj({ message_id: str(), attachment_id: str() })),
      start_page: opt(int()), end_page: opt(int()), online_ocr: onlineOcrParameter }),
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
      }, p.range, signal, ctx.scheduled ? file => JSON.stringify([file.message, file.id]) : undefined,
      ocrFallback(ctx, args.online_ocr, () => identity(args, ctx) === ctx.reviewedTarget));
    },
  };
}
