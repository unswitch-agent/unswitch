import { translator } from "../../shared/messages.ts";
import type { FileTarget } from "./target.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { OFFICE_MIME, officeFormat } from "../../shared/office.ts";
import type { Artifact, FolderGrant, SourceId } from "../../shared/types.ts";
import { shownPath } from "../../shared/windows-paths.ts";
import { attachmentText, matchesAttachmentType, ocrFallback, onlineOcrParameter, readPdfDocument, startAtParameter, validateAttachmentCopy } from "../documents/attachment.ts";
import { MAX_PDF_EXTRACT_BYTES, pdfPaginationHint, textContinuationHint } from "../documents/pdf.ts";
import { pdfFormTools } from "../tools/pdf-forms.ts";
import { chatFile, readChatFile } from "../store/chat-files.ts";
import { formatBytes } from "../../shared/format.ts";
import { readRoom, startPosition } from "../core/read-budget.ts";
import { registerToolProvider, type ApprovalRequest, type Review, type ToolContext, type ToolSpec } from "../core/tools.ts";
import { user } from "../store/db.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { folderWriteOffer, icloudPolicyError, resolveShared, usableGrants, type EffectiveFolderGrant } from "./grants.ts";
import { artifactWriteLimit, decideHostWrite, MAX_HOST_WRITE_BYTES, norm, OFFICE_BINARY_TYPES } from "./rules.mjs";
import { sharedNotesRoot } from "./notes-roots.ts";
import { fileRequest, sandboxAllowsFiles } from "./sandbox/index.ts";

const MAX_WRITE_BYTES = MAX_HOST_WRITE_BYTES;
const MAX_EDITS_PER_CALL = 20;
const CARD_CHARS = 12_000;
const day = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");

export function formatFileList(out: { path: string; entries: { name: string; kind: string; size: number; modified: number }[] }, suffix = ""): { text: string; summary: string } {
  const lines = out.entries.map((e) =>
    e.kind === "folder" ? `[folder] ${e.name}/` : e.kind === "link" ? `[link, not followed] ${e.name}` : e.kind === "other" ? `[not an ordinary file] ${e.name}` : `${e.name} · ${formatBytes(e.size)} · ${day(e.modified)}`,
  );
  return {
    text: wrapUntrusted("file-list", `${out.path}\n${lines.length ? lines.join("\n") : "(empty)"}`, "a local folder"),
    summary: `${out.entries.length} ${out.entries.length === 1 ? "item" : "items"}${suffix}`,
  };
}

export function formatFileSearch(
  out: { hits: { path: string; match: string; size: number; modified: number }[]; complete: boolean },
  emptyText = "Nothing matched.",
): { text: string; summary: string } {
  return {
    text: out.hits.length
      ? wrapUntrusted(
          "file-search",
          `${out.hits.map((h) => `${h.path} · ${formatBytes(h.size)} · ${day(h.modified)} · matched ${h.match}`).join("\n")}${out.complete ? "" : "\n(More results exist; narrow the search.)"}`,
          "a local folder",
        )
      : emptyText,
    summary: out.hits.length ? `Found ${out.hits.length} ${out.hits.length === 1 ? "file" : "files"}` : "Nothing matched",
  };
}

export function formatFileRead(out: { path: string; text: string; size: number; truncated: boolean }, showTruncatedInSummary = true): { text: string; summary: string; paged: true } {
  return {
    paged: true,
    text: wrapUntrusted(
      "file",
      `${out.path} (${formatBytes(out.size)})${out.truncated ? " [part of the file]" : ""}\n\n${out.text}`,
      "a local file",
    ),
    summary: `Read ${path.basename(out.path)}${showTruncatedInSummary && out.truncated ? " (part)" : ""}`,
  };
}

export function formatCardPreview(content: string): { body: string; details?: string; partial: boolean } {
  const cut = content.length > CARD_CHARS;
  return {
    body: cut ? `${content.slice(0, CARD_CHARS)}\n… (${(content.length - CARD_CHARS).toLocaleString()} more characters; see everything below)` : content,
    details: cut ? content : undefined,
    partial: cut,
  };
}

async function readDocumentBytes(targetPath: string, grants: FolderGrant[], sched: { scheduled?: boolean }, signal?: AbortSignal) {
  const CHUNK_BYTES = 4 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let offset = 0;
  let totalSize = 0;
  let stamp: string | undefined;
  let canonicalPath = targetPath;
  while (true) {
    signal?.throwIfAborted();
    const part = await fileRequest<{ path: string; size: number; stamp: string; offset: number; base64: string }>(
      grants,
      "readDocumentChunk",
      { path: targetPath, offset, length: CHUNK_BYTES, ...(stamp ? { stamp } : {}) },
      undefined,
      undefined,
      sched,
    );
    canonicalPath = part.path;
    totalSize = part.size;
    stamp = part.stamp;
    const buf = Buffer.from(part.base64, "base64");
    chunks.push(buf);
    offset += buf.length;
    if (offset >= totalSize || buf.length === 0 || offset > MAX_PDF_EXTRACT_BYTES) break;
  }
  const documentBytes = Buffer.concat(chunks);
  return { documentBytes, canonicalPath, totalSize };
}

