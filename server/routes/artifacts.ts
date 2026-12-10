import { cookieOf, mintAudioTicket, resolveRequestOrigin, verifiedBody } from "../security/gate.ts";
// Audio artifact streaming route with HTTP Range seeking support.

import { createReadStream, existsSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { OFFICE_MIME, officeFormat, officeName } from "../../shared/office.ts";
import { readBoundedStream } from "../connectors/bounded-http.ts";
import { audioFile } from "../store/audio.ts";
import { removeArtifact } from "../store/artifacts.ts";
import { MAX_CONNECTOR_FILE_BYTES } from "../../shared/connector-files.ts";
import { availableFileBytes, chatFilePath, FileQuotaError, storeChatFile } from "../store/chat-files.ts";
import { emit, flushIfDirty, LOCAL_USER, save, user } from "../store/db.ts";

const uid = LOCAL_USER;
// Bound in-flight bodies as well as the files that have finished writing.
let pendingUploadBytes = 0, pendingUploads = 0;
const MAX_PENDING_UPLOAD_BYTES = 2 * MAX_CONNECTOR_FILE_BYTES;

export const artifactRoutes = new Hono();

artifactRoutes.delete("/artifacts/:id", c => {
  const id = c.req.param("id");
  const state = user(uid);
  const artifact = state.artifacts.find(a => a.id === id);
  try {
    if (artifact) removeArtifact(uid, artifact);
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
      const size = statSync(storedPath).size;
      const mime = native ? OFFICE_MIME[native] : "application/octet-stream";
      if (!user(uid).artifacts.includes(file)) return c.json({ error: "File unavailable." }, 404);
      const stream = Readable.toWeb(createReadStream(storedPath)) as ReadableStream;
      return c.body(stream, 200, {
        "Content-Type": mime,
        "Content-Length": String(size),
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
  const size = statSync(file).size;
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
    if (start >= size || start > end) return c.body(null, 416, { "Content-Range": `bytes */${size}` });
    const stream = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream;
    return c.body(stream, 206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
  }
  return c.body(Readable.toWeb(createReadStream(file)) as ReadableStream, 200, { ...headers, "Content-Length": String(size) });
});
