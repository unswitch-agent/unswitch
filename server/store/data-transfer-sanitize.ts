// Pure allowlist serializers and strict input sanitizers for ZIP data export & import.
// Keeps exported archives free of internal runtime metadata, secrets, live review payloads,
// and session-bound grants, and validates every imported record before touching disk or state.

import { downloadName } from "../../shared/connector-files.ts";
import { validNotePath } from "../../shared/today-source.ts";
import {
  THINKING_EFFORTS,
  LIVE_DESKTOP_ACTIONS,
  LIVE_DESKTOP_ISSUES,
  LIVE_DESKTOP_HISTORY_LIMIT,
  type LiveDesktopHistory,
  VISUAL_HUES,
  type ActivityPart,
  type ActivityStatus,
  type ApprovalPart,
  type Artifact,
  type ArtifactKind,
  type ArtifactPart,
  type Attachment,
  type Chat,
  type ChatFileSource,
  type ChatMessage,
  type ConnectPart,
  type LinkPart,
  type Memory,
  type MemoryEntity,
  type MemoryGraph,
  type MemoryKind,
  type MemoryPart,
  type MemoryRelation,
  type MemoryScope,
  type MemorySuggestion,
  type MessageStatus,
  type MessageUsage,
  type ModelInfo,
  type Part,
  type PresentationMeta,
  type Project,
  type ScheduledTask,
  type Slide,
  type TextPart,
  type ThinkingPart,
  type VisualHue,
  type VisualRenderElement,
  type VisualSpec,
} from "../../shared/types.ts";
import { DataTransferError } from "./data-transfer-limits.ts";
import { knownModel } from "../core/providers.ts";
import { oneOf, personalityFields } from "../routes/validation.ts";
import { clearReviewPayload, newId, transcriptForDisk, type UserState } from "./db.ts";

const PROJECT_TINTS: readonly Project["tint"][] = ["indigo", "clay", "sage", "sand", "plum"];
const ARTIFACT_KINDS: readonly ArtifactKind[] = ["document", "spreadsheet", "presentation", "audio", "visual", "file"];
const FILE_SOURCES: readonly ChatFileSource[] = ["upload", "generated", "connector"];
const ACTIVITY_STATUSES: readonly ActivityStatus[] = ["running", "waiting", "done", "error", "blocked"];
const MESSAGE_STATUSES: readonly MessageStatus[] = ["streaming", "done", "stopped", "error"];
const MEMORY_KINDS: readonly MemoryKind[] = ["preference", "fact", "decision", "task", "procedure"];
const VISUAL_HUE_SET = new Set<string>(VISUAL_HUES);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
export const ARTIFACT_ID_RE = /^art_[a-f0-9]{16}$/;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Prototype-pollution-safe JSON parser that drops `__proto__`, `constructor`, and `prototype` keys. */
export function parseSafeJson(text: string): unknown {
  return JSON.parse(text, (key, value: unknown) => {
    if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
    return value;
  });
}

function optPos(v: unknown, min = 1): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= min ? Math.round(v) : undefined;
}
function safeTimestamp(value: unknown, fallback: number): number {
  return optPos(value) ?? fallback;
}

function safeString(value: unknown, maxLen: number, fallback = ""): string {
  return typeof value === "string" ? value.slice(0, maxLen) : fallback;
}

function safeCleanLine(value: unknown, maxLen: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, maxLen) || fallback;
}

// ---------- Export allowlists ----------

export function exportProject(p: Project): Project {
  const personality = p.personality ? personalityFields(p.personality) : null;
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    instructions: p.instructions,
    tint: PROJECT_TINTS.includes(p.tint) ? p.tint : "indigo",
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    personality: personality && Object.keys(personality).length > 0 ? personality : null,
  };
}

export function exportChat(c: Chat): Chat {
  return {
    ...(c.externalOrigin ? { externalOrigin: c.externalOrigin } : {}),
    id: c.id,
    title: c.title,
    projectId: c.projectId,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    model: c.model ? { provider: c.model.provider, id: c.model.id } : null,
    thinkingEffort: c.thinkingEffort ?? null,
    pinned: Boolean(c.pinned),
    memoryPaused: Boolean(c.memoryPaused),
    ...(c.untrustedContentRead ? { untrustedContentRead: true } : {}),
    running: false,
    waiting: null,
    preview: c.preview,
  };
}

export { messagesForStorage as exportMessagesMap } from "./db.ts";