export interface FileEditOp {
  old_text: string;
  new_text: string;
}

export function normalizeEdits(raw: unknown): FileEditOp[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EDITS_PER_CALL) {
    throw new Error(`Provide between 1 and ${MAX_EDITS_PER_CALL} targeted edits.`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object") throw new Error(`Edit ${idx + 1} is not valid.`);
    const rec = item as Record<string, unknown>;
    if (typeof rec.old_text !== "string" || !rec.old_text.length || typeof rec.new_text !== "string") {
      throw new Error(`Edit ${idx + 1} needs non-empty old_text and string new_text.`);
    }
    return { old_text: rec.old_text, new_text: rec.new_text };
  });
}

/** Formats targeted edits as a concise line diff so the approval card clearly shows only what changes. */
export function formatEditDiff(edits: FileEditOp[]): string {
  return edits
    .map((edit, idx) => {
      const oldLines = edit.old_text.replace(/\r\n/g, "\n").split("\n");
      const newLines = edit.new_text.replace(/\r\n/g, "\n").split("\n");
      let start = 0;
      while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
      let endOld = oldLines.length;
      let endNew = newLines.length;
      while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
        endOld--;
        endNew--;
      }
      const beforeCtx = oldLines.slice(Math.max(0, start - 2), start).map((l) => `  ${l}`);
      const removed = oldLines.slice(start, endOld).map((l) => `- ${l}`);
      const added = newLines.slice(start, endNew).map((l) => `+ ${l}`);
      const afterCtx = oldLines.slice(endOld, Math.min(oldLines.length, endOld + 2)).map((l) => `  ${l}`);
      const header = edits.length > 1 ? `Edit ${idx + 1}:\n` : "";
      return `${header}${[...beforeCtx, ...removed, ...added, ...afterCtx].join("\n")}`;
    })
    .join("\n\n");
}

export function reviewedFile(targetPath: string, ctx: { reviewedTarget?: string }): FileTarget {
  if (!ctx.reviewedTarget) throw new Error("The file has not been inspected. Review it again.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(ctx.reviewedTarget);
  } catch {
    throw new Error("The file could not be inspected. Review it again.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The file could not be inspected. Review it again.");
  }
  const target = parsed as FileTarget & { inspectError?: unknown };
  if (typeof target.inspectError === "string" && target.inspectError) {
    throw new Error(target.inspectError);
  }
  if (typeof target.path !== "string" || norm(target.path) !== norm(targetPath)) {
    throw new Error("The inspected path changed. Review it again.");
  }
  return target;
}

type SaveArtifactArgs = { file_id: string; path: string };

// Rechecks can reuse a successful inspection of identical bytes. Permission and destination checks always run.
const validatedCopies = new WeakMap<Artifact, string>();

function artifactSource(args: SaveArtifactArgs, ctx: ToolContext) {
  const file = chatFile(ctx.userId, ctx.chatId, args.file_id);
  const meta = file.file!;
  const attachment = meta.source === "upload" || meta.source === "connector";
  const generated = officeFormat(file);
  const format = attachment ? path.extname(file.title).slice(1).toLowerCase() : generated;
  const limit = format && artifactWriteLimit(format);
  if (!format || !limit || (attachment
    ? file.kind !== "file" || !matchesAttachmentType(format, meta.mime)
    : !generated || meta.mime !== OFFICE_MIME[generated])) {
    throw new Error("Choose a supported PDF, Office, JPEG, PNG, TXT, CSV or TSV file from this chat.");
  }
  if (meta.bytes > limit) throw new Error(`Use the download button for files larger than ${limit / 1024 ** 2} MiB.`);
  const state = user(ctx.userId);
  const target = resolveShared(state, args.path, "write", { scheduled: ctx.scheduled });
  if (path.extname(target.path).toLowerCase() !== "." + format) throw new Error(`Use a filename ending in .${format}.`);
  const sha256 = meta.sha256 ?? createHash("sha256").update(readChatFile(file.id)).digest("hex");
  const artifact = { id: file.id, title: file.title, source: meta.source, format, mime: meta.mime, bytes: meta.bytes, sha256 };
  return { state, file, target, attachment, artifact };
}

