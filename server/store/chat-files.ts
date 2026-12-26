import { translator } from "../../shared/messages.ts";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { downloadName, MAX_CONNECTOR_FILE_BYTES, MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import type { OfficeSource } from "../../shared/office.ts";
import type { Artifact, ChatFileSource, Slide } from "../../shared/types.ts";
import { convertWavToMp3 } from "../voice/mp3.ts";
import { audioFile, openAudioFile } from "./audio.ts";
import { DATA_DIR, newId, user, type UserState } from "./db.ts";
import { brokerDirectory } from "./private.ts";
import { checkBlobDirectory, openBlob, writeBlob } from "./sealed-blobs.ts";

const root = join(DATA_DIR, "chat-files");
export const CHAT_FILES_TOTAL_BYTES = 1024 ** 3;

let artifactMutationHook: ((artifactId: string) => void) | null = null;
/** Registers a cache-invalidation callback for newly saved or deleted chat files without circular imports. */
export function registerArtifactMutationHook(cb: (artifactId: string) => void): void {
  artifactMutationHook = cb;
}
/** Notifies the search index that an artifact was added or removed. */
export function notifyArtifactMutated(artifactId: string): void {
  artifactMutationHook?.(artifactId);
}

function filePath(id: string): string {
  if (!/^art_[a-f0-9]{16}$/.test(id)) throw new Error("Unknown file.");
  checkBlobDirectory(root);
  return join(root, id);
}

export function totalChatFileBytes(state: UserState): number {
  let total = 0;
  for (const artifact of state.artifacts) {
    if (artifact.file) total += artifact.file.bytes;
  }
  return total;
}

/** Writes restored binary file bytes privately (`0600`) for an imported artifact ID and returns the disk path. */
export function writeRestoredChatFile(id: string, data: Uint8Array): string {
  const target = filePath(id);
  brokerDirectory(root);
  writeBlob(target, `chat-files/${id}`, data, { exclusive: true });
  return target;
}

export class FileQuotaError extends Error {}

export function availableFileBytes(state: UserState, chatId: string): number {
  let count = 0, chatBytes = 0, totalBytes = 0;
  for (const artifact of state.artifacts) {
    if (!artifact.file) continue;
    totalBytes += artifact.file.bytes;
    if (artifact.chatId === chatId) { count++; chatBytes += artifact.file.bytes; }
  }
  return count >= 64 ? -1 : Math.min(MAX_CONNECTOR_FILE_BYTES, 256 * 1024 ** 2 - chatBytes, 1024 ** 3 - totalBytes);
}

export function storeChatFile(state: UserState, chatId: string, filename: string, mime: string, data: Buffer, source: ChatFileSource, preview?: OfficeSource): Artifact {
  const chat = state.chats.find(c => c.id === chatId);
  if (!chat) throw new Error("Chat unavailable.");
  if (data.length > availableFileBytes(state, chatId)) throw new FileQuotaError("Attachment storage limit reached.");
  const artifact: Artifact = { kind: "file", ...preview, id: newId("art"), chatId, projectId: chat.projectId, title: downloadName(filename),
    createdAt: Date.now(), file: { source, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : "application/octet-stream" } };
  brokerDirectory(root);
  writeBlob(filePath(artifact.id), `chat-files/${artifact.id}`, data, { exclusive: true });
  state.artifacts.unshift(artifact);
  artifactMutationHook?.(artifact.id);
  return artifact;
}

export function chatFile(userId: string, chatId: string, id: unknown): Artifact {
  const file = user(userId).artifacts.find(a => a.file && a.chatId === chatId && a.id === id);
  if (!file) throw new Error("Choose a file attached in this chat.");
  return file;
}

export type AttachableArtifactSource = "upload" | "generated-file" | "generated-audio" | "connector";

export interface AttachableArtifact {
  artifact: Artifact;
  id: string;
  name: string;
  mimetype: string;
  bytes: number;
  sha256: string;
  source: AttachableArtifactSource;
  sourceLabel: string;
  inspectableText?: string;
  opaque: boolean;
  readBytes: () => Buffer;
}

function audioDownloadName(title: string, format: "wav" | "mp3"): string {
  const ext = `.${format}`;
  const cleanTitle = downloadName(title);
  const stripped = cleanTitle.replace(/\.(?:wav|mp3)$/i, "");
  const base = Array.from(stripped).slice(0, 180 - ext.length).join("").trim() || "recording";
  return `${base}${ext}`;
}

let lastWavTranscode: { rawSha256: string; bytes: Buffer; sha256: string } | null = null;

function tryTranscodeWavToMp3(rawWav: Buffer, rawSha256: string): { bytes: Buffer; sha256: string } | null {
  if (lastWavTranscode?.rawSha256 === rawSha256) {
    return { bytes: lastWavTranscode.bytes, sha256: lastWavTranscode.sha256 };
  }
  try {
    const bytes = convertWavToMp3(rawWav);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    lastWavTranscode = { rawSha256, bytes, sha256 };
    return { bytes, sha256 };
  } catch {
    // Malformed or unsupported legacy WAV: keep original bytes so normal size limits report cleanly.
    return null;
  }
}

function slidesText(slides: readonly Slide[]): string {
  const parts: string[] = [];
  for (const slide of slides) {
    for (const value of [slide.kicker, slide.title, slide.subtitle, slide.notes]) {
      if (value?.trim()) parts.push(value.trim());
    }
    if (slide.bullets?.length) parts.push(...slide.bullets);
    for (const col of slide.columns ?? []) {
      parts.push(col.heading);
      if (col.body) parts.push(col.body);
      if (col.bullets?.length) parts.push(...col.bullets);
    }
    for (const metric of slide.metrics ?? []) {
      parts.push([metric.label, metric.value, metric.detail].filter(Boolean).join(": "));
    }
    if (slide.table) {
      if (slide.table.headers.length) parts.push(slide.table.headers.join("\t"));
      for (const row of slide.table.rows) parts.push(row.join("\t"));
    }
    if (slide.chart) {
      if (slide.chart.title) parts.push(slide.chart.title);
      if (slide.chart.categories.length) parts.push(slide.chart.categories.join(", "));
      for (const s of slide.chart.series) parts.push(`${s.name}: ${s.values.join(", ")}`);
    }
    for (const step of slide.steps ?? []) {
      parts.push([step.label, step.title, step.detail].filter(Boolean).join(" — "));
    }
    if (slide.quote) parts.push([slide.quote.text, slide.quote.author, slide.quote.role].filter(Boolean).join(" — "));
    if (slide.callout) parts.push([slide.callout.title, slide.callout.text].filter(Boolean).join(": "));
  }
  return parts.join("\n").trim();
}

/** Extract plain searchable text from structured artifact fields (audio transcript, markdown, tables, slides). */
export function artifactStructuredText(artifact: Artifact): string | undefined {
  if (artifact.kind === "audio" && artifact.audio?.transcript?.length) {
    const text = artifact.audio.transcript.map(t => (t.speaker ? `${t.speaker}: ${t.text}` : t.text)).join("\n\n").trim();
    if (text) return text;
  }
  if (typeof artifact.markdown === "string" && artifact.markdown.trim()) return artifact.markdown.trim();
  if (artifact.columns?.length || artifact.rows?.length) {
    const lines = [
      ...(artifact.columns?.length ? [artifact.columns.join("\t")] : []),
      ...(artifact.rows ?? []).map(row => row.join("\t")),
    ].join("\n").trim();
    if (lines) return lines;
  }
  if (artifact.slides?.length) {
    const meta = [artifact.presentation?.subtitle, artifact.presentation?.author, artifact.presentation?.date].filter(Boolean).join("\n");
    const body = slidesText(artifact.slides);
    const combined = [meta, body].filter(Boolean).join("\n\n").trim();
    if (combined) return combined;
  }
  return undefined;
}

function artifactInspectableText(artifact: Artifact, rawBytes?: Buffer): string | undefined {
  const structured = artifactStructuredText(artifact);
  if (structured) return structured;
  if (rawBytes && artifact.file?.source === "generated" && rawBytes.length <= 512 * 1024 &&
      /^(?:text\/|application\/(?:json|xml|csv|x-ndjson))/i.test(artifact.file.mime)) {
    const text = rawBytes.toString("utf8").trim();
    if (text) return text;
  }
  return undefined;
}

export interface ResolveAttachableOptions {
  /** Convert a legacy stored WAV podcast recording into deterministic MP3 bytes. */
  convertWavToMp3?: boolean;
  /** Allow files downloaded from connected apps in this chat (only for destinations that always require one-time human review). */
  allowConnectorFiles?: boolean;
}

/**
 * Resolves a same-chat uploaded file, generated document/spreadsheet/presentation, generated
 * podcast audio recording, or (when explicitly opted in for one-time reviewed uploads) a
 * downloaded connector attachment. Email sends keep connector attachments blocked so untrusted
 * instructions cannot forward third-party attachments via standing grants.
 */
export function resolveAttachableArtifact(
  userId: string,
  chatId: string,
  id: unknown,
  locale = "en",
  options?: ResolveAttachableOptions,
): AttachableArtifact {
  if (typeof id !== "string" || !/^art_[a-f0-9]{16}$/.test(id)) {
    throw new Error("Choose a file or recording created or uploaded in this chat.");
  }
  const artifact = user(userId).artifacts.find(a => a.chatId === chatId && a.id === id);
  if (!artifact) throw new Error("Choose a file or recording created or uploaded in this chat.");
  const t = translator(locale);

  if (artifact.file) {
    const src = artifact.file.source;
    if (src !== "upload" && src !== "generated" && !(src === "connector" && options?.allowConnectorFiles)) {
      throw new Error("Downloaded attachments cannot be forwarded automatically. Inspect the file and attach it yourself.");
    }
    const storedPath = filePath(artifact.id);
    if (!existsSync(storedPath)) throw new Error("That file is no longer available on this computer.");
    const readBytes = () => readChatFile(artifact.id);
    const data = readBytes();
    if (data.length > MAX_CONNECTOR_FILE_BYTES) throw new Error("Attachment exceeds the maximum file size.");
    const sha256 = createHash("sha256").update(data).digest("hex");
    if (artifact.file.sha256 && artifact.file.sha256 !== sha256) {
      throw new Error("The attachment changed. Review the transfer again.");
    }
    const inspectableText = src === "generated" ? artifactInspectableText(artifact, data) : undefined;
    return {
      artifact,
      id: artifact.id,
      name: downloadName(artifact.title),
      mimetype: artifact.file.mime,
      bytes: data.length,
      sha256,
      source: src === "upload" ? "upload" : src === "connector" ? "connector" : "generated-file",
      sourceLabel: src === "upload"
        ? t("files.uploaded")
        : src === "connector"
          ? t("files.connector")
          : t("files.generated"),
      inspectableText,
      opaque: src === "connector" ? true : src === "generated" ? !inspectableText : false,
      readBytes,
    };
  }

  if (artifact.kind === "audio" && artifact.audio) {
    const storedFormat = artifact.audio.format === "mp3" ? "mp3" : "wav";
    const storedPath = audioFile(artifact.id, storedFormat);
    if (!existsSync(storedPath)) throw new Error("That recording is no longer on this computer.");
    const readRaw = () => openAudioFile(artifact.id, storedFormat).read();
    const rawData = readRaw();
    if (rawData.length > MAX_CONNECTOR_FILE_BYTES) throw new Error("Recording exceeds the maximum file size.");
    const rawSha256 = createHash("sha256").update(rawData).digest("hex");
    let format: "wav" | "mp3" = storedFormat;
    let data: Buffer = rawData;
    let sha256 = rawSha256;
    let readBytes: () => Buffer = readRaw;
    if (storedFormat === "wav" && options?.convertWavToMp3) {
      const converted = tryTranscodeWavToMp3(rawData, rawSha256);
      if (converted) {
        format = "mp3";
        data = converted.bytes;
        sha256 = converted.sha256;
        readBytes = () => {
          const latest = readRaw();
          if (createHash("sha256").update(latest).digest("hex") !== rawSha256) {
            throw new Error("The attachment changed. Review the transfer again.");
          }
          return converted.bytes;
        };
      }
    }
    const inspectableText = artifactInspectableText(artifact);
    return {
      artifact,
      id: artifact.id,
      name: audioDownloadName(artifact.title, format),
      mimetype: format === "mp3" ? "audio/mpeg" : "audio/wav",
      bytes: data.length,
      sha256,
      source: "generated-audio",
      sourceLabel: t("files.generatedPodcast"),
      inspectableText,
      opaque: !inspectableText,
      readBytes,
    };
  }

  throw new Error("Choose a file or recording created or uploaded in this chat.");
}

/**
 * Resolves email attachments and automatically converts oversized legacy WAV podcast recordings
 * to compact MP3 so previously recorded episodes can still fit within email attachment limits.
 */
export function resolveEmailAttachments(
  userId: string,
  chatId: string,
  ids: readonly unknown[],
  locale = "en",
  maxBytes = MAX_EMAIL_ATTACHMENT_BYTES,
): AttachableArtifact[] {
  const files = ids.map(id => resolveAttachableArtifact(userId, chatId, id, locale));
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  if (totalBytes <= maxBytes) return files;
  if (!files.some(f => f.source === "generated-audio" && f.mimetype === "audio/wav")) return files;
  return files.map(f =>
    f.source === "generated-audio" && f.mimetype === "audio/wav"
      ? resolveAttachableArtifact(userId, chatId, f.id, locale, { convertWavToMp3: true })
      : f,
  );
}

export const chatFilePath = (id: string) => filePath(id);
export const openChatFile = (id: string) => openBlob(filePath(id), `chat-files/${id}`);
export const readChatFile = (id: string) => openChatFile(id).read();
export const removeChatFile = (id: string) => rmSync(filePath(id), { force: true });
export const removeChatFiles = () => {
  lastWavTranscode = null;
  rmSync(root, { recursive: true, force: true });
};
