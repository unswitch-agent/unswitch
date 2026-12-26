// What a file in a ZIP export holds: its details, its content and, for a visual, its checked description.

import { downloadName } from "../../shared/connector-files.ts";
import { VISUAL_HUES, type Artifact, type ChatFileSource, type PresentationMeta, type Slide, type VisualHue, type VisualRenderElement, type VisualSpec } from "../../shared/types.ts";
import { oneOf } from "../routes/validation.ts";
import { ARTIFACT_KINDS, asRecord, MIME_RE, safeCleanLine, safeTimestamp } from "./data-transfer-sanitize.ts";

const FILE_SOURCES: readonly ChatFileSource[] = ["upload", "generated", "connector"];
const VISUAL_HUE_SET = new Set<string>(VISUAL_HUES);
export const ARTIFACT_ID_RE = /^art_[a-f0-9]{16}$/;

export function exportArtifactMeta(artifact: Artifact): Artifact {
  return {
    id: artifact.id,
    chatId: artifact.chatId,
    ...(artifact.projectId !== undefined ? { projectId: artifact.projectId } : {}),
    kind: artifact.kind,
    title: artifact.title,
    createdAt: artifact.createdAt,
    ...(artifact.file
      ? {
          file: {
            ...(artifact.file.source ? { source: artifact.file.source } : {}),
            bytes: artifact.file.bytes,
            mime: artifact.file.mime,
            ...(artifact.file.sha256 ? { sha256: artifact.file.sha256 } : {}),
            ...(artifact.file.pdfForm ? { pdfForm: true } : {}),
          },
        }
      : {}),
    ...(artifact.markdown !== undefined ? { markdown: artifact.markdown } : {}),
    ...(artifact.columns ? { columns: [...artifact.columns] } : {}),
    ...(artifact.rows ? { rows: artifact.rows.map((row) => [...row]) } : {}),
    ...(artifact.slides ? { slides: artifact.slides } : {}),
    ...(artifact.presentation ? { presentation: artifact.presentation } : {}),
    ...(artifact.audio
      ? {
          audio: {
            seconds: artifact.audio.seconds,
            bytes: artifact.audio.bytes,
            transcript: artifact.audio.transcript.map((t) => ({ speaker: t.speaker, text: t.text })),
            ...(artifact.audio.format ? { format: artifact.audio.format } : {}),
            ...(artifact.audio.voice ? { voice: artifact.audio.voice } : {}),
          },
        }
      : {}),
    ...(artifact.visual ? { visual: artifact.visual } : {}),
  };
}

function sanitizeVisualSpec(raw: unknown): VisualSpec | undefined {
  const rec = asRecord(raw);
  if (!rec || typeof rec.title !== "string") return undefined;
  const uiRec = asRecord(rec.ui);
  if (!uiRec || typeof uiRec.root !== "string" || !uiRec.root.trim()) return undefined;
  const rawElements = asRecord(uiRec.elements);
  if (!rawElements) return undefined;
  const keys = Object.keys(rawElements);
  if (keys.length === 0 || keys.length > 300) return undefined;
  const elements: Record<string, VisualRenderElement> = {};
  for (const k of keys) {
    const el = asRecord(rawElements[k]);
    if (!el || typeof el.type !== "string") continue;
    const props = asRecord(el.props) ?? {};
    const children = Array.isArray(el.children) ? el.children.filter((c): c is string => typeof c === "string") : undefined;
    const slotsRec = asRecord(el.slots);
    let slots: Record<string, string[]> | undefined;
    if (slotsRec) {
      slots = {};
      for (const [sk, sv] of Object.entries(slotsRec)) {
        if (Array.isArray(sv)) slots[sk] = sv.filter((item): item is string => typeof item === "string");
      }
    }
    elements[k] = {
      type: el.type.slice(0, 80),
      props,
      ...(children ? { children } : {}),
      ...(slots ? { slots } : {}),
    };
  }
  if (!Object.hasOwn(elements, uiRec.root)) return undefined;
  const theme = typeof rec.theme === "string" && VISUAL_HUE_SET.has(rec.theme) ? (rec.theme as VisualHue) : undefined;
  const uiState = asRecord(uiRec.state) ?? undefined;
  return {
    title: rec.title.slice(0, 200),
    ...(typeof rec.subtitle === "string" ? { subtitle: rec.subtitle.slice(0, 300) } : {}),
    ...(theme ? { theme } : {}),
    ...(typeof rec.spokenSummary === "string" ? { spokenSummary: rec.spokenSummary.slice(0, 1000) } : {}),
    ui: { root: uiRec.root, elements, ...(uiState ? { state: uiState } : {}) },
  };
}