function artifactBytes(artifact: ReturnType<typeof artifactSource>["artifact"]) {
  const payload = readChatFile(artifact.id);
  if (payload.length !== artifact.bytes || createHash("sha256").update(payload).digest("hex") !== artifact.sha256) {
    throw new Error("The file changed. Review it again.");
  }
  return payload;
}

async function artifactIdentity(args: SaveArtifactArgs, ctx: ToolContext) {
  try {
    const { state, file, target, attachment, artifact } = artifactSource(args, ctx);
    const sched = { scheduled: ctx.scheduled };
    const stat = await fileRequest<FileTarget>(usableGrants(state, "read", sched), "inspect", { path: target.path }, undefined, undefined, sched);
    if (!stat.exists && attachment) {
      const bytes = artifactBytes(artifact);
      const key = JSON.stringify(artifact);
      if (validatedCopies.get(file) !== key) {
        await validateAttachmentCopy(bytes, artifact.format);
        validatedCopies.set(file, key);
      }
    }
    return JSON.stringify({ ...stat, artifact });
  } catch (err) {
    return JSON.stringify({ inspectError: err instanceof Error ? err.message : "That file cannot be inspected." });
  }
}

function artifactDestination(args: SaveArtifactArgs, ctx: ToolContext) {
  const { state, file, target, attachment, artifact } = artifactSource(args, ctx);
  const stat: FileTarget & { artifact?: unknown } = reviewedFile(target.path, ctx);
  if (stat.exists) throw new Error("That filename already exists. Choose a new name to save this copy.");
  const key = JSON.stringify(artifact);
  if (JSON.stringify(stat.artifact) !== key || (attachment && validatedCopies.get(file) !== key)) {
    throw new Error("The file changed. Review it again.");
  }
  const decision = decideHostWrite({ ...target, notesRoot: stat.notesRoot ?? sharedNotesRoot(state), allowOfficeBinary: true });
  if (decision.outcome === "refuse") throw new Error(decision.reason);
  return { state, file, target, decision, artifact };
}

export interface ResolvedFolderWrite {
  path: string;
  grants: FolderGrant[];
  grant: EffectiveFolderGrant | { id?: string; mode: "read" | "write"; writePolicy?: "ask" | "never"; allowUntrustedUpdates?: boolean; path: string };
  accountId?: string;
  accountLabel?: string;
}

export interface FolderToolsAdapter {
  prefix: string;
  app: SourceId;
  accountParam?: ReturnType<typeof opt>;
  labels: { list: string; search: string; read: string; edit: string; write: string };
  descriptions: { list: string; search: string; read: string; edit: string; write: string };
  paramDesc: {
    listPath: string;
    searchFolder: string;
    readPath: string;
    editPath: string;
    editOld: string;
    editNew: string;
    editsList: string;
    writePath: string;
    writeContent: string;
  };
  running: {
    list: (args: Record<string, unknown>) => string;
    search: (args: Record<string, unknown>) => string;
    read: (args: Record<string, unknown>) => string;
    edit: (args: Record<string, unknown>) => string;
    write: (args: Record<string, unknown>) => string;
  };
  cardTitles: { edit: string; replace: string; create: string };
  listSummarySuffix?: string;
  emptySearchText?: string;
  showTruncatedInSummary: boolean;
  missingEditReason: string;
  officeBinaryRefusal?: { review: string; run: string };
  writeTooLargeRunReason?: string;
  listEmptyRoot?: (userId: string, opts?: { scheduled?: boolean }) => { text: string; summary: string };
  resolveRead: (
    userId: string,
    rawPath: unknown,
    args: Record<string, unknown>,
    kind: "list" | "search" | "read",
    opts?: { scheduled?: boolean },
  ) => { path: string | undefined; grants: FolderGrant[] };
  resolveWrite: (
    userId: string,
    rawPath: unknown,
    args: Record<string, unknown>,
    opts?: { scheduled?: boolean },
  ) => ResolvedFolderWrite;
  canInspectWrite?: (userId: string) => boolean;
  sources?: ToolSpec["sources"];
  readAccountReads?: (actionLabel: string) => ToolSpec["accountReads"];
  writeAccountReads?: (toolName: string) => ToolSpec["accountReads"];
  reviewRead?: ToolSpec["review"];
  reviewWrite: (
    ctx: ToolContext,
    resolved: ResolvedFolderWrite,
    decision: ReturnType<typeof decideHostWrite>,
    buildCard: (forceAsk: boolean) => ApprovalRequest,
  ) => Review;
  afterRun?: (userId: string) => void;
}

/**
 * Shared 5-tool folder factory (`list`, `search`, `read`, `edit`, `write`) used by both
 * local shared folders (`files_*`) and synced iCloud Drive (`icloud_drive_*`).
 */
