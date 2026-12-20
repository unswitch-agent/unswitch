import { cookieOf, mintAudioTicket, resolveRequestOrigin, verifiedBody } from "../security/gate.ts";
// Audio artifact streaming route with HTTP Range seeking support.

import { existsSync } from "node:fs";
import { Hono } from "hono";
import { OFFICE_MIME, officeFormat, officeName } from "../../shared/office.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { audioFile, openAudioFile } from "../store/audio.ts";
import { removeArtifact } from "../store/artifacts.ts";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import { hasPdfMagic, isPdfAttachment, MAX_PDF_EXTRACT_BYTES, renderPdfPreview } from "../documents/pdf.ts";
import { evictArtifactSearchText, searchArtifacts } from "../files/artifact-search.ts";
import { scrubLearningForDeletedSource } from "../learning/store.ts";
import { availableFileBytes, chatFilePath, FileQuotaError, openChatFile, readChatFile, storeChatFile } from "../store/chat-files.ts";
import { emit, flush, flushIfDirty, LOCAL_USER, save, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
const MAX_BATCH_IDS = 500;

function parseIdList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_BATCH_IDS) return null;
  }
  return out.length > 0 ? out : null;
}

// Bound in-flight bodies as well as the files that have finished writing.
let pendingUploadBytes = 0, pendingUploads = 0;
const MAX_PENDING_UPLOAD_BYTES = 2 * MAX_CONNECTOR_FILE_BYTES;

export const artifactRoutes = new Hono();

artifactRoutes.post("/artifacts/search", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  if (typeof raw.query !== "string") return c.json({ error: "Search query must be a string." }, 400);
  const query = raw.query.slice(0, 500);
  const scope = typeof raw.scope === "string" ? raw.scope : null;
  const limit = typeof raw.limit === "number" && Number.isFinite(raw.limit) ? raw.limit : 50;
  try {
    const result = await searchArtifacts(uid, { query, scope, limit, signal: c.req.raw.signal });
    return c.json(result);
  } catch {
    if (c.req.raw.signal.aborted) return c.json({ error: "Search cancelled." }, 408);
    return c.json({ error: "Could not search saved files. Try again." }, 500);
  }
});

artifactRoutes.post("/artifacts/batch-delete", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const ids = parseIdList(raw.ids);
  if (!ids) return c.json({ error: "Select between 1 and 500 files to delete." }, 400);

  const state = user(uid);
  const deletedIds: string[] = [];
  const failedIds: string[] = [];
  let removedAny = false;

  for (const id of ids) {
    const artifact = state.artifacts.find((a) => a.id === id);
    if (!artifact) {
      evictArtifactSearchText(id);
      deletedIds.push(id);
      continue;
    }
    try {
      removeArtifact(uid, artifact, { deferSave: true });
      evictArtifactSearchText(id);
      deletedIds.push(id);
      removedAny = true;
    } catch {
      failedIds.push(id);
    }
  }

  if (removedAny) {
    try {
      flush();
    } catch {
      return c.json({ error: "Could not finish removing the saved files. Try again." }, 500);
    }
  }

  if (failedIds.length > 0 && deletedIds.length === 0) {
    return c.json({ error: "Could not remove the saved files. Try again." }, 500);
  }
  return c.json({ ok: failedIds.length === 0, deletedIds, failedIds });
});

artifactRoutes.delete("/artifacts/:id", c => {
  const id = c.req.param("id");
  const state = user(uid);
  const artifact = state.artifacts.find(a => a.id === id);
  try {
    if (artifact) removeArtifact(uid, artifact);
    scrubLearningForDeletedSource(uid, { artifactId: id });
    evictArtifactSearchText(id);
    flushIfDirty();
  } catch {
    return c.json({ error: "Could not remove the saved file. Try again." }, 500);
  }
  return c.json({ ok: true });
});