export interface PlannedArtifactImport {
  oldId: string;
  artifact: Artifact;
  fileBytes?: Buffer;
  audioBytes?: { format: "wav" | "mp3"; data: Buffer };
}

export function sanitizeArtifactStructure(
  rawItem: unknown,
  opts: {
    targetId: string;
    chatId: string;
    projectId: string | null;
    fileBytes?: Buffer;
    fileSha256?: string;
    audioBytes?: { format: "wav" | "mp3"; data: Buffer };
  },
): Artifact | null {
  const rec = asRecord(rawItem);
  if (!rec) return null;
  const kind = oneOf(rec.kind, ARTIFACT_KINDS);
  if (!kind) return null;

  const title = downloadName(safeCleanLine(rec.title, 200, "Untitled"));
  const createdAt = safeTimestamp(rec.createdAt, Date.now());
  const rawFile = asRecord(rec.file);
  const file: Artifact["file"] | undefined =
    opts.fileBytes !== undefined
      ? {
          source: oneOf(rawFile?.source, FILE_SOURCES) ?? "upload",
          bytes: opts.fileBytes.length,
          mime: typeof rawFile?.mime === "string" && MIME_RE.test(rawFile.mime) ? rawFile.mime : "application/octet-stream",
          ...(opts.fileSha256 ? { sha256: opts.fileSha256 } : {}),
          ...(rawFile?.pdfForm === true ? { pdfForm: true } : {}),
        }
      : undefined;

  const markdown = typeof rec.markdown === "string" ? rec.markdown : undefined;
  const columns = Array.isArray(rec.columns)
    ? rec.columns.map((c) => typeof c === "string" ? c : "")
    : undefined;
  const rows = Array.isArray(rec.rows)
    ? rec.rows.map((row) => (Array.isArray(row) ? row.map((cell) => typeof cell === "string" ? cell : "") : []))
    : undefined;
  const slides = Array.isArray(rec.slides) ? (rec.slides as Slide[]) : undefined;
  const presentation = asRecord(rec.presentation) ? (rec.presentation as PresentationMeta) : undefined;
  const visual = sanitizeVisualSpec(rec.visual);

  let audio: Artifact["audio"] | undefined;
  const rawAudio = asRecord(rec.audio);
  if (kind === "audio" && rawAudio && opts.audioBytes) {
    const transcript = Array.isArray(rawAudio.transcript)
      ? rawAudio.transcript.flatMap((entry) => {
          const er = asRecord(entry);
          if (!er || typeof er.speaker !== "string" || typeof er.text !== "string") return [];
          return [{ speaker: er.speaker, text: er.text }];
        })
      : [];
    const seconds = typeof rawAudio.seconds === "number" && Number.isFinite(rawAudio.seconds) && rawAudio.seconds >= 0
      ? Math.round(rawAudio.seconds)
      : 0;
    const voice = rawAudio.voice === "local" || rawAudio.voice === "elevenlabs" ? rawAudio.voice : undefined;
    audio = {
      seconds,
      bytes: opts.audioBytes.data.length,
      transcript,
      format: opts.audioBytes.format,
      ...(voice ? { voice } : {}),
    };
  }

  // Ensure the artifact has real content (avoid broken dangling file/audio references).
  if (kind === "file" && !file) return null;
  if (kind === "audio" && !audio) return null;
  if (kind === "visual" && !visual && !markdown) return null;
  if (kind === "document" && markdown === undefined && !file) return null;
  if (kind === "spreadsheet" && !columns && !rows && !file) return null;
  if (kind === "presentation" && !slides && !file) return null;

  return {
    id: opts.targetId,
    chatId: opts.chatId,
    projectId: opts.projectId,
    kind,
    title,
    createdAt,
    ...(file ? { file } : {}),
    ...(markdown !== undefined ? { markdown } : {}),
    ...(columns ? { columns } : {}),
    ...(rows ? { rows } : {}),
    ...(slides ? { slides } : {}),
    ...(presentation ? { presentation } : {}),
    ...(audio ? { audio } : {}),
    ...(visual ? { visual } : {}),
  };
}
