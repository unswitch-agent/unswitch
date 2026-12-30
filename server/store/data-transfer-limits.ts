// Both directions use the same record and byte budgets. An incomplete export must never
// look like a usable backup, and older oversized archives must be rejected before writes.
import { MAX_ATTACHMENTS } from "../../shared/connector-files.ts";

export class DataTransferError extends Error {
  readonly status: 400 | 409 | 413 | 422;
  constructor(message: string, status: 400 | 409 | 413 | 422 = 400) {
    super(message);
    this.name = "DataTransferError";
    this.status = status;
  }
}

export const MAX_IMPORT_NOTES = 2_000;
const MAX_TEXT_CHARS = 500_000;

function record(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DataTransferError(`The archive contains invalid ${label}.`);
  }
  return raw as Record<string, unknown>;
}

export function list(raw: unknown, max: number, label: string): unknown[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new DataTransferError(`The archive contains invalid ${label}.`);
  if (raw.length > max) throw new DataTransferError(`The backup exceeds the limit of ${max} ${label}.`, 413);
  return raw;
}

function checkText(text: unknown, limit = MAX_TEXT_CHARS) {
  if (typeof text === "string" && text.length > limit) {
    throw new DataTransferError(`A text field exceeds the backup limit of ${limit} characters.`, 413);
  }
}

export function checkTransferLimits(input: {
  projects: unknown;
  chats: unknown;
  schedules: unknown;
  messages: unknown;
  transcripts: unknown;
  memory: unknown;
  artifacts: unknown;
  notes: number;
  maxTasks: number;
  maxSuggestions: number;
  counts?: unknown;
  /** Counts of what is in workspace.json. */
  workspace?: Record<string, number>;
}) {
  const projects = list(input.projects, 500, "projects");
  const chats = list(input.chats, 5_000, "chats");
  const tasks = list(input.schedules, input.maxTasks, "scheduled tasks");
  const artifacts = list(input.artifacts, 5_000, "artifacts");
  const memory = record(input.memory, "memory data");
  const memories = list(memory.memories, 5_000, "memories");
  for (const raw of memories) {
    const item = record(raw, "memory data");
    list(item.history, 20, "historical versions per memory");
    list(item.entities, 24, "entities per memory");
  }
  for (const raw of list(memory.suggestions, input.maxSuggestions, "suggested memories")) {
    const item = record(raw, "suggested memories");
    list(item.entities, 8, "entities per suggestion");
    list(item.relations, 8, "relations per suggestion");
  }
  const graph = memory.graph === undefined ? {} : record(memory.graph, "memory graph");
  list(graph.entities, 5_000, "memory entities");
  list(graph.relations, 10_000, "memory relations");
  if (input.notes > MAX_IMPORT_NOTES) throw new DataTransferError("Too many notes for a single backup.", 413);
  if (input.counts !== undefined) {
    const counts = record(input.counts, "manifest counts");
    const actual = { projects: projects.length, chats: chats.length, schedules: tasks.length,
      memories: memories.length, files: artifacts.length, notes: input.notes, ...input.workspace };
    for (const [field, count] of Object.entries(actual)) {
      if (counts[field] !== undefined && counts[field] !== count) {
        throw new DataTransferError(`The ${field} count does not match the backup manifest.`);
      }
    }
  }

  const histories = input.transcripts === undefined ? {} : record(input.transcripts, "transcripts");
  for (const value of Object.values(histories)) list(value, 10_000, "transcript entries per chat");
  const messages = input.messages === undefined ? {} : record(input.messages, "messages");
  for (const value of Object.values(messages)) {
    for (const raw of list(value, 5_000, "messages per chat")) {
      const message = record(raw, "message data");
      checkText(message.text);
      for (const attachment of list(message.attachments, MAX_ATTACHMENTS, "attachments per message")) {
        checkText(record(attachment, "attachments").text, 60_000);
      }
      for (const rawPart of list(message.parts, 200, "parts per message")) {
        checkText(record(rawPart, "message parts").text);
      }
    }
  }
  for (const raw of artifacts) {
    const artifact = record(raw, "artifacts");
    checkText(artifact.markdown);
    for (const column of list(artifact.columns, 200, "columns")) checkText(column, 500);
    list(artifact.slides, 200, "slides");
    for (const row of list(artifact.rows, 10_000, "rows")) {
      for (const cell of list(row, 200, "cells per row")) checkText(cell, 2_000);
    }
    if (artifact.audio) {
      const audio = record(artifact.audio, "audio metadata");
      for (const entry of list(audio.transcript, 2_000, "audio transcript entries")) {
        const segment = record(entry, "audio transcript");
        checkText(segment.speaker, 80);
        checkText(segment.text, 10_000);
      }
    }
  }
  return tasks;
}