artifactRoutes.post("/chats/:id/files", async (c) => {
  const chatId = c.req.param("id");
  const state = user(uid);
  const chat = state.chats.find(chat => chat.id === chatId);
  if (!chat) return c.json({ error: "Chat unavailable." }, 404);
  const originalProject = chat.projectId;
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_CONNECTOR_FILE_BYTES) {
    return c.json({ error: "File exceeds 64 MiB." }, 413);
  }
  const remaining = availableFileBytes(state, chatId);
  if (remaining < 0) return c.json({ error: "Attachment storage limit reached." }, 413);

  const limit = c.req.header("content-length") !== undefined && Number.isSafeInteger(declared) && declared >= 0
    ? Math.min(remaining, declared) : remaining;
  if (pendingUploads >= 16 || pendingUploadBytes + limit > MAX_PENDING_UPLOAD_BYTES) {
    return c.json({ error: "Other uploads are in progress. Try again when one finishes." }, 429);
  }
  pendingUploads++;
  pendingUploadBytes += limit;
  let data;
  try {
    data = await readBoundedStream(c.req.raw.body, limit);
  } finally {
    pendingUploadBytes -= limit;
    pendingUploads--;
  }
  if (!data) return c.json({ error: "File exceeds the allowed upload size limit." }, 413);
  if (!verifiedBody(c, data)) return c.json({ error: "The authenticated request body changed." }, 401);
  const freshState = user(uid);
  if (!freshState.chats.some((chat) => chat.id === chatId)) return c.json({ error: "Chat unavailable." }, 404);
  if (originalProject && !freshState.projects.some(project => project.id === originalProject)) {
    return c.json({ error: "The project was deleted during the upload." }, 409);
  }
  let file;
  try {
    file = storeChatFile(freshState, chatId, c.req.query("name") || "attachment", c.req.header("X-File-Type") || "", data, "upload");
  } catch (err) {
    if (err instanceof FileQuotaError) return c.json({ error: err.message }, 413);
    throw err;
  }
  emit(uid, { type: "artifact", artifact: file });
  save();
  return c.json(file);
});