export function exportTranscriptsMap(
  chats: readonly Chat[],
  transcripts: UserState["transcripts"],
  messages?: UserState["messages"],
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const chat of chats) {
    const raw = transcripts[chat.id];
    if (Array.isArray(raw)) out[chat.id] = transcriptForDisk(raw, messages?.[chat.id]);
  }
  return out;
}

export function exportMemoryPayload(state: UserState): {
  memories: Memory[];
  graph: MemoryGraph;
  suggestions: MemorySuggestion[];
} {
  const memories: Memory[] = state.memories.map((m) => ({
    id: m.id,
    text: m.text,
    scope: m.scope,
    ...(m.projectId ? { projectId: m.projectId } : {}),
    kind: m.kind,
    origin: m.origin,
    ...(m.sourceChatId ? { sourceChatId: m.sourceChatId } : {}),
    sourceLabel: m.sourceLabel,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    ...(m.outdated ? { outdated: true } : {}),
    ...(m.expiresAt !== undefined ? { expiresAt: m.expiresAt } : {}),
    ...(m.expiredAutomatically ? { expiredAutomatically: true } : {}),
    ...(m.via ? { via: m.via } : {}),
    ...(m.history?.length ? { history: m.history.map((h) => ({ text: h.text, at: h.at })) } : {}),
    ...(m.supersededBy ? { supersededBy: m.supersededBy } : {}),
    ...(m.entities?.length ? { entities: [...m.entities] } : {}),
    ...(m.mapCleared ? { mapCleared: true } : {}),
    ...(m.always ? { always: true } : {}),
    ...(m.pinned ? { pinned: true } : {}),
  }));

  const entities: MemoryEntity[] = state.graph.entities.map((e) => ({
    id: e.id,
    name: e.name,
    type: e.type,
  }));
  const relations: MemoryRelation[] = state.graph.relations.map((r) => ({
    id: r.id,
    from: r.from,
    to: r.to,
    label: r.label,
    memoryId: r.memoryId,
  }));
  const suggestions: MemorySuggestion[] = state.memorySuggestions.map((s) => ({
    id: s.id,
    text: s.text,
    scope: s.scope,
    ...(s.projectId ? { projectId: s.projectId } : {}),
    kind: s.kind,
    origin: s.origin,
    ...(s.fromExternalContext ? { fromExternalContext: true } : {}),
    ...(s.sourceChatId ? { sourceChatId: s.sourceChatId } : {}), sourceLabel: s.sourceLabel, ...(validNotePath(s.sourceNotePath) ? { sourceNotePath: s.sourceNotePath } : {}), createdAt: s.createdAt,
    ...(s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
    ...(s.always ? { always: true } : {}),
    ...(s.entities?.length ? { entities: s.entities.map((e) => ({ name: e.name, ...(e.type ? { type: e.type } : {}) })) } : {}),
    ...(s.relations?.length ? { relations: s.relations.map((r) => ({ from: r.from, label: r.label, to: r.to })) } : {}),
  }));

  return { memories, graph: { entities, relations }, suggestions };
}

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

export function exportSchedule(task: ScheduledTask): ScheduledTask {
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    model: task.model ? { provider: task.model.provider, id: task.model.id } : null,
    projectId: task.projectId,
    ...(task.timeoutMinutes !== undefined ? { timeoutMinutes: task.timeoutMinutes } : {}),
    schedule: { ...task.schedule, ...(task.schedule.daysOfWeek ? { daysOfWeek: [...task.schedule.daysOfWeek] } : {}) },
    enabled: Boolean(task.enabled),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    nextRunAt: task.nextRunAt,
    lastRunAt: task.lastRunAt,
    lastRunStatus: task.lastRunStatus === "running" ? "idle" : task.lastRunStatus,
    lastRunChatId: task.lastRunChatId,
    runCount: task.runCount,
    ...(task.createdBy === "user" || task.createdBy === "assistant" ? { createdBy: task.createdBy } : {}),
    ...(task.privateContext ? { privateContext: true } : {}),
    ...(task.externalUntrustedRead ? { externalUntrustedRead: true } : {}),
    ...(task.needsProjectSelection ? { needsProjectSelection: true } : {}),
  };
}

// ---------- Import sanitizers ----------

