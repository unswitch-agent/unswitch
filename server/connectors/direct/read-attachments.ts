import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { downloadName } from "../../../shared/connector-files.ts";
import { asRecord } from "../../../shared/record.ts";
import { readRoom, startPosition } from "../../core/read-budget.ts";
import type { ToolContext, ToolSpec } from "../../core/tools.ts";
import { ocrFallback, onlineOcrParameter, startAtParameter, readTemporaryFiles } from "../../documents/attachment.ts";
import { MAIL_PROFILES, type DirectMailAppId } from "./mail-rules.ts";
import { directAccountReads, directSources, resolveDirectAccounts, reviewDirectAction, touchDirectUsed, type DirectAccountSecret } from "./store.ts";

interface Selection { folder: string; uid: number; uid_validity: string; part: string }
interface Part extends Selection { name: string; mime?: string; bytes?: number }

export function directAttachmentReader(app: DirectMailAppId, fetchPart: (account: DirectAccountSecret,
  args: Selection, signal?: AbortSignal) => Promise<Buffer>) {
  const profile = MAIL_PROFILES[app];
  const byRun = new WeakMap<object, Map<string, Part>>();
  const key = (account: DirectAccountSecret, ref: Selection) =>
    JSON.stringify([account.id, account.connectedAt, ref.folder, ref.uid, ref.uid_validity, ref.part]);
  function observe(ctx: ToolContext, account: DirectAccountSecret, folder: string, uid: number,
    result: { uidValidity?: string; attachments: { part?: string; filename?: string; contentType?: string; size?: number }[] }) {
    if (!result.uidValidity) return;
    const scope = ctx.runIdentity ?? ctx;
    const listed = byRun.get(scope) ?? new Map<string, Part>();
    for (const file of result.attachments.slice(0, 200)) {
      if (!file.part) continue;
      const part = { folder, uid, uid_validity: result.uidValidity, part: file.part,
        name: downloadName(file.filename || "attachment"), mime: file.contentType, bytes: file.size };
      listed.set(key(account, part), part);
      if (listed.size > 500) listed.delete(listed.keys().next().value!);
    }
    byRun.set(scope, listed);
  }
  function plan(args: Record<string, unknown>, ctx: ToolContext) {
    const account = resolveDirectAccounts(app, profile.name, args.account, { requireSingle: true })[0];
    const listed = byRun.get(ctx.runIdentity ?? ctx);
    if (!Array.isArray(args.files) || !args.files.length || args.files.length > 10) throw new Error("Select one to ten listed attachments.");
    const parts = args.files.map(raw => {
      const ref = asRecord(raw);
      if (!ref || typeof ref.uid !== "number" || typeof ref.uid_validity !== "string" || typeof ref.part !== "string")
        throw new Error("Use the UID, mailbox generation and part returned by reading the message.");
      const file = listed?.get(key(account, { folder: typeof args.folder === "string" ? args.folder : "INBOX",
        uid: ref.uid, uid_validity: ref.uid_validity, part: ref.part }));
      if (!file) throw new Error("Read the message in this account and folder before selecting attachments.");
      return file;
    });
    if (new Set(parts).size !== parts.length) throw new Error("Select each attachment only once.");
    return { account, parts };
  }
  const identity = (args: Record<string, unknown>, ctx: ToolContext) => {
    const { account, parts } = plan(args, ctx);
    return JSON.stringify([account.id, account.connectedAt, parts]);
  };
  const tool: ToolSpec = {
    name: profile.prefix + "_read_attachments", label: "Read mail attachments", app, live: true,
    description: "Extract text locally without keeping a copy. Select up to ten listed attachments in one folder (PDF, Office, text, JPEG/PNG OCR, up to 20 MiB each).",
    parameters: obj({ account: opt(str()), folder: opt(str()), files: arr(obj({ uid: int(), uid_validity: str(), part: str() })),
      start_page: opt(int()), end_page: opt(int()), start_at: startAtParameter, online_ocr: onlineOcrParameter }),
    scheduledScopes: () => [app, "documents"],
    running: () => "Reading mail attachments",
    sources: args => directSources(app, args.account, "single"),
    targetIdentity: identity,
    accountReads: (args, ctx) => directAccountReads(app, "Read attachments", args, "single")
      .map(read => ({ ...read, files: plan(args, ctx).parts })),
    review: (args, ctx) => {
      try {
        const { account } = plan(args, ctx);
        return reviewDirectAction(ctx.userId, app, null, undefined, { ...ctx, accountId: account.id });
      } catch (err) { return { outcome: "refuse", reason: (err as Error).message }; }
    },
    run: async (args, ctx, signal) => {
      const { account, parts } = plan(args, ctx);
      if (identity(args, ctx) !== ctx.reviewedTarget) throw new Error("The attachment or account changed.");
      const result = await readTemporaryFiles(parts, part => fetchPart(account, part, signal),
        { startPage: args.start_page, endPage: args.end_page, startAt: startPosition(args.start_at), maxChars: readRoom(ctx) }, signal, ctx.scheduled ? part => key(account, part) : undefined,
        ocrFallback(ctx, args.online_ocr, () => identity(args, ctx) === ctx.reviewedTarget));
      touchDirectUsed(ctx.userId, app);
      return result;
    },
  };
  return { observe, tool };
}