export function buildFolderTools(adapter: FolderToolsAdapter): ToolSpec[] {
  const withAccount = <T extends Parameters<typeof obj>[0]>(fields: T) =>
    obj(adapter.accountParam ? { ...fields, account: adapter.accountParam } : fields);

  const inspectWriteTarget = (includeEdits: boolean) => async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    if (adapter.canInspectWrite && !adapter.canInspectWrite(ctx.userId)) return "";
    try {
      const sched = { scheduled: ctx.scheduled };
      const resolved = adapter.resolveWrite(ctx.userId, args.path, args, sched);
      const edits = includeEdits && Array.isArray(args.edits) ? args.edits : undefined;
      return JSON.stringify(
        await fileRequest<FileTarget>(
          resolved.grants,
          "inspect",
          edits ? { path: resolved.path, edits } : { path: resolved.path },
          undefined,
          undefined,
          sched,
        ),
      );
    } catch (err) {
      return JSON.stringify({ inspectError: err instanceof Error ? err.message : "That file cannot be inspected." });
    }
  };

  const editName = `${adapter.prefix}_edit`;
  const writeName = `${adapter.prefix}_write`;

  return [
    {
      name: `${adapter.prefix}_list`,
      label: adapter.labels.list,
      app: adapter.app,
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: adapter.descriptions.list,
      parameters: withAccount({ path: opt(str({ description: adapter.paramDesc.listPath })) }),
      running: adapter.running.list,
      ...(adapter.sources ? { sources: adapter.sources } : {}),
      ...(adapter.readAccountReads ? { accountReads: adapter.readAccountReads("List files") } : {}),
      ...(adapter.reviewRead ? { review: adapter.reviewRead } : {}),
      run: async (a, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        if (adapter.listEmptyRoot && (!a.path || !String(a.path).trim())) {
          return adapter.listEmptyRoot(ctx.userId, sched);
        }
        const { path: targetPath, grants } = adapter.resolveRead(ctx.userId, a.path, a, "list", sched);
        const out = await fileRequest<{ path: string; entries: { name: string; kind: string; size: number; modified: number }[] }>(
          grants,
          "list",
          { path: targetPath },
          undefined,
          undefined,
          sched,
        );
        adapter.afterRun?.(ctx.userId);
        return formatFileList(out, adapter.listSummarySuffix ?? "");
      },
    },
    {
      name: `${adapter.prefix}_search`,
      label: adapter.labels.search,
      app: adapter.app,
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: adapter.descriptions.search,
      parameters: withAccount({
        query: str({ description: "Words to look for." }),
        folder: opt(str({ description: adapter.paramDesc.searchFolder })),
      }),
      running: adapter.running.search,
      ...(adapter.sources ? { sources: adapter.sources } : {}),
      ...(adapter.readAccountReads ? { accountReads: adapter.readAccountReads("Search files") } : {}),
      ...(adapter.reviewRead ? { review: adapter.reviewRead } : {}),
      run: async (a, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const { path: root, grants } = adapter.resolveRead(ctx.userId, a.folder, a, "search", sched);
        const out = await fileRequest<{ hits: { path: string; match: string; size: number; modified: number }[]; complete: boolean }>(
          grants,
          "search",
          { root, query: a.query },
          undefined,
          undefined,
          sched,
        );
        adapter.afterRun?.(ctx.userId);
        const result = formatFileSearch(out, adapter.emptySearchText);
        return ctx.scheduled ? { ...result, citationKeys: out.hits.map(hit => hit.path) } : result;
      },
    },
    {
      name: `${adapter.prefix}_read`,
      label: adapter.labels.read,
      app: adapter.app,
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: true,
      description: adapter.descriptions.read,
      parameters: withAccount({
        path: str({ description: adapter.paramDesc.readPath }),
        online_ocr: onlineOcrParameter,
        max_bytes: opt(int({ description: "Read at most this many bytes (for text files). Defaults to what the model can take in one read." })),
        start_page: opt(int({ description: "1-based starting page number for PDF files (default 1)." })),
        end_page: opt(int({ description: "1-based inclusive ending page number for PDF files." })),
        start_at: startAtParameter,
      }),
      running: adapter.running.read,
      ...(adapter.sources ? { sources: adapter.sources } : {}),
      ...(adapter.readAccountReads ? { accountReads: adapter.readAccountReads("Read file") } : {}),
      ...(adapter.reviewRead ? { review: adapter.reviewRead } : {}),
      run: async (a, ctx, signal) => {
        const sched = { scheduled: ctx.scheduled };
        const [startAt, maxChars] = [startPosition(a.start_at), readRoom(ctx)];
        const readTool = adapter.prefix === "icloud_drive" ? "icloud_drive_read" as const : "files_read" as const;
        const { path: targetPath, grants } = adapter.resolveRead(ctx.userId, a.path, a, "read", sched);
        const read = (file: Parameters<typeof formatFileRead>[0]) => {
          const result = formatFileRead(file, adapter.showTruncatedInSummary);
          return ctx.scheduled ? { ...result, citationKeys: [file.path] } : result;
        };
        if (targetPath && /\.(pdf|docx|xlsx|pptx|png|jpe?g)$/i.test(targetPath)) {
          const { documentBytes, canonicalPath, totalSize } = await readDocumentBytes(targetPath, grants, sched, signal);
          const fallback = ocrFallback(ctx, a.online_ocr,
            () => adapter.resolveRead(ctx.userId, a.path, a, "read", sched).path === targetPath);
          if (path.extname(targetPath).toLowerCase() !== ".pdf") {
            const text = await attachmentText({ name: canonicalPath }, documentBytes, { startAt, maxChars }, signal, fallback);
            adapter.afterRun?.(ctx.userId);
            return read({ path: canonicalPath, text, size: totalSize, truncated: false });
          }
          const startPage = typeof a.start_page === "number" ? a.start_page : undefined;
          const endPage = typeof a.end_page === "number" ? a.end_page : undefined;
          const extracted = await readPdfDocument(canonicalPath, documentBytes, { startPage, endPage, startAt, maxChars }, signal, fallback);
          adapter.afterRun?.(ctx.userId);
          if (!extracted.ok) {
            return { isError: true, text: `Could not read ${canonicalPath}: ${extracted.error}`, summary: `Could not read ${path.basename(canonicalPath)}` };
          }
          if (extracted.noText) {
            return formatFileRead({
              path: canonicalPath,
              text: `(This PDF has ${extracted.pageCount} ${extracted.pageCount === 1 ? "page" : "pages"} with no selectable text — it appears to be scanned or image-only.) ${extracted.ocrNotice ?? ""}`.trim(),
              size: totalSize,
              truncated: false,
            }, adapter.showTruncatedInSummary);
          }
          if (startPage && startPage > extracted.pageCount) {
            return formatFileRead({
              path: canonicalPath,
              text: `(This PDF has only ${extracted.pageCount} ${extracted.pageCount === 1 ? "page" : "pages"}; requested start_page=${startPage}.)`,
              size: totalSize,
              truncated: false,
            }, adapter.showTruncatedInSummary);
          }
          return read({ path: canonicalPath, size: totalSize, truncated: extracted.truncated,
            text: extracted.text + pdfPaginationHint(extracted, { tool: readTool, path: canonicalPath }) });
        }
        const out = await fileRequest<{ path: string; text: string; size: number; truncated: boolean; next?: number }>(
          grants,
          "read",
          {
            path: targetPath,
            maxBytes: Math.min(Math.max(Number(a.max_bytes) || maxChars, 1_000), maxChars),
            offset: startAt ?? 0,
          },
          undefined, undefined, sched,
        );
        adapter.afterRun?.(ctx.userId);
        return read({ ...out, text: (out.text || (startAt ? "(nothing more in this file)" : "")) +
          textContinuationHint(out.next, { tool: readTool, path: out.path }) });
      },
    },
    {
      name: editName,
      label: adapter.labels.edit,
      app: adapter.app,
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      description: adapter.descriptions.edit,
      parameters: withAccount({
        path: str({ description: adapter.paramDesc.editPath }),
        edits: arr(
          obj({
            old_text: str({ description: adapter.paramDesc.editOld }),
            new_text: str({ description: adapter.paramDesc.editNew }),
          }),
          { description: adapter.paramDesc.editsList },
        ),
      }),
      running: adapter.running.edit,
      ...(adapter.sources ? { sources: adapter.sources } : {}),
      ...(adapter.writeAccountReads ? { accountReads: adapter.writeAccountReads(editName) } : {}),
      targetIdentity: inspectWriteTarget(true),
      review: (a, ctx) => {
        let resolved: ResolvedFolderWrite;
        let edits: FileEditOp[];
        let stat: FileTarget;
        try {
          resolved = adapter.resolveWrite(ctx.userId, a.path, a, { scheduled: ctx.scheduled });
          edits = normalizeEdits(a.edits);
          stat = reviewedFile(resolved.path, ctx);
        } catch (err) {
          const reason = err instanceof Error ? err.message : "That file cannot be edited.";
          const retryable = /^Edit \d+ (?:did not match any text|matched more than one place) in /.test(reason);
          return { outcome: "refuse", reason, ...(retryable ? { retryable: true } : {}) };
        }
        if (!stat.exists) return { outcome: "refuse", reason: adapter.missingEditReason };
        if (stat.size > MAX_WRITE_BYTES) {
          return { outcome: "refuse", reason: "That file is too large to edit this way (the limit is 2 MB)." };
        }
        const state = user(ctx.userId);
        const decision = decideHostWrite({
          path: stat.path,
          grant: resolved.grant,
          existingMode: stat.mode,
          notesRoot: stat.notesRoot ?? sharedNotesRoot(state),
          externalUntrustedRead: ctx.externalUntrustedRead,
          existingTarget: true,
          content: stat.editReview,
        });
        if (decision.outcome === "refuse") return decision;
        const diff = formatEditDiff(edits);
        return adapter.reviewWrite(ctx, resolved, decision, (forceAsk) => ({
          kind: "write",
          app: adapter.app,
          ...(resolved.accountLabel ? { account: resolved.accountLabel } : {}),
          title: adapter.cardTitles.edit,
          fields: [
            { label: "File", value: path.basename(stat.path) },
            { label: "In", value: shownPath(path.dirname(stat.path)) },
            { label: "Changes", value: `${edits.length} ${edits.length === 1 ? "edit" : "edits"}` },
          ],
          ...formatCardPreview(stat.editReview ?? diff),
          ...(resolved.accountId ? {} : folderWriteOffer(resolved.grant, resolved.path)), // A synced account saves its own permission.
          ...(forceAsk || stat.editReview !== undefined ? { noAlways: true, oneTimeReason: "sensitive-file-write" as const } : {}),
        }));
      },
      run: async (a, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const resolved = adapter.resolveWrite(ctx.userId, a.path, a, sched);
        const edits = normalizeEdits(a.edits);
        const out = await fileRequest<{ path: string; bytes: number; replacements: number }>(
          resolved.grants,
          "edit",
          {
            path: resolved.path,
            edits,
            expected: ctx.reviewedTarget,
          },
          undefined,
          undefined,
          sched,
        );
        adapter.afterRun?.(ctx.userId);
        const count = `${out.replacements} ${out.replacements === 1 ? "edit" : "edits"}`;
        return { text: `Updated ${out.path} (${count}, ${formatBytes(out.bytes)}).`, summary: `Updated ${path.basename(out.path)}` };
      },
    },
    {
      name: writeName,
      label: adapter.labels.write,
      app: adapter.app,
      live: true,
      readsPrivateData: true,
      readsUntrustedExternal: false,
      description: adapter.descriptions.write,
      parameters: withAccount({
        path: str({ description: adapter.paramDesc.writePath }),
        content: str({ description: adapter.paramDesc.writeContent }),
      }),
      running: adapter.running.write,
      ...(adapter.sources ? { sources: adapter.sources } : {}),
      ...(adapter.writeAccountReads ? { accountReads: adapter.writeAccountReads(writeName) } : {}),
      targetIdentity: inspectWriteTarget(false),
      review: (a, ctx) => {
        let resolved: ResolvedFolderWrite;
        let stat: FileTarget;
        const content = String(a.content ?? "");
        try {
          resolved = adapter.resolveWrite(ctx.userId, a.path, a, { scheduled: ctx.scheduled });
          if (adapter.officeBinaryRefusal && OFFICE_BINARY_TYPES.has(path.extname(resolved.path).slice(1).toLowerCase())) {
            return { outcome: "refuse", reason: adapter.officeBinaryRefusal.review };
          }
          if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
            return { outcome: "refuse", reason: "That file is too large to save this way (the limit is 2 MB)." };
          }
          stat = reviewedFile(resolved.path, ctx);
        } catch (err) {
          return { outcome: "refuse", reason: err instanceof Error ? err.message : "That file cannot be changed." };
        }
        const state = user(ctx.userId);
        const decision = decideHostWrite({
          path: stat.path,
          grant: resolved.grant,
          existingMode: stat.mode,
          notesRoot: stat.notesRoot ?? sharedNotesRoot(state),
          content,
          externalUntrustedRead: ctx.externalUntrustedRead,
          existingTarget: stat.exists,
        });
        if (decision.outcome === "refuse") return decision;
        const exists = stat.exists;
        return adapter.reviewWrite(ctx, resolved, decision, (forceAsk) => ({
          kind: "write",
          app: adapter.app,
          ...(resolved.accountLabel ? { account: resolved.accountLabel } : {}),
          title: exists ? adapter.cardTitles.replace : adapter.cardTitles.create,
          fields: [
            { label: "File", value: path.basename(stat.path) },
            { label: "In", value: shownPath(path.dirname(stat.path)) },
            { label: "Size", value: formatBytes(Buffer.byteLength(content, "utf8")) },
          ],
          ...formatCardPreview(content),
          ...(resolved.accountId ? {} : folderWriteOffer(resolved.grant, resolved.path)), // A synced account saves its own permission.
          ...(forceAsk ? { noAlways: true, oneTimeReason: "sensitive-file-write" as const } : {}),
        }));
      },
      run: async (a, ctx) => {
        const sched = { scheduled: ctx.scheduled };
        const resolved = adapter.resolveWrite(ctx.userId, a.path, a, sched);
        if (adapter.officeBinaryRefusal && OFFICE_BINARY_TYPES.has(path.extname(resolved.path).slice(1).toLowerCase())) {
          throw new Error(adapter.officeBinaryRefusal.run);
        }
        const content = String(a.content ?? "");
        if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
          throw new Error(adapter.writeTooLargeRunReason ?? "That file is too large to save this way (the limit is 2 MB).");
        }
        const out = await fileRequest<{ path: string; bytes: number; created: boolean }>(
          resolved.grants,
          "write",
          {
            path: resolved.path,
            content,
            expected: ctx.reviewedTarget,
          },
          undefined,
          undefined,
          sched,
        );
        adapter.afterRun?.(ctx.userId);
        return {
          text: `${out.created ? "Created" : "Replaced"} ${out.path} (${formatBytes(out.bytes)}).`,
          summary: `${out.created ? "Created" : "Replaced"} ${path.basename(out.path)}`,
        };
      },
    },
  ];
}