export function planProjectImports(
  rawProjects: unknown,
  existingProjects: readonly Project[],
): {
  added: Project[];
  skipped: number;
  projectIdMap: Map<string, string>;
  validProjectIds: Set<string>;
} {
  const now = Date.now();
  const existingIds = new Set(existingProjects.map((p) => p.id));
  const projectIdMap = new Map<string, string>();
  const added: Project[] = [];
  let skipped = 0;

  const list = Array.isArray(rawProjects) ? rawProjects : [];
  for (const rawItem of list) {
    const rec = asRecord(rawItem);
    if (!rec) throw new DataTransferError("The archive contains an invalid project.");
    const oldId = typeof rec.id === "string" ? rec.id : "";
    if (oldId && existingIds.has(oldId)) {
      projectIdMap.set(oldId, oldId);
      skipped++;
      continue;
    }
    const name = safeCleanLine(rec.name, 60);
    if (!name) throw new DataTransferError("The archive contains an unnamed project.");
    const id = oldId && SAFE_ID_RE.test(oldId) && !existingIds.has(oldId) ? oldId : newId("prj");
    existingIds.add(id);
    if (oldId) projectIdMap.set(oldId, id);

    const rawTint = oneOf(rec.tint, PROJECT_TINTS);
    const tint: Project["tint"] = rawTint ?? PROJECT_TINTS[(existingProjects.length + added.length) % PROJECT_TINTS.length]!;
    const createdAt = safeTimestamp(rec.createdAt, now);
    const updatedAt = safeTimestamp(rec.updatedAt, createdAt);
    const pFields = rec.personality && typeof rec.personality === "object" ? personalityFields(rec.personality) : null;

    added.push({
      id,
      name,
      description: safeString(rec.description, 200).trim(),
      instructions: safeString(rec.instructions, 4000),
      tint,
      createdAt,
      updatedAt,
      personality: pFields && Object.keys(pFields).length > 0 ? pFields : null,
    });
  }

  return { added, skipped, projectIdMap, validProjectIds: existingIds };
}

export function planChatImports(
  rawChats: unknown,
  existingChats: readonly Chat[],
  projectIdMap: ReadonlyMap<string, string>,
  validProjectIds: ReadonlySet<string>,
): {
  added: { oldId: string; chat: Chat }[];
  skipped: number;
  chatIdMap: Map<string, string>;
  validChatIds: Set<string>;
} {
  const now = Date.now();
  const existingIds = new Set(existingChats.map((c) => c.id));
  const chatIdMap = new Map<string, string>();
  const added: { oldId: string; chat: Chat }[] = [];
  let skipped = 0;

  const list = Array.isArray(rawChats) ? rawChats : [];
  for (const rawItem of list) {
    const rec = asRecord(rawItem);
    if (!rec) throw new DataTransferError("The archive contains an invalid chat.");
    const oldId = typeof rec.id === "string" ? rec.id : "";
    if (oldId && existingIds.has(oldId)) {
      chatIdMap.set(oldId, oldId);
      skipped++;
      continue;
    }
    const id = oldId && SAFE_ID_RE.test(oldId) && !existingIds.has(oldId) ? oldId : newId("chat");
    existingIds.add(id);
    if (oldId) chatIdMap.set(oldId, id);

    const rawProjectId = typeof rec.projectId === "string" ? rec.projectId : null;
    const mappedProject = rawProjectId ? (projectIdMap.get(rawProjectId) ?? rawProjectId) : null;
    const projectId = mappedProject && validProjectIds.has(mappedProject) ? mappedProject : null;
    if (rec.projectId != null && !projectId) {
      throw new DataTransferError("An imported chat has no matching project.", 422);
    }
    const model = rec.model === null || rec.model === undefined ? null : (knownModel(rec.model) ?? null);
    const thinkingEffort =
      rec.thinkingEffort === null || rec.thinkingEffort === undefined
        ? null
        : (oneOf(rec.thinkingEffort, THINKING_EFFORTS) ?? null);
    const createdAt = safeTimestamp(rec.createdAt, now);
    const updatedAt = safeTimestamp(rec.updatedAt, createdAt);

    const chat: Chat = {
      id,
      title: safeCleanLine(rec.title, 80, "Imported chat"),
      ...(rec.externalOrigin === "telegram" || rec.externalOrigin === "signal" || rec.externalOrigin === "slack" || rec.externalOrigin === "telebee" || rec.externalOrigin === "clawcall" ? { externalOrigin: rec.externalOrigin } : {}),
      projectId,
      createdAt,
      updatedAt,
      model,
      thinkingEffort,
      pinned: rec.pinned === true,
      memoryPaused: rec.memoryPaused === true,
      ...(rec.untrustedContentRead === true ? { untrustedContentRead: true } : {}),
      running: false,
      waiting: null,
      preview: safeCleanLine(rec.preview, 240),
    };
    added.push({ oldId, chat });
  }

  return { added, skipped, chatIdMap, validChatIds: existingIds };
}