artifactRoutes.post("/artifacts/:id/download", async (c) => {
  const file = user(uid).artifacts.find(a => a.id === c.req.param("id"));
  if (!file) return c.json({ error: "File unavailable." }, 404);
  const native = officeFormat(file);
  const format = c.req.query("format") ?? native;
  if (format !== native && !(file.kind === "document" && (format === "pdf" || format === "docx"))) {
    return c.json({ error: "Unsupported export format." }, 400);
  }
  try {
    if (file.file && format === native) {
      const storedPath = chatFilePath(file.id);
      if (!existsSync(storedPath)) return c.json({ error: "File unavailable." }, 404);
      const mime = native ? OFFICE_MIME[native] : "application/octet-stream";
      if (!user(uid).artifacts.includes(file)) return c.json({ error: "File unavailable." }, 404);
      const blob = openChatFile(file.id);
      return c.body(blob.stream(), 200, {
        "Content-Type": mime,
        "Content-Length": String(blob.size),
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.title)}`,
        "X-Content-Type-Options": "nosniff",
      });
    }
    if (native && (format === native || format === "pdf" || format === "docx")) {
      // Historical artifacts store just their preview. Generate their download from that source.
      const { renderOffice } = await import("../documents/render.ts");
      const name = officeName(file.title, format);
      const bytes = await renderOffice({ ...file, title: name.slice(0, -(format.length + 1)) }, format, c.req.raw.signal);
      if (!user(uid).artifacts.includes(file)) return c.json({ error: "File unavailable." }, 404);
      return c.body(new Uint8Array(bytes), 200, {
        "Content-Type": OFFICE_MIME[format],
        "Cache-Control": "no-store",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        "X-Content-Type-Options": "nosniff",
      });
    }
    return c.json({ error: "File unavailable." }, 404);
  } catch {
    return c.json({ error: "The file could not be exported." }, 422);
  }
});

artifactRoutes.post("/artifacts/:id/pdf-preview", async (c) => {
  const artifact = user(uid).artifacts.find((a) => a.id === c.req.param("id"));
  if (!artifact) return c.json({ error: "File unavailable." }, 404);
  if (!artifact.file || !isPdfAttachment(artifact.title, artifact.file.mime)) {
    return c.json({ error: "Only PDF files support page previews." }, 400);
  }
  if (artifact.file.bytes > MAX_PDF_EXTRACT_BYTES) {
    return c.json({ error: "This PDF exceeds the 20 MB preview limit.", code: "too-large" }, 413);
  }
  const rawPage = c.req.query("page");
  if (rawPage !== undefined && !/^\d+$/.test(rawPage)) {
    return c.json({ error: "Choose a valid page number." }, 400);
  }
  const page = rawPage ? Number(rawPage) : 1;
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) {
    return c.json({ error: "Choose a valid page number." }, 400);
  }
  let storedPath: string;
  try {
    storedPath = chatFilePath(artifact.id);
  } catch {
    return c.json({ error: "File unavailable." }, 404);
  }
  if (!existsSync(storedPath)) return c.json({ error: "File unavailable." }, 404);
  const bytes = readChatFile(artifact.id);
  if (!hasPdfMagic(bytes)) {
    return c.json({ error: "This file does not appear to be a valid PDF document.", code: "invalid-pdf" }, 422);
  }
  let result;
  try {
    result = await renderPdfPreview(bytes, page, c.req.raw.signal);
  } catch {
    if (c.req.raw.signal.aborted) return c.json({ error: "PDF preview cancelled." }, 408);
    return c.json({ error: "Could not render this PDF page.", code: "render-failed" }, 422);
  }
  if (!user(uid).artifacts.includes(artifact)) return c.json({ error: "File unavailable." }, 404);
  if (!result.ok) {
    if (result.code === "page-out-of-range") {
      return c.json(
        { error: result.error, code: result.code, ...(result.pageCount !== undefined ? { pageCount: result.pageCount } : {}) },
        400,
      );
    }
    if (result.code === "too-large") {
      return c.json({ error: result.error, code: result.code }, 413);
    }
    return c.json({ error: result.error, code: result.code }, 422);
  }
  return c.body(new Uint8Array(result.png), 200, {
    "Content-Type": "image/png",
    "Content-Length": String(result.png.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Pdf-Page": String(result.page),
    "X-Pdf-Page-Count": String(result.pageCount),
    "X-Pdf-Width": String(result.width),
    "X-Pdf-Height": String(result.height),
  });
});

artifactRoutes.post("/artifacts/:id/audio-ticket", (c) => {
  const id = c.req.param("id");
  const artifact = user(uid).artifacts.find((a) => a.id === id && a.kind === "audio");
  if (!artifact) return c.json({ error: "That recording no longer exists." }, 404);
  return c.json({ ticket: mintAudioTicket(cookieOf(c), artifact.id, resolveRequestOrigin(c).isHttps) });
});

artifactRoutes.get("/artifacts/:id/audio", (c) => {
  const artifact = user(uid).artifacts.find((a) => a.id === c.req.param("id") && a.kind === "audio");
  if (!artifact) return c.json({ error: "That recording no longer exists." }, 404);
  const format = artifact.audio?.format === "mp3" ? "mp3" : "wav";
  let file: string;
  try {
    file = audioFile(artifact.id, format);
  } catch {
    return c.json({ error: "That recording no longer exists." }, 404);
  }
  if (!existsSync(file)) return c.json({ error: "That recording is no longer on this computer." }, 404);
  const blob = openAudioFile(artifact.id, format);
  const size = blob.size;
  const headers: Record<string, string> = {
    "Content-Type": format === "mp3" ? "audio/mpeg" : "audio/wav",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (c.req.query("download") !== undefined) {
    const name = artifact.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "recording";
    headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}.${format}`;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      blob.close();
      return c.body(null, 416, { "Content-Range": `bytes */${size}` });
    }
    return c.body(blob.stream(start, end), 206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
  }
  return c.body(blob.stream(), 200, { ...headers, "Content-Length": String(size) });
});