const SAVE_ARTIFACT_TOOL: ToolSpec = {
  name: "files_save_artifact",
  label: "Save a file from this chat",
  app: "local-files",
  live: true,
  readsPrivateData: true,
  readsUntrustedExternal: false,
  description: "Save a generated file or original attachment from this chat by file_id to a new absolute shared path with matching extension. PDF, DOCX, XLSX, PPTX, JPG/JPEG, PNG ≤8 MiB. UTF-8 TXT, CSV, TSV ≤2 MiB. Attachments must be passive and formula-free.",
  parameters: obj({ file_id: str(), path: str() }),
  running: (a) => `Saving ${path.basename(String(a.path ?? ""))}`,
  recheckBeforeRun: true,
  targetIdentity: artifactIdentity,
  review: (a, ctx) => {
    try {
      const { state, target, file, decision } = artifactDestination(a, ctx);
      if (decision.outcome === "allow") return decision;
      const t = translator(state.settings.locale);
      return {
        outcome: "ask",
        request: {
          kind: "write",
          app: "local-files",
          title: t("files.new"),
          fields: [
            { label: t("files.file"), value: file.title },
            { label: t("label.destination"), value: shownPath(target.path) },
            { label: t("files.size"), value: formatBytes(file.file!.bytes) },
          ],
          details: file.id,
          ...folderWriteOffer(target.grant, target.path),
        },
      };
    } catch (err) {
      return { outcome: "refuse", reason: (err as Error).message };
    }
  },
  run: async (a, ctx) => {
    const sched = { scheduled: ctx.scheduled };
    const { state, artifact, target } = artifactDestination(a, ctx);
    const payload = artifactBytes(artifact);
    await fileRequest(usableGrants(state, "read", sched), "saveArtifact", { path: target.path, base64: payload.toString("base64"), expected: ctx.reviewedTarget }, undefined, undefined, sched);
    return { text: `Saved ${target.path} (${formatBytes(payload.length)}).`, summary: `Saved ${path.basename(target.path)}` };
  },
};