function sanitizeAttachment(raw: unknown, artifactIdMap: ReadonlyMap<string, string>): Attachment | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawId = typeof rec.id === "string" && rec.id.trim() ? rec.id.slice(0, 80) : newId("att");
  const mappedId = artifactIdMap.get(rawId) ?? rawId;
  const name = safeCleanLine(rec.name, 200, "file");
  const size = typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0 ? Math.round(rec.size) : 0;
  const mime = typeof rec.mime === "string" && MIME_RE.test(rec.mime) ? rec.mime : "application/octet-stream";
  const text = typeof rec.text === "string" ? rec.text : undefined;
  return { id: mappedId, name, size, mime, ...(text !== undefined ? { text } : {}) };
}

function sanitizeModelInfo(raw: unknown): ModelInfo | undefined {
  const rec = asRecord(raw);
  if (!rec || typeof rec.provider !== "string" || typeof rec.id !== "string" || typeof rec.name !== "string") {
    return undefined;
  }
  return {
    provider: rec.provider.slice(0, 60),
    id: rec.id.slice(0, 120),
    name: rec.name.slice(0, 120),
    ...(typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) ? { contextWindow: rec.contextWindow } : {}),
    ...(typeof rec.reasoning === "boolean" ? { reasoning: rec.reasoning } : {}),
    ...(typeof rec.note === "string" ? { note: rec.note.slice(0, 200) } : {}),
  };
}

function sanitizeUsage(raw: unknown): MessageUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const num = (k: string) => {
    const v = rec[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
  };
  const totalTokens = num("totalTokens");
  if (totalTokens === 0 && num("input") === 0 && num("output") === 0) return undefined;
  const cost = typeof rec.cost === "number" && Number.isFinite(rec.cost) && rec.cost >= 0 ? rec.cost : undefined;
  return {
    input: num("input"),
    output: num("output"),
    cacheRead: num("cacheRead"),
    cacheWrite: num("cacheWrite"),
    totalTokens,
    ...(cost !== undefined ? { cost } : {}),
  };
}

