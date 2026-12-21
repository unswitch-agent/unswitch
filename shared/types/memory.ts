// Projects, long-term memory, memory graph, and semantic search types.

import type { Personality } from "./settings.ts";

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  tint: "indigo" | "clay" | "sage" | "sand" | "plum";
  createdAt: number;
  updatedAt: number;
  personality: Partial<Pick<Personality, "tone" | "verbosity" | "formatting" | "initiative">> | null;
}

export type MemoryScope = "personal" | "project";
export type MemoryKind = "preference" | "fact" | "decision" | "task" | "procedure";

export interface Memory {
  id: string;
  text: string;
  scope: MemoryScope;
  projectId?: string;
  kind: MemoryKind;
  /** Whether the user said it, or the assistant inferred it. */
  origin: "stated" | "inferred";
  sourceChatId?: string;
  sourceLabel: string;
  /** Relative POSIX path of the note when spotted while reading a note. */
  sourceNotePath?: string;
  createdAt: number;
  updatedAt: number;
  outdated?: boolean;
  /** Optional epoch ms when a temporary note automatically moves to `outdated` (never auto-deleted). */
  expiresAt?: number;
  /** True when the note was moved to `outdated` automatically after `expiresAt` passed. */
  expiredAutomatically?: boolean;
  /** How the note got here: asked in chat, noticed automatically, saved from a suggestion, or typed manually. */
  via?: "asked" | "noticed" | "manual" | "suggested" | "imported";
  /** Earlier wordings, newest first, kept when a note is corrected or updated. */
  history?: { text: string; at: number }[];
  /** The note that replaced this one when the fact changed. */
  supersededBy?: string;
  /** Ids of the people, places, projects and things this note is about. */
  entities?: string[];
  /** Set when the user or assistant explicitly unlinked this note from the knowledge map. */
  mapCleared?: boolean;
  /** Always kept in mind in every chat. Other notes are recalled when relevant. */
  always?: boolean;
  /** Set when the person pinned this note themselves. The assistant cannot move it out. */
  pinned?: boolean;
}

export interface MemorySuggestion {
  id: string;
  text: string;
  scope: MemoryScope;
  projectId?: string;
  kind: MemoryKind;
  origin: "stated" | "inferred";
  /** True when the originating chat read external/tool content, so the UI reminds the user to verify before saving. */
  fromExternalContext?: boolean;
  sourceChatId?: string;
  sourceLabel: string;
  /** Relative POSIX path of the note when spotted while reading a note. */
  sourceNotePath?: string;
  createdAt: number;
  expiresAt?: number;
  always?: boolean;
  entities?: { name: string; type?: string }[];
  relations?: { from: string; label: string; to: string }[];
}

/**
 * Character budget for always-in-mind notes. Kept small on purpose so the persistent profile
 * stays current and stale items fall back to ordinary notes.
 */
export const ALWAYS_BUDGET = 1400;

export type EntityType = "person" | "organization" | "project" | "place" | "event" | "topic" | "thing";

/** A person, place, project or thing that notes are about. "self" is the person using the app. */
export interface MemoryEntity {
  id: string;
  name: string;
  type: EntityType;
}

/** How two entities are related, always backed by the note it came from. */
export interface MemoryRelation {
  id: string;
  from: string;
  to: string;
  label: string;
  memoryId: string;
}

export interface MemoryGraph {
  entities: MemoryEntity[];
  relations: MemoryRelation[];
}

export type MemorySearchStage = "off" | "downloading" | "starting" | "ready" | "error";

export interface MemorySearchStatus {
  enabled: boolean;
  stage: MemorySearchStage;
  /** 0 to 1 while downloading. */
  progress: number;
  /** Size of the one-time download, in megabytes. */
  downloadMb: number;
  downloaded: boolean;
  /** How many notes are in the search index, once known. */
  indexed: number | null;
  /** How many Markdown workspace notes are in the search index, once known. */
  notesIndexed?: number | null;
  /** How many saved files/artifacts are in the search index, once known. */
  filesIndexed?: number | null;
  error?: string;
}