const CORE_LOCAL_TOOLS = buildFolderTools({
  prefix: "files",
  app: "local-files",
  labels: {
    list: "Look in a folder",
    search: "Search your files",
    read: "Read a file",
    edit: "Update a file",
    write: "Save a file",
  },
  descriptions: {
    list: "List the user's shared folders (when path is omitted) or the files and folders inside a shared folder.",
    search: "Search the user's shared folders on this computer by file name and, for text files, by content. Returns absolute paths.",
    read: "Read text, PDF, DOCX, XLSX, PPTX or JPEG/PNG from a shared folder using an absolute path. For missing OCR details, use online_ocr=true to request a visual check. Supports start_page and end_page for PDFs.",
    edit: "Update part of an existing text file in a folder the user shared for changes using targeted search-and-replace edits. Always prefer this over files_write when updating an existing file (such as a large note or to-do list) so the rest of the file stays untouched. The user reviews the diff before it is saved. Fails in folders shared for reading only.",
    write: "Create a new text file, or completely replace a small text file, in a folder the user shared for changes. To update an existing file, prefer files_edit instead of creating a separate companion file or rewriting the whole file. The user reviews the file before it is saved. Fails in folders shared for reading only.",
  },
  paramDesc: {
    listPath: "Absolute path of a shared folder or a folder inside one. Omit to list the shared folders, their absolute paths, and their /shared/<grant-id> sandbox paths.",
    searchFolder: "Absolute path of one shared folder to search. Leave out to search all shared folders.",
    readPath: "Absolute path of the file.",
    editPath: "Absolute path of the existing file to update.",
    editOld: "Exact existing text in the file to replace. Include enough surrounding lines so it matches only once.",
    editNew: "Replacement text (may add, edit, or remove lines).",
    editsList: "Ordered list of targeted edits to apply to the file.",
    writePath: "Absolute path of the file to create or replace.",
    writeContent: "The complete text of the file.",
  },
  running: {
    list: (a) => (a?.path ? `Looking in ${path.basename(String(a.path)) || "the folder"}` : "Listing shared folders"),
    search: (a) => `Searching your files for “${String(a.query ?? "").trim()}”`,
    read: (a) => `Reading ${path.basename(String(a.path ?? "")) || "the file"}`,
    edit: (a) => `Updating ${path.basename(String(a.path ?? "")) || "the file"}`,
    write: (a) => `Saving ${path.basename(String(a.path ?? "")) || "the file"}`,
  },
  cardTitles: {
    edit: "Update this file?",
    replace: "Replace this file?",
    create: "Save this new file?",
  },
  showTruncatedInSummary: true,
  missingEditReason: "That file does not exist yet. Use files_write to create it.",
  officeBinaryRefusal: {
    review: "Use files_save_artifact with a PDF or Office file from this chat.",
    run: "Use files_save_artifact with a PDF or Office file from this chat.",
  },
  writeTooLargeRunReason: "That file is too large to save this way (the limit is 2 MB). Save it in smaller parts, or tell the user.",
  listEmptyRoot: (userId, opts) => {
    const state = user(userId);
    const grants = usableGrants(state, "read", opts);
    if (!grants.length) return { text: "No folders are shared.", summary: "No shared folders" };
    const list = grants.map((f) => {
      const canWrite = f.mode === "write" && !icloudPolicyError(state, f.path, "write");
      return `${f.path} (${canWrite ? "read and change" : "read only"}, sandbox: /shared/${f.id})`;
    });
    return { text: list.join("\n"), summary: `${grants.length} shared ${grants.length === 1 ? "folder" : "folders"}` };
  },
  resolveRead: (userId, rawPath, _args, kind, opts) => {
    const state = user(userId);
    const grants = usableGrants(state, "read", opts);
    if (kind === "search") {
      if (!grants.length) throw new Error("No folders on this computer are shared with you yet.");
      return { path: rawPath ? resolveShared(state, rawPath, "read", opts).path : undefined, grants };
    }
    return { path: resolveShared(state, rawPath, "read", opts).path, grants };
  },
  resolveWrite: (userId, rawPath, _args, opts) => {
    const state = user(userId);
    const target = resolveShared(state, rawPath, "write", opts);
    return { path: target.path, grants: usableGrants(state, "read", opts), grant: target.grant };
  },
  reviewWrite: (_ctx, _resolved, decision, buildCard) => {
    if (decision.outcome === "refuse") return decision;
    if (decision.outcome === "allow") return decision;
    return { outcome: "ask", request: buildCard(false) };
  },
});

const [listTool, searchTool, readTool, editTool, writeTool] = CORE_LOCAL_TOOLS;
export const FILE_TOOLS: ToolSpec[] = [
  ...(listTool ? [listTool] : []),
  ...(searchTool ? [searchTool] : []),
  ...(readTool ? [readTool] : []),
  ...(editTool ? [editTool] : []),
  ...pdfFormTools(async (rawPath, ctx, signal) => {
    const state = user(ctx.userId);
    const sched = { scheduled: ctx.scheduled };
    const target = resolveShared(state, rawPath, "read", sched);
    if (!/\.pdf$/i.test(target.path)) throw new Error("Choose a PDF in a shared folder.");
    const { documentBytes, canonicalPath } = await readDocumentBytes(target.path, usableGrants(state, "read", sched), sched, signal);
    return { bytes: documentBytes, title: path.basename(canonicalPath) };
  }),
  SAVE_ARTIFACT_TOOL,
  ...(writeTool ? [writeTool] : []),
];

registerToolProvider({
  id: "local-files",
  // Fail-closed: withhold file tools completely when OS sandboxing is unavailable.
  tools: ({ userId }) => (sandboxAllowsFiles() && user(userId).folders.length ? FILE_TOOLS : []),
});