function sanitizePart(
  raw: unknown,
  artifactIdMap: ReadonlyMap<string, string>,
  projectIdMap: ReadonlyMap<string, string>,
  validProjectIds: ReadonlySet<string>,
): Part | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.type !== "string") return null;
  const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.slice(0, 80) : newId("part");

  switch (rec.type) {
    case "text":
      if (typeof rec.text !== "string") return null;
      return { type: "text", id, text: rec.text } satisfies TextPart;

    case "thinking": {
      if (typeof rec.text !== "string" || !rec.text.trim()) return null;
      const createdAt = optPos(rec.createdAt), durationMs = optPos(rec.durationMs, 0);
      return {
        type: "thinking", id, text: safeString(rec.text, 12_000), status: "done",
        ...(typeof rec.title === "string" && rec.title.trim() ? { title: safeCleanLine(rec.title, 160) } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
      } satisfies ThinkingPart;
    }
    case "activity": {
      const rawStatus = oneOf(rec.status, ACTIVITY_STATUSES) ?? "done", startedAt = optPos(rec.startedAt), completedAt = optPos(rec.completedAt);
      return {
        type: "activity", id, tool: safeCleanLine(rec.tool, 120, "tool"), label: safeCleanLine(rec.label, 240, "Activity"),
        status: rawStatus === "running" || rawStatus === "waiting" ? "blocked" : rawStatus,
        ...(typeof rec.app === "string" && rec.app ? { app: rec.app.slice(0, 80) as ActivityPart["app"] } : {}),
        ...(typeof rec.summary === "string" ? { summary: rec.summary.slice(0, 2000) } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}), ...(completedAt !== undefined ? { completedAt } : {}),
        ...(Array.isArray(rec.notePaths) && rec.notePaths.some(validNotePath) ? { notePaths: rec.notePaths.filter(validNotePath).slice(0, 12) } : {}),
      } satisfies ActivityPart;
    }

    case "artifact": {
      if (typeof rec.artifactId !== "string" || !rec.artifactId) return null;
      const kind = oneOf(rec.kind, ARTIFACT_KINDS) ?? "file";
      const mappedId = artifactIdMap.get(rec.artifactId) ?? rec.artifactId;
      return {
        type: "artifact",
        id,
        artifactId: mappedId,
        kind,
        title: safeCleanLine(rec.title, 200, "File"),
        subtitle: safeCleanLine(rec.subtitle, 200),
      } satisfies ArtifactPart;
    }

    case "memory": {
      const scope: MemoryScope = rec.scope === "project" ? "project" : "personal";
      const rawProject = typeof rec.projectId === "string" ? rec.projectId : undefined;
      const mappedProject = rawProject ? (projectIdMap.get(rawProject) ?? rawProject) : undefined;
      const projectId = scope === "project" && mappedProject && validProjectIds.has(mappedProject) ? mappedProject : undefined;
      const kind = oneOf(rec.kind, MEMORY_KINDS);
      const validStatuses = ["saved", "updated", "removed", "suggested", "dismissed"] as const;
      const status = oneOf(rec.status, validStatuses) ?? "saved";
      return {
        type: "memory",
        id,
        memoryId: safeCleanLine(rec.memoryId, 80, id),
        ...(typeof rec.suggestionId === "string" ? { suggestionId: rec.suggestionId.slice(0, 80) } : {}),
        text: status === "removed" ? "" : safeString(rec.text, 600),
        // A historical receipt can outlive its project. Keep its original scope.
        scope,
        ...(projectId ? { projectId } : {}),
        ...(kind ? { kind } : {}),
        ...(rec.always === true ? { always: true } : {}),
        ...(rec.fromExternalContext === true ? { fromExternalContext: true } : {}), ...(validNotePath(rec.sourceNotePath) ? { sourceNotePath: rec.sourceNotePath } : {}),
        status,
      } satisfies MemoryPart;
    }

    case "live-review": {
      const status = oneOf(rec.status, ["approved", "denied", "connected", "dismissed"] as const) ?? "expired";
      return { type: "live-review", id, status };
    }
    case "approval": {
      const validStatuses = ["pending", "approved", "denied", "expired"] as const;
      const rawStatus = oneOf(rec.status, validStatuses) ?? "expired";
      const status: ApprovalPart["status"] = rawStatus === "pending" ? "expired" : rawStatus;
      const app = (typeof rec.app === "string" && rec.app ? rec.app.slice(0, 80) : "model-provider") as ApprovalPart["app"];
      const kind = (typeof rec.kind === "string" && rec.kind ? rec.kind.slice(0, 40) : "send") as ApprovalPart["kind"];
      const fields: ApprovalPart["fields"] = Array.isArray(rec.fields)
        ? rec.fields.slice(0, 40).flatMap((f) => {
            const fr = asRecord(f);
            if (!fr || typeof fr.label !== "string" || typeof fr.value !== "string") return [];
            const source = fr.source === "server" || fr.source === "argument" ? fr.source : undefined;
            return [{ label: fr.label.slice(0, 120), value: fr.value.slice(0, 2000), ...(source ? { source } : {}) }];
          })
        : [];
      const part: ApprovalPart = {
        type: "approval",
        id,
        app,
        kind,
        title: safeCleanLine(rec.title, 200, "Approval"),
        ...(typeof rec.account === "string" ? { account: rec.account.slice(0, 160) } : {}),
        fields,
        ...(typeof rec.body === "string" ? { body: rec.body.slice(0, 4000) } : {}),
        ...(typeof rec.details === "string" ? { details: rec.details.slice(0, 8000) } : {}),
        status,
      };
      clearReviewPayload(part);
      return part;
    }

    case "connect": {
      const validStatuses = ["pending", "connected", "dismissed", "expired"] as const;
      const rawStatus = oneOf(rec.status, validStatuses) ?? "expired";
      const status: ConnectPart["status"] = rawStatus === "pending" ? "expired" : rawStatus;
      if (typeof rec.app !== "string" || !rec.app) return null;
      return {
        type: "connect",
        id,
        app: rec.app.slice(0, 80) as ConnectPart["app"],
        reason: safeString(rec.reason, 400),
        status,
      } satisfies ConnectPart;
    }

    case "link": {
      if (typeof rec.url !== "string" || !/^https?:\/\//i.test(rec.url)) return null;
      return {
        type: "link",
        id,
        ...(typeof rec.app === "string" && rec.app ? { app: rec.app.slice(0, 80) as LinkPart["app"] } : {}),
        title: safeCleanLine(rec.title, 200, "Link"),
        ...(typeof rec.note === "string" ? { note: rec.note.slice(0, 400) } : {}),
        url: rec.url.slice(0, 2000),
      } satisfies LinkPart;
    }

    default:
      return null;
  }
}

function sanitizeLiveHistory(raw: unknown): LiveDesktopHistory | undefined {
  const history = asRecord(raw);
  if (!history || !Array.isArray(history.steps)) return;
  const omitted = typeof history.omitted === "number" && Number.isSafeInteger(history.omitted) && history.omitted >= 0
    ? history.omitted : 0;
  const steps: LiveDesktopHistory["steps"] = [];
  for (const item of history.steps.slice(-LIVE_DESKTOP_HISTORY_LIMIT)) {
    const step = asRecord(item);
    const action = oneOf(step?.action, LIVE_DESKTOP_ACTIONS);
    const issue = oneOf(step?.issue, LIVE_DESKTOP_ISSUES);
    if (!step || !action || (step.issue !== undefined && !issue)) continue;
    steps.push({ action, at: safeTimestamp(step.at, 0), ...(issue ? { issue } : {}) });
  }
  return { steps, omitted };
}

export function sanitizeMessagesForChat(
  rawList: unknown,
  chatId: string,
  artifactIdMap: ReadonlyMap<string, string>,
  projectIdMap: ReadonlyMap<string, string>,
  validProjectIds: ReadonlySet<string>,
): ChatMessage[] {
  if (!Array.isArray(rawList)) return [];
  const now = Date.now();
  const out: ChatMessage[] = [];
  for (const rawItem of rawList) {
    const rec = asRecord(rawItem);
    if (!rec || (rec.role !== "user" && rec.role !== "assistant")) {
      throw new DataTransferError("The archive contains an invalid chat message.");
    }
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.slice(0, 80) : newId("msg");
    const createdAt = safeTimestamp(rec.createdAt, now);
    const liveDesktop = rec.role === "assistant" ? sanitizeLiveHistory(rec.liveDesktop) : undefined;
    if (liveDesktop) {
      out.push({ id, chatId, createdAt, role: "assistant", status: "done", liveDesktop });
      continue;
    }
    const attachments = Array.isArray(rec.attachments)
      ? rec.attachments.map((a) => sanitizeAttachment(a, artifactIdMap)).filter((a): a is Attachment => a !== null)
      : undefined;
    const parts = Array.isArray(rec.parts)
      ? rec.parts
          .map((p) => sanitizePart(p, artifactIdMap, projectIdMap, validProjectIds))
          .filter((p): p is Part => p !== null)
      : undefined;
    const rawStatus = oneOf(rec.status, MESSAGE_STATUSES);
    const status: MessageStatus | undefined = rawStatus === "streaming" ? "stopped" : rawStatus;
    const model = sanitizeModelInfo(rec.model);
    const usage = sanitizeUsage(rec.usage);
    const proposal = rec.role === "assistant" ? asRecord(rec.liveDelegation) : undefined;
    const errRec = asRecord(rec.error);
    const error =
      errRec && typeof errRec.title === "string" && typeof errRec.detail === "string"
        ? {
            title: errRec.title.slice(0, 200),
            detail: errRec.detail.slice(0, 2000),
            ...(typeof errRec.stage === "string" ? { stage: errRec.stage.slice(0, 80) } : {}),
            ...(typeof errRec.hint === "string" ? { hint: errRec.hint.slice(0, 400) } : {}),
          }
        : undefined;

    out.push({
      id,
      chatId,
      role: rec.role,
      createdAt,
      ...(typeof rec.text === "string" ? { text: rec.text } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(rec.viaVoice === true ? { viaVoice: true } : {}),
      ...(typeof proposal?.task === "string" ? { liveDelegation: { task: proposal.task.slice(0, 4_000) } } : {}),
      ...(parts ? { parts } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
      ...(status ? { status } : {}),
      ...(error ? { error } : {}),
    });
  }
  return out;
}

export function sanitizeTranscript(rawList: unknown, messages?: readonly ChatMessage[]): unknown[] {
  if (!Array.isArray(rawList)) return [];
  const validRoles = new Set(["user", "assistant", "toolResult"]);
  const filtered = rawList.filter((entry) => {
    const rec = asRecord(entry);
    return rec !== null && typeof rec.role === "string" && validRoles.has(rec.role);
  });
  return transcriptForDisk(filtered, messages);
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
