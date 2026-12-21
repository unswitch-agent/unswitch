import { message } from "../../shared/messages.ts";
import { validNotePath } from "../../shared/today-source.ts";
import { DataTransferError } from "../store/data-transfer-limits.ts";
import { todayIsoDate } from "../../shared/health-dates.ts";
import {
  ALWAYS_BUDGET,
  type EntityType,
  type Memory,
  type MemoryEntity,
  type MemoryGraph,
  type MemoryKind,
  type MemoryScope,
  type MemorySuggestion,
} from "../../shared/types.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { emit, flushIfDirty, newId, save, user, type UserState } from "../store/db.ts";
import { retainedTranscript } from "../store/transcript-privacy.ts";
import { extractGraphFromMemory } from "./extract-graph.ts";
import { type Author, checkNote, isGroundedGraphLabel, isSafeGraphLabel, NoteRefused, oneLine, sanitizeGraphLabel } from "./guard.ts";
import { notesChanged } from "./search.ts";

const STOP = new Set(
  "the a an and or but for with from that this these those what when where which who how are was were will would could should have has had not you your yours our their about into over just can need want please make give show tell find get let any all some than then them they its it's i'm i'll com para por que uma uns umas dos das nos nas pelo pela".split(
    " ",
  ),
);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

const ENTITY_TYPES: EntityType[] = ["person", "organization", "project", "place", "event", "topic", "thing"];
const key = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

/** The person using the app, as a node in their own graph. */
export const SELF_ID = "self";
const SELF_NAMES = new Set(["user", "the user", "you", "me", "i", "self", "myself", "usuário", "voce", "você"]);

export interface EntityInput {
  name: string;
  type?: string;
}

export interface RelationInput {
  from: string;
  label: string;
  to: string;
}

function publish(userId: string, state: UserState): void {
  emit(userId, { type: "memories", memories: state.memories, graph: state.graph, suggestions: state.memorySuggestions });
  save();
  notesChanged(userId);
}

function publishSuggestions(userId: string, state: UserState): void {
  emit(userId, { type: "memories", memories: state.memories, graph: state.graph, suggestions: state.memorySuggestions });
  save();
}

/** Finds or creates the entity with this name. Names are matched case-insensitively. */
function entityFor(
  state: UserState,
  input: EntityInput,
  author: Author,
  labelOpts?: { groundingText?: string; safeOnly?: boolean },
): MemoryEntity | null {
  if (!input || typeof input !== "object") return null;
  const rawName = oneLine(String(input.name ?? "")).slice(0, 80).trim();
  if (!rawName) return null;
  if (SELF_NAMES.has(key(rawName)) || (state.settings.profileName && key(rawName) === key(state.settings.profileName))) {
    let self = state.graph.entities.find((e) => e.id === SELF_ID);
    if (!self) {
      self = { id: SELF_ID, name: "You", type: "person" };
      state.graph.entities.push(self);
    }
    return self;
  }
  const name = sanitizeGraphLabel(rawName, author, 80, "entity", labelOpts);
  if (!name) return null;
  const existing = state.graph.entities.find((e) => key(e.name) === key(name));
  const type = ENTITY_TYPES.includes(input.type as EntityType) ? (input.type as EntityType) : "thing";
  if (existing) {
    if (existing.type === "thing" && type !== "thing") existing.type = type;
    return existing;
  }
  const entity: MemoryEntity = { id: newId("ent"), name, type };
  state.graph.entities.push(entity);
  return entity;
}

/** Replaces what the graph knows from one note with the given entities and relations. */
function linkNote(
  state: UserState,
  memory: Memory,
  author: Author,
  entities: EntityInput[] = [],
  relations: RelationInput[] = [],
  labelOpts?: { groundingText?: string; safeOnly?: boolean },
): void {
  state.graph.relations = state.graph.relations.filter((r) => r.memoryId !== memory.id);
  const ids = new Set<string>();
  const relKeys = new Set<string>();
  const safeEntities = Array.isArray(entities) ? entities : [];
  const safeRelations = Array.isArray(relations) ? relations : [];
  for (const input of safeEntities.slice(0, 8)) {
    if (!input || typeof input !== "object") continue;
    const entity = entityFor(state, input, author, labelOpts);
    if (entity) ids.add(entity.id);
  }
  for (const rel of safeRelations.slice(0, 8)) {
    if (!rel || typeof rel !== "object") continue;
    const from = entityFor(state, { name: rel.from }, author, labelOpts);
    const to = entityFor(state, { name: rel.to }, author, labelOpts);
    const label = sanitizeGraphLabel(String(rel.label ?? ""), author, 60, "relation", labelOpts);
    if (!from || !to || !label || from.id === to.id) continue;
    const relKey = `${from.id}\0${key(label)}\0${to.id}`;
    if (relKeys.has(relKey)) continue;
    relKeys.add(relKey);
    ids.add(from.id);
    ids.add(to.id);
    state.graph.relations.push({ id: newId("rel"), from: from.id, to: to.id, label, memoryId: memory.id });
  }
  memory.entities = [...ids];
  prune(state);
}

function autoLinkIfEmpty(
  state: UserState,
  memory: Memory,
  author: Author,
  labelOpts?: { groundingText?: string; safeOnly?: boolean },
): boolean {
  if (memory.mapCleared) return false;
  if ((memory.entities ?? []).some((id) => id !== SELF_ID)) return false;
  if (state.graph.relations.some((r) => r.memoryId === memory.id)) return false;
  const projectName =
    memory.scope === "project" && memory.projectId
      ? state.projects.find((p) => p.id === memory.projectId)?.name
      : undefined;
  const extracted = extractGraphFromMemory({
    text: memory.text,
    scope: memory.scope,
    projectName,
    kind: memory.kind,
    existingEntities: state.graph.entities,
  });
  if (!extracted.entities.length && !extracted.relations.length) return false;
  const effectiveOpts = author.by === "person" ? { safeOnly: true } : labelOpts;
  linkNote(state, memory, author, extracted.entities, extracted.relations, effectiveOpts);
  return Boolean((memory.entities ?? []).some((id) => id !== SELF_ID));
}

/** Entities that no note mentions any more are dropped, so forgetting really removes them. */
function prune(state: UserState): void {
  const used = new Set<string>();
  for (const m of state.memories) for (const id of m.entities ?? []) used.add(id);
  for (const r of state.graph.relations) {
    used.add(r.from);
    used.add(r.to);
  }
  state.graph.entities = state.graph.entities.filter((e) => used.has(e.id));
}

const MAX_EXPIRY_DAYS = 730;
const DEFAULT_MODEL_TASK_EXPIRY_DAYS = 30;
const DAY_MS = 86_400_000;

/** Formats a timestamp as a local calendar date (`YYYY-MM-DD`). */
export function localDateIso(ts: number): string {
  return todayIsoDate(new Date(ts));
}

function endOfLocalDay(y: number, m: number, d: number): number | undefined {
  const end = new Date(y, m - 1, d, 23, 59, 59, 999);
  if (end.getFullYear() !== y || end.getMonth() !== m - 1 || end.getDate() !== d) return undefined;
  return end.getTime();
}

/** Default end-of-local-day expiry for undated model-authored `task` memories (30 days ahead). */
export function defaultTaskExpiry(now = Date.now()): number {
  const d = new Date(now);
  d.setDate(d.getDate() + DEFAULT_MODEL_TASK_EXPIRY_DAYS);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

/**
 * Parses an optional expiry (`YYYY-MM-DD`, ISO-8601 date-time string, or epoch ms) into an
 * end-of-local-day timestamp. Rejects malformed, past, or absurdly far-future (>2y) values so
 * lasting facts are never accidentally marked temporary.
 */
export function parseExpiresAt(raw: unknown, now = Date.now()): number | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  let ts: number;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    ts = Math.round(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    const isoDateTime = !dateOnly ? /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed) : null;
    const match = dateOnly ?? isoDateTime;
    if (!match) return undefined;
    if (isoDateTime && !Number.isFinite(Date.parse(trimmed))) return undefined;
    const end = endOfLocalDay(Number(match[1]), Number(match[2]), Number(match[3]));
    if (end === undefined) return undefined;
    ts = end;
  } else {
    return undefined;
  }
  if (ts <= now) return undefined;
  if (ts > now + MAX_EXPIRY_DAYS * DAY_MS) return undefined;
  return ts;
}

/** True when a note has an expiry timestamp that has already passed. */
export function isMemoryExpired(memory: Pick<Memory, "expiresAt" | "outdated" | "pinned">, now = Date.now()): boolean {
  return !memory.outdated && !memory.pinned && typeof memory.expiresAt === "number" && memory.expiresAt <= now;
}

/**
 * Moves any active temporary notes whose `expiresAt` has passed to `outdated: true` (never
 * deletes them). Publishes updates to the UI and semantic search index only if something changed.
 */
export function expireStaleMemories(userId: string, now = Date.now()): Memory[] {
  const state = user(userId);
  const retired: Memory[] = [];
  for (const m of state.memories) {
    if (!isMemoryExpired(m, now)) continue;
    m.outdated = true;
    m.expiredAutomatically = true;
    m.always = undefined;
    m.updatedAt = now;
    invalidatePendingSends(m);
    retired.push(m);
  }
  if (retired.length) publish(userId, state);
  return retired;
}

// ---------- Always in mind ----------

export function alwaysNotes(userId: string, projectId?: string | null): Memory[] {
  expireStaleMemories(userId);
  return user(userId).memories.filter((m) => m.always && !m.outdated && (m.scope === "personal" || (projectId != null && m.projectId === projectId)));
}

export function alwaysSize(state: UserState): number {
  return state.memories.filter((m) => m.always && !m.outdated).reduce((sum, m) => sum + m.text.length, 0);
}

function alwaysEvictionOrder(state: UserState, keep?: Memory): Memory[] {
  return state.memories
    .filter((m) => m.always && !m.outdated && !m.pinned && m !== keep)
    .sort((a, b) => Number(b.origin === "inferred") - Number(a.origin === "inferred") || a.updatedAt - b.updatedAt);
}

/** Moves least-settled always-notes back to ordinary notes when the budget is exceeded. */
function fitAlways(state: UserState, keep?: Memory): Memory[] {
  const moved: Memory[] = [];
  const order = alwaysEvictionOrder(state, keep);
  while (alwaysSize(state) > ALWAYS_BUDGET && order.length) {
    const note = order.shift()!;
    note.always = undefined;
    invalidatePendingSends(note);
    moved.push(note);
  }
  if (keep && alwaysSize(state) > ALWAYS_BUDGET) keep.always = undefined;
  return moved;
}

/**
 * Simulates `fitAlways` for an incoming always-in-mind note without mutating state so approval cards
 * can disclose any existing notes that would be demoted back to ordinary notes.
 */
export function previewFitAlways(userId: string, incomingText: string): { demoted: Memory[]; fits: boolean } {
  const state = user(userId);
  if (incomingText.length > ALWAYS_BUDGET) return { demoted: [], fits: false };
  let total = alwaysSize(state) + incomingText.length;
  const demoted: Memory[] = [];
  for (const note of alwaysEvictionOrder(state)) {
    if (total <= ALWAYS_BUDGET) break;
    demoted.push(note);
    total -= note.text.length;
  }
  return { demoted, fits: total <= ALWAYS_BUDGET };
}

export interface AddMemoryInput {
  author: Author;
  text: string;
  scope: MemoryScope;
  projectId?: string | null;
  kind?: MemoryKind;
  origin?: Memory["origin"];
  via?: Memory["via"];
  sourceChatId?: string;
  sourceLabel: string;
  entities?: EntityInput[];
  relations?: RelationInput[];
  always?: boolean;
  expiresAt?: number | string | null;
}

export function addMemory(userId: string, input: AddMemoryInput, approved = false): Memory {
  const state = user(userId);
  const now = Date.now();
  const checked = checkNote(input.text, input.author);
  const byModel = input.author.by === "model";
  const source = input.sourceChatId && state.chats.find(chat => chat.id === input.sourceChatId);
  if (byModel && !approved && (input.kind === "preference" || input.kind === "procedure" ||
      input.origin === "inferred" || (source && source.untrustedContentRead))) {
    throw new NoteRefused("Review this suggestion before adding it to memory.");
  }
  if (byModel && checked.steering && !approved) {
    throw new NoteRefused("That note could change what the assistant sends or does later, so it requires your approval before it can be kept.");
  }
  // Models cannot silently promote notes into Always-in-mind without explicit user approval.
  const wantsAlways = input.always === true && checked.text.length <= ALWAYS_BUDGET && (!byModel || approved);
  // Temporary notes never belong in the always-in-mind profile, and always-in-mind notes never auto-expire.
  // Model-authored `task` memories (meeting prep, follow-ups, action items) are inherently time-bounded:
  // when no explicit date was supplied, fall back to a conservative 30-day expiry instead of permanent.
  const kind: MemoryKind = input.kind ?? "fact";
  const parsedExpiry = wantsAlways ? undefined : parseExpiresAt(input.expiresAt, now);
  const requested = parsedExpiry ?? (!wantsAlways && byModel && kind === "task" && input.expiresAt !== null ? defaultTaskExpiry(now) : undefined);
  const expiresAt = byModel && !approved && input.via === "noticed"
    ? Math.min(requested ?? Infinity, now + 90 * DAY_MS) : requested;
  const scope: MemoryScope = input.scope === "project" && input.projectId ? "project" : "personal";
  const memory: Memory = {
    id: newId("mem"),
    text: checked.text,
    scope,
    projectId: scope === "project" ? (input.projectId ?? undefined) : undefined,
    kind,
    origin: input.origin ?? "stated",
    via: input.via,
    sourceChatId: input.sourceChatId,
    sourceLabel: input.sourceLabel,
    createdAt: now,
    updatedAt: now,
    expiresAt,
    always: wantsAlways ? true : undefined,
    pinned: wantsAlways && !byModel ? true : undefined,
  };
  state.memories.unshift(memory);
  if (memory.always) fitAlways(state, byModel ? memory : undefined);
  const labelOpts = input.author.by === "model"
    ? { groundingText: approved ? [input.author.ownWords, checked.text].filter(Boolean).join("\n") : input.author.ownWords }
    : undefined;
  linkNote(state, memory, input.author, input.entities, input.relations, labelOpts);
  autoLinkIfEmpty(state, memory, input.author, input.author.by === "person" ? { safeOnly: true } : labelOpts);
  publish(userId, state);
  return memory;
}

export const MAX_MEMORY_SUGGESTIONS = 40;

export interface AddMemorySuggestionInput {
  author: Author;
  text: string;
  scope: MemoryScope;
  projectId?: string | null;
  kind?: MemoryKind;
  origin?: MemorySuggestion["origin"];
  fromExternalContext?: boolean;
  sourceChatId?: string;
  sourceLabel: string;
  sourceNotePath?: string;
  entities?: EntityInput[];
  relations?: RelationInput[];
  always?: boolean;
  expiresAt?: number | string | null;
}

export interface AcceptMemorySuggestionOverrides {
  text?: string;
  scope?: MemoryScope;
  projectId?: string | null;
  kind?: MemoryKind;
  always?: boolean;
  expiresAt?: number | string | null;
  strict?: boolean;
}

function sanitizeSuggestionGraph(
  author: Author,
  checkedText: string,
  entities?: EntityInput[],
  relations?: RelationInput[],
): { entities: EntityInput[]; relations: RelationInput[] } {
  const labelOpts = author.by === "model"
    ? { groundingText: [author.ownWords, checkedText].filter(Boolean).join("\n") }
    : { safeOnly: true };
  const safeEntities: EntityInput[] = [];
  for (const input of Array.isArray(entities) ? entities.slice(0, 8) : []) {
    if (!input || typeof input !== "object") continue;
    const rawName = oneLine(String(input.name ?? "")).slice(0, 80).trim();
    if (!rawName) continue;
    if (SELF_NAMES.has(key(rawName))) {
      safeEntities.push({ name: "User", type: input.type });
      continue;
    }
    const clean = sanitizeGraphLabel(rawName, author, 80, "entity", labelOpts);
    if (clean) safeEntities.push({ name: clean, type: input.type });
  }
  const safeRelations: RelationInput[] = [];
  for (const rel of Array.isArray(relations) ? relations.slice(0, 8) : []) {
    if (!rel || typeof rel !== "object") continue;
    const cleanEndpoint = (raw: string): string | null => {
      const one = oneLine(raw).slice(0, 80).trim();
      if (!one) return null;
      if (SELF_NAMES.has(key(one))) return "User";
      return sanitizeGraphLabel(one, author, 80, "entity", labelOpts);
    };
    const from = cleanEndpoint(String(rel.from ?? ""));
    const to = cleanEndpoint(String(rel.to ?? ""));
    const label = sanitizeGraphLabel(String(rel.label ?? ""), author, 60, "relation", labelOpts);
    if (from && to && label && key(from) !== key(to)) {
      safeRelations.push({ from, label, to });
    }
  }
  return { entities: safeEntities, relations: safeRelations };
}

export function addMemorySuggestion(userId: string, input: AddMemorySuggestionInput): MemorySuggestion | null {
  const state = user(userId);
  const now = Date.now();
  const checked = checkNote(input.text, input.author);
  const validProjectId =
    input.projectId && state.projects.some((p) => p.id === input.projectId) ? input.projectId : undefined;
  const scope: MemoryScope = input.scope === "project" && validProjectId ? "project" : "personal";
  const projectId = scope === "project" ? validProjectId : undefined;
  const lower = checked.text.toLowerCase();
  const duplicateSaved = state.memories.some(
    (m) =>
      !m.outdated &&
      m.scope === scope &&
      (scope !== "project" || m.projectId === projectId) &&
      m.text.toLowerCase() === lower,
  );
  if (duplicateSaved) return null;
  const duplicatePending = state.memorySuggestions.some(
    (s) => s.scope === scope && (scope !== "project" || s.projectId === projectId) && s.text.toLowerCase() === lower,
  );
  if (duplicatePending) return null;

  const always = input.always === true && checked.text.length <= ALWAYS_BUDGET ? true : undefined;
  const expiresAt = always ? undefined : parseExpiresAt(input.expiresAt, now);
  const graph = sanitizeSuggestionGraph(input.author, checked.text, input.entities, input.relations);
  const suggestion: MemorySuggestion = {
    id: newId("memsug"),
    text: checked.text,
    scope,
    ...(projectId ? { projectId } : {}),
    kind: input.kind ?? "fact",
    origin: input.origin ?? "stated",
    ...(input.fromExternalContext ? { fromExternalContext: true } : {}),
    ...(input.sourceChatId ? { sourceChatId: input.sourceChatId } : {}),
    sourceLabel: input.sourceLabel,
    ...(validNotePath(input.sourceNotePath) ? { sourceNotePath: input.sourceNotePath } : {}),
    createdAt: now,
    ...(expiresAt ? { expiresAt } : {}),
    ...(always ? { always } : {}),
    ...(graph.entities.length ? { entities: graph.entities } : {}),
    ...(graph.relations.length ? { relations: graph.relations } : {}),
  };
  state.memorySuggestions.unshift(suggestion);
  if (state.memorySuggestions.length > MAX_MEMORY_SUGGESTIONS) {
    state.memorySuggestions.length = MAX_MEMORY_SUGGESTIONS;
  }
  publishSuggestions(userId, state);
  return suggestion;
}

export function acceptMemorySuggestion(
  userId: string,
  suggestionId: string,
  overrides?: AcceptMemorySuggestionOverrides,
): Memory | undefined {
  const state = user(userId);
  const idx = state.memorySuggestions.findIndex((s) => s.id === suggestionId);
  if (idx === -1) return undefined;
  const suggestion = state.memorySuggestions[idx];
  if (!suggestion) return undefined;
  const rawText = typeof overrides?.text === "string" ? overrides.text : suggestion.text;
  const checked = checkNote(rawText, { by: "person" });

  const candidateProject =
    overrides?.projectId !== undefined ? overrides.projectId : suggestion.projectId;
  const validProjectId =
    candidateProject && state.projects.some((p) => p.id === candidateProject) ? candidateProject : undefined;
  const requestedScope = overrides?.scope ?? suggestion.scope;
  const scope: MemoryScope = requestedScope === "project" && validProjectId ? "project" : "personal";
  const always = overrides?.always !== undefined ? overrides.always === true : suggestion.always === true;
  if (always && overrides?.strict !== false && alwaysSize(state) + checked.text.length > ALWAYS_BUDGET) {
    throw new NoRoomError(
      "There is no room to always keep that in mind. Add it as an ordinary note, or shorten or move another always-in-mind note first.",
    );
  }
  const expiresAt = always
    ? undefined
    : overrides?.expiresAt !== undefined
      ? overrides.expiresAt
      : suggestion.expiresAt;

  const textChanged = overrides?.text !== undefined && checked.text.toLowerCase() !== suggestion.text.toLowerCase();
  state.memorySuggestions.splice(idx, 1);
  return addMemory(
    userId,
    {
      author: { by: "person" },
      text: checked.text,
      scope,
      projectId: validProjectId,
      kind: overrides?.kind ?? suggestion.kind,
      origin: suggestion.origin,
      via: "suggested",
      sourceChatId: suggestion.sourceChatId,
      sourceLabel: suggestion.sourceLabel,
      entities: textChanged ? undefined : suggestion.entities,
      relations: textChanged ? undefined : suggestion.relations,
      always,
      expiresAt,
    },
    true,
  );
}

export function dismissMemorySuggestion(userId: string, suggestionId: string): boolean {
  const state = user(userId);
  const before = state.memorySuggestions.length;
  state.memorySuggestions = state.memorySuggestions.filter((s) => s.id !== suggestionId);
  if (state.memorySuggestions.length === before) return false;
  publishSuggestions(userId, state);
  return true;
}

export function clearMemorySuggestions(
  userId: string,
  filter?: { scope?: MemoryScope; projectId?: string },
): string[] {
  const state = user(userId);
  const matches = (s: MemorySuggestion) => {
    if (filter?.projectId) return s.projectId === filter.projectId;
    if (filter?.scope) return s.scope === filter.scope;
    return true;
  };
  const removedIds = state.memorySuggestions.filter(matches).map((s) => s.id);
  if (!removedIds.length) return [];
  const removedSet = new Set(removedIds);
  state.memorySuggestions = state.memorySuggestions.filter((s) => !removedSet.has(s.id));
  publishSuggestions(userId, state);
  return removedIds;
}

export function removeProjectMemorySuggestions(userId: string, projectId: string): void {
  const state = user(userId);
  const before = state.memorySuggestions.length;
  state.memorySuggestions = state.memorySuggestions.filter((s) => s.projectId !== projectId);
  if (state.memorySuggestions.length !== before) {
    emit(userId, { type: "memories", memories: state.memories, graph: state.graph, suggestions: state.memorySuggestions });
  }
}

export function forgetMemory(userId: string, memoryId: string): boolean {
  const removed = forgetMemories(userId, new Set([memoryId]));
  // The chat tool and Settings both acknowledge deletion only after the scrubbed history is durable.
  flushIfDirty();
  return removed;
}

/** Remove a project's notes in one pass over chat history and the knowledge map. */
export function forgetProjectMemories(userId: string, projectId: string): void {
  const ids = user(userId).memories.filter(note => note.projectId === projectId).map(note => note.id);
  if (ids.length) forgetMemories(userId, new Set(ids));
}

function forgetMemories(userId: string, ids: ReadonlySet<string>): boolean {
  const state = user(userId);
  const targets = state.memories.filter(note => ids.has(note.id));
  if (!targets.length) return false;
  for (const target of targets) invalidatePendingSends(target);
  state.memories = state.memories.filter(note => !ids.has(note.id));
  state.graph.relations = state.graph.relations.filter(r => !ids.has(r.memoryId));
  for (const m of state.memories) if (m.supersededBy && ids.has(m.supersededBy)) m.supersededBy = undefined;
  // This path is shared by Settings, the forget tool and project deletion. Keep
  // the deletion receipt but never its copy of the forgotten text.
  for (const [chatId, list] of Object.entries(state.messages)) {
    for (const message of list) {
      for (const part of message.parts ?? []) {
        if (part.type !== "memory" || !ids.has(part.memoryId)) continue;
        part.status = "removed";
        part.text = "";
        emit(userId, { type: "part.upsert", chatId, messageId: message.id, part });
      }
    }
  }
  for (const chat of state.chats) {
    const history = state.transcripts[chat.id];
    if (!history) continue;
    const messages = state.messages[chat.id] ?? [];
    // Older checkpoints have source labels at chat granularity only. Invalidate
    // derived summaries for affected chats, retaining separately authored prose.
    const discard = !chat.privateSources || chat.privateSources.includes("memory");
    const cleaned = retainedTranscript(history, messages, discard);
    if (history.length !== cleaned.length || cleaned.some((m, i) => m !== history[i])) {
      invalidatePendingSends(messages);
      state.transcripts[chat.id] = cleaned;
    }
  }
  prune(state);
  publish(userId, state);
  return true;
}

export interface MemoryPatch {
  author: Author;
  text?: string;
  outdated?: boolean;
  kind?: MemoryKind;
  supersededBy?: string;
  entities?: EntityInput[];
  relations?: RelationInput[];
  always?: boolean;
  expiresAt?: number | string | null;
  strict?: boolean;
}

export class NoRoomError extends Error {}

export function updateMemory(userId: string, memoryId: string, patch: MemoryPatch): Memory | undefined {
  const state = user(userId);
  const memory = state.memories.find((m) => m.id === memoryId);
  if (!memory) return undefined;
  const now = Date.now();
  const byModel = patch.author.by === "model";
  if (byModel && (memory.via === "imported" || memory.kind === "preference" || memory.kind === "procedure" ||
      patch.kind === "preference" || patch.kind === "procedure" || (memory.outdated && patch.outdated === false))) {
    throw new NoteRefused("Only the person can restore imports or establish a preference or procedure.");
  }
  if (byModel && memory.via === "noticed" && patch.expiresAt !== undefined) {
    const requested = parseExpiresAt(patch.expiresAt, now);
    if (requested === undefined || requested > Math.min(memory.expiresAt ?? Infinity, now + 90 * DAY_MS)) {
      throw new NoteRefused("Only the person can extend or remove this expiry.");
    }
  }
  if (byModel && (memory.pinned || memory.always)) throw new NoteRefused("Only the person can change a pinned or always-in-mind note.");
  let text = "";
  if (typeof patch.text === "string" && patch.text.trim()) {
    const checked = checkNote(patch.text, patch.author);
    if (byModel && checked.steering) {
      throw new NoteRefused("That wording could change what the assistant sends or does later, so the note was left as it was.");
    }
    if (byModel && memory.via === "manual") throw new NoteRefused("That note was written by the person, so it is not reworded for them.");
    text = checked.text;
  }
  let changed = false;
  if (text && text !== memory.text) {
    memory.history = [{ text: memory.text, at: memory.updatedAt }, ...(memory.history ?? [])].slice(0, 10);
    memory.text = text;
    changed = true;
  }
  if (typeof patch.outdated === "boolean") {
    if (byModel && (memory.via === "manual" || memory.pinned)) {
      throw new NoteRefused("Notes written or pinned by the person are not retired or changed automatically.");
    }
    const wasAutoExpired = Boolean(memory.expiredAutomatically);
    const prevOutdated = Boolean(memory.outdated);
    const prevSuperseded = memory.supersededBy;
    const prevExpires = memory.expiresAt;
    const prevAlways = memory.always;
    const prevPinned = memory.pinned;
    memory.outdated = patch.outdated;
    if (!patch.outdated) {
      memory.supersededBy = undefined;
      memory.expiredAutomatically = undefined;
      // Restoring an expired note makes it permanent unless a new future expiry is also given.
      if ((wasAutoExpired || (typeof memory.expiresAt === "number" && memory.expiresAt <= now)) && patch.expiresAt === undefined) {
        memory.expiresAt = undefined;
      }
    }
    if (patch.outdated) {
      memory.always = undefined;
      memory.pinned = undefined;
    }
    if (
      Boolean(memory.outdated) !== prevOutdated ||
      memory.supersededBy !== prevSuperseded ||
      memory.expiresAt !== prevExpires ||
      Boolean(memory.expiredAutomatically) !== wasAutoExpired ||
      memory.always !== prevAlways ||
      memory.pinned !== prevPinned
    ) {
      changed = true;
    }
  }
  if (typeof patch.always === "boolean" && !memory.outdated && !byModel) {
    if (patch.always && !memory.always && patch.strict && alwaysSize(state) + memory.text.length > ALWAYS_BUDGET) {
      throw new NoRoomError("There is no room to always keep that in mind. Shorten or move another always-in-mind note first.");
    }
    const nextAlways = patch.always || undefined;
    const nextPinned = patch.always ? true : undefined;
    const prevAlways = memory.always;
    const prevPinned = memory.pinned;
    const prevExpires = memory.expiresAt;
    const prevAuto = memory.expiredAutomatically;
    memory.always = nextAlways;
    memory.pinned = nextPinned;
    if (memory.always) {
      memory.expiresAt = undefined;
      memory.expiredAutomatically = undefined;
    }
    if (
      memory.always !== prevAlways ||
      memory.pinned !== prevPinned ||
      memory.expiresAt !== prevExpires ||
      memory.expiredAutomatically !== prevAuto
    ) {
      changed = true;
    }
  }
  if (patch.expiresAt !== undefined) {
    if (patch.expiresAt === null) {
      if (!(byModel && (memory.via === "manual" || memory.pinned))) {
        if (memory.expiresAt !== undefined || memory.expiredAutomatically !== undefined) changed = true;
        memory.expiresAt = undefined;
        memory.expiredAutomatically = undefined;
      }
    } else if (!memory.always && !(byModel && (memory.via === "manual" || memory.pinned))) {
      const parsed = parseExpiresAt(patch.expiresAt, now);
      if (parsed !== undefined) {
        if (memory.expiresAt !== parsed || memory.expiredAutomatically !== undefined) changed = true;
        memory.expiresAt = parsed;
        memory.expiredAutomatically = undefined;
      }
    }
  }
  if (memory.always) {
    const moved = fitAlways(state, byModel ? memory : undefined);
    if (moved.length > 0) changed = true;
  }
  if (patch.supersededBy && memory.supersededBy !== patch.supersededBy) {
    memory.supersededBy = patch.supersededBy;
    changed = true;
  }
  if (patch.kind && memory.kind !== patch.kind) {
    if (byModel && (memory.via === "manual" || memory.pinned)) {
      throw new NoteRefused("Notes written or pinned by the person are not recategorized automatically.");
    }
    memory.kind = patch.kind;
    changed = true;
  }
  if (patch.entities || patch.relations) {
    if (byModel && (memory.via === "manual" || memory.pinned)) {
      throw new NoteRefused("Links on notes written or pinned by the person are not rewritten automatically.");
    }
    const prevEntities = JSON.stringify(memory.entities ?? []);
    const prevRels = JSON.stringify(state.graph.relations.filter((r) => r.memoryId === memory.id).map((r) => [r.from, r.label, r.to]));
    if ((patch.entities?.length ?? 0) > 0 || (patch.relations?.length ?? 0) > 0) {
      memory.mapCleared = undefined;
    }
    const labelOpts = patch.author.by === "model" ? { groundingText: patch.author.ownWords } : undefined;
    linkNote(state, memory, patch.author, patch.entities, patch.relations, labelOpts);
    const nextEntities = JSON.stringify(memory.entities ?? []);
    const nextRels = JSON.stringify(state.graph.relations.filter((r) => r.memoryId === memory.id).map((r) => [r.from, r.label, r.to]));
    if (prevEntities !== nextEntities || prevRels !== nextRels) changed = true;
  } else if (text && changed && !memory.mapCleared) {
    const labelOpts = patch.author.by === "model" ? { groundingText: patch.author.ownWords } : { safeOnly: true };
    state.graph.relations = state.graph.relations.filter((r) => r.memoryId !== memory.id);
    memory.entities = [];
    autoLinkIfEmpty(state, memory, patch.author, labelOpts);
    prune(state);
  }
  if (!changed) return memory;
  memory.updatedAt = now;
  invalidatePendingSends(memory);
  publish(userId, state);
  return memory;
}

/**
 * One-time automatic entity backfill for persisted memories that were saved before graph
 * extraction ran everywhere. Respects `mapCleared` memories so user-unlinked notes stay blank.
 */
export function ensureMemoryGraphBackfilled(userId: string): boolean {
  const state = user(userId);
  if (state.graphBackfilled && state.graphBackfilled >= 1) return false;
  let updated = false;
  for (const memory of state.memories) {
    if (autoLinkIfEmpty(state, memory, { by: "person" }, { safeOnly: true })) {
      updated = true;
    }
  }
  state.graphBackfilled = 1;
  save();
  if (updated) {
    emit(userId, { type: "memories", memories: state.memories, graph: state.graph, suggestions: state.memorySuggestions });
    notesChanged(userId);
  }
  return updated;
}

export interface MemoryMapLinkUpdate {
  memoryId: string;
  entities?: EntityInput[];
  relations?: RelationInput[];
}

export interface MemoryMapEntityUpdate {
  entity: string;
  name?: string;
  type?: EntityType;
}

export interface MemoryMapEntityMerge {
  from: string;
  into: string;
  type?: EntityType;
}

export interface MemoryMapRelationRemove {
  relationId?: string;
  from?: string;
  label?: string;
  to?: string;
}

export interface MemoryMapPatch {
  memoryLinks?: MemoryMapLinkUpdate[];
  updateEntities?: MemoryMapEntityUpdate[];
  mergeEntities?: MemoryMapEntityMerge[];
  removeEntities?: string[];
  removeRelations?: Array<string | MemoryMapRelationRemove>;
}

export interface MemoryMapPatchResult {
  graph: MemoryGraph;
  updatedMemories: string[];
  updatedEntities: string[];
  mergedEntities: string[];
  removedEntities: string[];
  removedRelations: number;
}

export function isSelfEntityName(state: UserState, rawName: string): boolean {
  const normalized = key(rawName);
  return SELF_NAMES.has(normalized) || Boolean(state.settings.profileName && normalized === key(state.settings.profileName));
}

function resolveGraphEntity(state: UserState, ref: string): MemoryEntity | undefined {
  const trimmed = oneLine(ref).trim();
  if (!trimmed) return undefined;
  const byId = state.graph.entities.find((e) => e.id === trimmed);
  if (byId) return byId;
  if (isSelfEntityName(state, trimmed)) {
    return state.graph.entities.find((e) => e.id === SELF_ID);
  }
  const targetKey = key(trimmed);
  return state.graph.entities.find((e) => key(e.name) === targetKey);
}

function matchingRelationIds(state: UserState, spec: string | MemoryMapRelationRemove): string[] {
  if (typeof spec === "string") {
    const found = state.graph.relations.find((r) => r.id === spec.trim());
    return found ? [found.id] : [];
  }
  if (spec.relationId) {
    const found = state.graph.relations.find((r) => r.id === spec.relationId!.trim());
    return found ? [found.id] : [];
  }
  const fromEnt = spec.from ? resolveGraphEntity(state, spec.from) : undefined;
  const toEnt = spec.to ? resolveGraphEntity(state, spec.to) : undefined;
  const labelKey = spec.label ? key(spec.label) : undefined;
  if (!fromEnt && !toEnt && !labelKey) return [];
  if (spec.from && !fromEnt) return [];
  if (spec.to && !toEnt) return [];
  return state.graph.relations
    .filter((r) => (!fromEnt || r.from === fromEnt.id) && (!toEnt || r.to === toEnt.id) && (!labelKey || key(r.label) === labelKey))
    .map((r) => r.id);
}

function checkPatchLabel(
  raw: string,
  author: Author,
  mode: "entity" | "relation",
  approved: boolean,
): string {
  const cleaned = isSafeGraphLabel(raw, mode === "relation" ? 60 : 80);
  if (!cleaned) {
    throw new NoteRefused("Knowledge map labels cannot be empty or contain secrets, web addresses, instructions, or action words.");
  }
  if (!approved && author.by === "model" && !isGroundedGraphLabel(cleaned, author.ownWords, mode)) {
    throw new NoteRefused(`"${cleaned}" requires confirmation because it did not appear directly in what you wrote.`);
  }
  return cleaned;
}

/**
 * Validates an entire Knowledge Map compound patch before mutating live state.
 * Throws `NoteRefused` on unknown targets, invalid entity types, self-node renames/deletes,
 * or unsafe/ungrounded labels.
 */
export function validateMemoryMapPatch(
  state: UserState,
  patch: MemoryMapPatch,
  author: Author,
  opts: { approved?: boolean } = {},
): void {
  const approved = Boolean(opts.approved);
  const memoryLinks = patch.memoryLinks ?? [];
  const updateEntities = patch.updateEntities ?? [];
  const mergeEntities = patch.mergeEntities ?? [];
  const removeEntities = patch.removeEntities ?? [];
  const removeRelations = patch.removeRelations ?? [];

  if (!memoryLinks.length && !updateEntities.length && !mergeEntities.length && !removeEntities.length && !removeRelations.length) {
    throw new NoteRefused("Specify at least one change to make to the knowledge map.");
  }

  for (const link of memoryLinks) {
    if (!link?.memoryId || !state.memories.some((m) => m.id === link.memoryId)) {
      throw new NoteRefused(`No saved memory found with id "${String(link?.memoryId ?? "")}".`);
    }
    for (const ent of link.entities ?? []) {
      const name = oneLine(String(ent?.name ?? "")).trim();
      if (!name) throw new NoteRefused("Entity names on the knowledge map cannot be empty.");
      if (ent.type !== undefined && !ENTITY_TYPES.includes(ent.type as EntityType)) {
        throw new NoteRefused(`Unknown entity type "${String(ent.type)}".`);
      }
      if (!isSelfEntityName(state, name)) checkPatchLabel(name, author, "entity", approved);
    }
    for (const rel of link.relations ?? []) {
      const from = oneLine(String(rel?.from ?? "")).trim();
      const to = oneLine(String(rel?.to ?? "")).trim();
      const label = oneLine(String(rel?.label ?? "")).trim();
      if (!from || !to || !label) {
        throw new NoteRefused("Each knowledge map connection needs from, label, and to.");
      }
      if (isSelfEntityName(state, from) && isSelfEntityName(state, to)) {
        throw new NoteRefused("A knowledge map connection cannot link an entity to itself.");
      }
      if (!isSelfEntityName(state, from)) checkPatchLabel(from, author, "entity", approved);
      if (!isSelfEntityName(state, to)) checkPatchLabel(to, author, "entity", approved);
      if (key(from) === key(to)) {
        throw new NoteRefused("A knowledge map connection cannot link an entity to itself.");
      }
      checkPatchLabel(label, author, "relation", approved);
    }
  }

  for (const upd of updateEntities) {
    const target = resolveGraphEntity(state, String(upd?.entity ?? ""));
    if (!target) throw new NoteRefused(`Entity "${String(upd?.entity ?? "")}" is not on the knowledge map.`);
    if (target.id === SELF_ID) {
      throw new NoteRefused("Your own node on the map cannot be renamed or retyped directly.");
    }
    if (upd.name === undefined && upd.type === undefined) {
      throw new NoteRefused(`Specify a new name or type for "${target.name}".`);
    }
    if (upd.type !== undefined && !ENTITY_TYPES.includes(upd.type)) {
      throw new NoteRefused(`Unknown entity type "${String(upd.type)}".`);
    }
    if (upd.name !== undefined) {
      if (isSelfEntityName(state, upd.name)) {
        throw new NoteRefused(`To merge "${target.name}" into "You", use mergeEntities instead.`);
      }
      checkPatchLabel(upd.name, author, "entity", approved);
      const colliding = state.graph.entities.find((e) => e.id !== target.id && key(e.name) === key(upd.name!));
      if (colliding && author.by === "model" && !approved) {
        throw new NoteRefused(`Renaming "${target.name}" into existing entity "${colliding.name}" requires confirmation.`);
      }
    }
  }

  for (const merge of mergeEntities) {
    if (author.by === "model" && !approved) {
      throw new NoteRefused("Merging knowledge map entities requires confirmation.");
    }
    const fromEnt = resolveGraphEntity(state, String(merge?.from ?? ""));
    if (!fromEnt) throw new NoteRefused(`Entity "${String(merge?.from ?? "")}" is not on the knowledge map.`);
    if (fromEnt.id === SELF_ID) {
      throw new NoteRefused("Your own node cannot be merged away into another item.");
    }
    const intoRaw = oneLine(String(merge?.into ?? "")).trim();
    const intoSelf = isSelfEntityName(state, intoRaw);
    const intoEnt = resolveGraphEntity(state, intoRaw);
    if (!intoEnt && !intoSelf) {
      throw new NoteRefused(`Target entity "${intoRaw}" is not on the knowledge map.`);
    }
    if (intoEnt && intoEnt.id === fromEnt.id) {
      throw new NoteRefused(`Cannot merge "${fromEnt.name}" into itself.`);
    }
    if (merge.type !== undefined) {
      if (intoSelf) throw new NoteRefused("Your own node cannot be retyped.");
      if (!ENTITY_TYPES.includes(merge.type)) throw new NoteRefused(`Unknown entity type "${String(merge.type)}".`);
    }
  }

  for (const rem of removeEntities) {
    const target = resolveGraphEntity(state, String(rem ?? ""));
    if (!target) throw new NoteRefused(`Entity "${String(rem ?? "")}" is not on the knowledge map.`);
    if (target.id === SELF_ID) {
      throw new NoteRefused("Your own node is managed automatically from its connections.");
    }
  }

  for (const remRel of removeRelations) {
    if (matchingRelationIds(state, remRel).length === 0) {
      throw new NoteRefused("The specified connection was not found on the knowledge map.");
    }
  }
}

function mergeGraphEntityIds(state: UserState, fromId: string, intoId: string): void {
  for (const m of state.memories) {
    if (!m.entities?.includes(fromId)) continue;
    const mapped = m.entities.map((id) => (id === fromId ? intoId : id));
    m.entities = [...new Set(mapped)];
  }
  const seenRels = new Set<string>();
  state.graph.relations = state.graph.relations.filter((rel) => {
    if (rel.from === fromId) rel.from = intoId;
    if (rel.to === fromId) rel.to = intoId;
    if (rel.from === rel.to) return false;
    const rk = `${rel.memoryId}\0${rel.from}\0${key(rel.label)}\0${rel.to}`;
    if (seenRels.has(rk)) return false;
    seenRels.add(rk);
    return true;
  });
  state.graph.entities = state.graph.entities.filter((e) => e.id !== fromId);
}

/**
 * Atomically validates and applies user-requested or model-proposed edits to the Knowledge Map
 * without modifying saved memory text, pinning, expiry, or `always` flags.
 */
export function applyMemoryMapPatch(
  userId: string,
  patch: MemoryMapPatch,
  author: Author,
  opts: { approved?: boolean } = {},
): MemoryMapPatchResult {
  const state = user(userId);
  validateMemoryMapPatch(state, patch, author, opts);

  const labelOpts = opts.approved || author.by === "person" ? { safeOnly: true } : undefined;
  const result: MemoryMapPatchResult = {
    graph: state.graph,
    updatedMemories: [],
    updatedEntities: [],
    mergedEntities: [],
    removedEntities: [],
    removedRelations: 0,
  };

  for (const merge of patch.mergeEntities ?? []) {
    const fromEnt = resolveGraphEntity(state, merge.from);
    if (!fromEnt || fromEnt.id === SELF_ID) continue;
    let intoEnt = resolveGraphEntity(state, merge.into);
    if (!intoEnt && isSelfEntityName(state, merge.into)) {
      intoEnt = { id: SELF_ID, name: "You", type: "person" };
      state.graph.entities.push(intoEnt);
    }
    if (!intoEnt || intoEnt.id === fromEnt.id) continue;
    if (merge.type && intoEnt.id !== SELF_ID) intoEnt.type = merge.type;
    const mergedLabel = `${fromEnt.name} -> ${intoEnt.name}`;
    mergeGraphEntityIds(state, fromEnt.id, intoEnt.id);
    result.mergedEntities.push(mergedLabel);
  }

  for (const upd of patch.updateEntities ?? []) {
    const target = resolveGraphEntity(state, upd.entity);
    if (!target || target.id === SELF_ID) continue;
    if (upd.type) target.type = upd.type;
    if (upd.name !== undefined) {
      const cleaned = sanitizeGraphLabel(upd.name, author, 80, "entity", labelOpts);
      if (cleaned) {
        const collision = state.graph.entities.find((e) => e.id !== target.id && key(e.name) === key(cleaned));
        if (collision) {
          if (upd.type && collision.id !== SELF_ID) collision.type = upd.type;
          mergeGraphEntityIds(state, target.id, collision.id);
          result.mergedEntities.push(`${target.name} -> ${collision.name}`);
          continue;
        }
        target.name = cleaned;
      }
    }
    if (!result.updatedEntities.includes(target.name)) {
      result.updatedEntities.push(target.name);
    }
  }

  for (const link of patch.memoryLinks ?? []) {
    const memory = state.memories.find((m) => m.id === link.memoryId);
    if (!memory) continue;
    const entities = link.entities ?? [];
    const relations = link.relations ?? [];
    if (entities.length === 0 && relations.length === 0) {
      state.graph.relations = state.graph.relations.filter((r) => r.memoryId !== memory.id);
      memory.entities = [];
      memory.mapCleared = true;
    } else {
      memory.mapCleared = undefined;
      linkNote(state, memory, author, entities, relations, labelOpts);
    }
    if (!result.updatedMemories.includes(memory.id)) {
      result.updatedMemories.push(memory.id);
    }
  }

  const dropRelIds = new Set<string>();
  for (const remRel of patch.removeRelations ?? []) {
    for (const id of matchingRelationIds(state, remRel)) dropRelIds.add(id);
  }
  if (dropRelIds.size > 0) {
    const before = state.graph.relations.length;
    state.graph.relations = state.graph.relations.filter((r) => !dropRelIds.has(r.id));
    result.removedRelations = before - state.graph.relations.length;
  }

  for (const rem of patch.removeEntities ?? []) {
    const target = resolveGraphEntity(state, rem);
    if (!target || target.id === SELF_ID) continue;
    for (const m of state.memories) {
      if (!m.entities?.includes(target.id)) continue;
      m.entities = m.entities.filter((id) => id !== target.id);
      if (!m.entities.some((id) => id !== SELF_ID) && !state.graph.relations.some((r) => r.memoryId === m.id && r.from !== target.id && r.to !== target.id)) {
        m.entities = [];
        m.mapCleared = true;
      }
    }
    state.graph.relations = state.graph.relations.filter((r) => r.from !== target.id && r.to !== target.id);
    result.removedEntities.push(target.name);
  }

  prune(state);
  publish(userId, state);
  result.graph = state.graph;
  return result;
}

const MEANING_WEIGHT = 5;
const GRAPH_HOP_WEIGHT = 1.75;
const MAX_GRAPH_HOP_BOOST = 2.25;
const DIRECT_SEED_MIN_SCORE = 2;
const MAX_DIRECT_SEED_MEMORIES = 3;
const DIRECT_SEED_STRENGTH = 0.7;

export function relevantMemories(
  userId: string,
  query: string,
  projectId: string | null,
  limit = 8,
  meaning?: Map<string, number> | null,
  options: { withoutAlways?: boolean } = {},
): Memory[] {
  expireStaleMemories(userId);
  const state = user(userId);
  const q = new Set(tokens(query));
  const lower = ` ${query.toLowerCase()} `;
  const named = new Set(state.graph.entities.filter((e) => e.id !== SELF_ID && e.name.length > 2 && lower.includes(key(e.name))).map((e) => e.id));
  const now = Date.now();
  const best = meaning ? Math.max(0, ...meaning.values()) : 0;
  const inScopeAll = state.memories.filter(
    (m) => !m.outdated && (m.scope === "personal" || (projectId !== null && m.projectId === projectId)),
  );
  const inScopeIds = new Set(inScopeAll.map((m) => m.id));
  const inScope = options.withoutAlways ? inScopeAll.filter((m) => !m.always) : inScopeAll;

  // Build undirected 1-hop adjacency strictly from active, in-scope relation edges (excluding SELF_ID).
  const adj = new Map<string, Set<string>>();
  for (const r of state.graph.relations) {
    if (!inScopeIds.has(r.memoryId)) continue;
    if (r.from === SELF_ID || r.to === SELF_ID || r.from === r.to) continue;
    let fromSet = adj.get(r.from);
    if (!fromSet) {
      fromSet = new Set();
      adj.set(r.from, fromSet);
    }
    fromSet.add(r.to);
    let toSet = adj.get(r.to);
    if (!toSet) {
      toSet = new Set();
      adj.set(r.to, toSet);
    }
    toSet.add(r.from);
  }

  // Compute direct signals once across inScopeAll so direct hits (including `always` bridges) can seed 1-hop walks.
  const directById = new Map<string, { overlap: number; about: number; close: number; direct: number }>();
  const seedCandidates: Array<{ m: Memory; direct: number }> = [];
  for (const m of inScopeAll) {
    const overlap = tokens(m.text).filter((t) => q.has(t)).length;
    const about = (m.entities ?? []).filter((id) => named.has(id)).length;
    const close = best > 0 ? ((meaning?.get(m.id) ?? 0) / best) * MEANING_WEIGHT : 0;
    const direct = overlap * 2 + about * 3 + close;
    directById.set(m.id, { overlap, about, close, direct });
    if (direct >= DIRECT_SEED_MIN_SCORE) seedCandidates.push({ m, direct });
  }

  const seeds = new Map<string, number>();
  for (const id of named) seeds.set(id, 1.0);
  seedCandidates.sort((a, b) => b.direct - a.direct || b.m.updatedAt - a.m.updatedAt);
  for (const { m } of seedCandidates.slice(0, MAX_DIRECT_SEED_MEMORIES)) {
    for (const id of m.entities ?? []) {
      if (id === SELF_ID) continue;
      seeds.set(id, Math.max(seeds.get(id) ?? 0, DIRECT_SEED_STRENGTH));
    }
  }

  const hopWeights = new Map<string, number>();
  for (const [seedId, strength] of seeds) {
    const neighbors = adj.get(seedId);
    if (!neighbors || neighbors.size === 0) continue;
    const damp = strength / Math.sqrt(neighbors.size);
    for (const neighborId of neighbors) {
      if (named.has(neighborId)) continue;
      hopWeights.set(neighborId, Math.min(1.3, (hopWeights.get(neighborId) ?? 0) + damp));
    }
  }

  const scored = inScope.map((m) => {
    const signals = directById.get(m.id)!;
    let hopSignal = 0;
    if (hopWeights.size > 0 && m.entities?.length) {
      const seen = new Set<string>();
      for (const id of m.entities) {
        if (id === SELF_ID || named.has(id) || seen.has(id)) continue;
        seen.add(id);
        hopSignal += hopWeights.get(id) ?? 0;
      }
    }
    const hopBoost = Math.min(MAX_GRAPH_HOP_BOOST, hopSignal * GRAPH_HOP_WEIGHT);
    const ageDays = (now - m.updatedAt) / 86_400_000;
    const recency = 1 / (1 + ageDays / 14);
    const base = m.kind === "preference" || m.kind === "procedure" ? 0.6 : 0.2;
    const projectBoost = m.scope === "project" ? 0.5 : 0;
    return { m, score: signals.direct + hopBoost + recency + base + projectBoost };
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.m);
}

const VALID_MEMORY_KINDS = new Set<MemoryKind>(["preference", "fact", "decision", "task", "procedure"]);

const MEMORY_ID_RE = /^mem_[a-f0-9]{16}$/;
const MEMORY_SUGGESTION_ID_RE = /^memsug_[a-f0-9]{16}$/;

export interface ImportMemoriesInput {
  memories?: unknown[];
  graph?: { entities?: unknown[]; relations?: unknown[] };
  suggestions?: unknown[];
}

interface ImportMemoriesResult {
  changes: Pick<UserState, "memories" | "graph" | "memorySuggestions">;
  notify: () => void;
  memories: number;
  memorySuggestions: number;
  skippedMemories: number;
  memoryIdMap: Map<string, string>;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function safeTimestamp(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

/** Stage memory changes separately so a failed restore cannot alter existing grants or publish partial events. */
export function planMemoryImport(
  userId: string,
  input: ImportMemoriesInput,
  refs: {
    projectIdMap: ReadonlyMap<string, string>;
    chatIdMap: ReadonlyMap<string, string>;
    validProjectIds: ReadonlySet<string>;
    validChatIds: ReadonlySet<string>;
  },
): ImportMemoriesResult {
  const current = user(userId);
  const state: UserState = {
    ...current,
    memories: [...current.memories],
    memorySuggestions: [...current.memorySuggestions],
    graph: structuredClone(current.graph),
  };
  function resolveScope(raw: Record<string, unknown>): { scope: MemoryScope; projectId?: string } {
    if (raw.scope === "personal" && raw.projectId == null) return { scope: "personal" };
    const id = typeof raw.projectId === "string" ? raw.projectId : "";
    const projectId = refs.projectIdMap.get(id) ?? id;
    if (raw.scope !== "project" || !projectId || !refs.validProjectIds.has(projectId)) {
      throw new DataTransferError("A memory has no matching project or valid scope. Restore its project before importing.", 422);
    }
    return { scope: "project", projectId };
  }
  const now = Date.now();
  const person: Author = { by: "person" };

  const existingIds = new Set(state.memories.map((m) => m.id));
  const memoryIdMap = new Map<string, string>();
  const pendingSupersedes: { memory: Memory; rawSupersededBy: string }[] = [];
  const rawMemoryEntities = new Map<string, string[]>();
  const addedMemories: Memory[] = [];
  let skippedMemories = 0;

  const rawMemories = Array.isArray(input.memories) ? input.memories : [];
  for (const rawItem of rawMemories) {
    const raw = asPlainObject(rawItem);
    if (!raw || typeof raw.text !== "string") throw new DataTransferError("Invalid memory in archive.");
    const { scope, projectId } = resolveScope(raw);

    let checkedText: string;
    try {
      checkedText = checkNote(raw.text, person).text;
    } catch {
      throw new DataTransferError("A memory could not be restored safely.", 422);
    }

    const oldId = typeof raw.id === "string" ? raw.id : "";
    if (oldId && existingIds.has(oldId)) {
      memoryIdMap.set(oldId, oldId);
      skippedMemories++;
      continue;
    }

    // An archive is not evidence of who wrote a note. Restore it to the reviewable
    // inactive list. Only an explicit person action can re-enable it.
    const outdated = true;

    const duplicate = state.memories.find(
      (m) =>
        Boolean(m.outdated) === outdated &&
        m.scope === scope &&
        (scope !== "project" || m.projectId === projectId) &&
        m.text.toLowerCase() === checkedText.toLowerCase(),
    );
    if (duplicate) {
      if (oldId) memoryIdMap.set(oldId, duplicate.id);
      skippedMemories++;
      continue;
    }

    const id = oldId && MEMORY_ID_RE.test(oldId) && !existingIds.has(oldId) ? oldId : newId("mem");
    existingIds.add(id);
    if (oldId) memoryIdMap.set(oldId, id);

    const kind: MemoryKind = VALID_MEMORY_KINDS.has(raw.kind as MemoryKind) ? (raw.kind as MemoryKind) : "fact";
    const origin: Memory["origin"] = raw.origin === "inferred" ? "inferred" : "stated";
    const rawChatId = typeof raw.sourceChatId === "string" ? raw.sourceChatId : undefined;
    const mappedChatId = rawChatId ? (refs.chatIdMap.get(rawChatId) ?? rawChatId) : undefined;
    const sourceChatId = mappedChatId && refs.validChatIds.has(mappedChatId) ? mappedChatId : undefined;
    const sourceLabel = oneLine(typeof raw.sourceLabel === "string" ? raw.sourceLabel : "").slice(0, 120) || "Imported";
    const createdAt = safeTimestamp(raw.createdAt, now);
    const updatedAt = safeTimestamp(raw.updatedAt, createdAt);

    const rawExpires = typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0
      ? Math.round(raw.expiresAt)
      : undefined;
    const expiresAt = rawExpires;

    let history: { text: string; at: number }[] | undefined;
    if (Array.isArray(raw.history)) {
      const cleanedHistory: { text: string; at: number }[] = [];
      for (const h of raw.history) {
        const rec = asPlainObject(h);
        if (!rec || typeof rec.text !== "string") continue;
        const hText = oneLine(rec.text).slice(0, 600);
        if (!hText) continue;
        cleanedHistory.push({ text: hText, at: safeTimestamp(rec.at, createdAt) });
      }
      if (cleanedHistory.length > 0) history = cleanedHistory;
    }

    const memory: Memory = {
      id,
      text: checkedText,
      scope,
      ...(projectId ? { projectId } : {}),
      kind,
      origin,
      via: "imported",
      ...(sourceChatId ? { sourceChatId } : {}),
      sourceLabel,
      createdAt,
      updatedAt,
      ...(outdated ? { outdated: true } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(outdated && raw.expiredAutomatically === true ? { expiredAutomatically: true } : {}),
      ...(history ? { history } : {}),
      ...(raw.mapCleared === true ? { mapCleared: true } : {}),

    };

    if (typeof raw.supersededBy === "string" && raw.supersededBy) {
      pendingSupersedes.push({ memory, rawSupersededBy: raw.supersededBy });
    }
    if (Array.isArray(raw.entities)) {
      const entityIds = raw.entities.filter((e): e is string => typeof e === "string" && e.length > 0);
      if (entityIds.length > 0) rawMemoryEntities.set(id, entityIds);
    }

    state.memories.push(memory);
    addedMemories.push(memory);
  }

  for (const item of pendingSupersedes) {
    const mapped = memoryIdMap.get(item.rawSupersededBy) ?? item.rawSupersededBy;
    if (existingIds.has(mapped) && mapped !== item.memory.id) {
      item.memory.supersededBy = mapped;
    }
  }

  // Restore graph entities and relations referenced by imported memories.
  const entityIdMap = new Map<string, string>();
  const rawGraph = asPlainObject(input.graph);
  const rawEntities = Array.isArray(rawGraph?.entities) ? rawGraph.entities : [];
  for (const rawEnt of rawEntities) {
    const rec = asPlainObject(rawEnt);
    if (!rec || typeof rec.id !== "string" || typeof rec.name !== "string") continue;
    if (rec.id === SELF_ID) {
      let self = state.graph.entities.find((e) => e.id === SELF_ID);
      if (!self) {
        self = { id: SELF_ID, name: "You", type: "person" };
        state.graph.entities.push(self);
      }
      entityIdMap.set(SELF_ID, SELF_ID);
      continue;
    }
    const entity = entityFor(
      state,
      { name: rec.name, type: typeof rec.type === "string" ? rec.type : undefined },
      person,
      { safeOnly: true },
    );
    if (entity) entityIdMap.set(rec.id, entity.id);
  }

  const memoryById = new Map(addedMemories.map((m) => [m.id, m]));
  for (const memory of addedMemories) {
    const rawIds = rawMemoryEntities.get(memory.id);
    if (!rawIds) continue;
    const mapped = [...new Set(rawIds.map((id) => entityIdMap.get(id)).filter((id): id is string => Boolean(id)))];
    const grounded = mapped.filter(id => {
      const entity = state.graph.entities.find(row => row.id === id);
      return entity && (id === SELF_ID || isGroundedGraphLabel(entity.name, memory.text, "entity"));
    });
    if (grounded.length > 0) memory.entities = grounded;
  }

  const existingRelKeys = new Set(
    state.graph.relations.map((r) => `${r.memoryId}\0${r.from}\0${key(r.label)}\0${r.to}`),
  );
  const rawRelations = Array.isArray(rawGraph?.relations) ? rawGraph.relations : [];
  for (const rawRel of rawRelations) {
    const rec = asPlainObject(rawRel);
    if (!rec || typeof rec.from !== "string" || typeof rec.to !== "string" || typeof rec.label !== "string" || typeof rec.memoryId !== "string") {
      continue;
    }
    const from = entityIdMap.get(rec.from);
    const to = entityIdMap.get(rec.to);
    const memoryId = memoryIdMap.get(rec.memoryId);
    if (!from || !to || !memoryId || from === to) continue;
    const memory = memoryById.get(memoryId);
    if (!memory) continue;
    const label = sanitizeGraphLabel(rec.label, person, 60, "relation", { safeOnly: true });
    if (!label || !memory.entities?.includes(from) || !memory.entities.includes(to) ||
        !isGroundedGraphLabel(label, memory.text, "relation")) continue;
    const relKey = `${memoryId}\0${from}\0${key(label)}\0${to}`;
    if (existingRelKeys.has(relKey)) continue;
    existingRelKeys.add(relKey);
    state.graph.relations.push({ id: newId("rel"), from, to, label, memoryId });
    const ids = new Set(memory.entities ?? []);
    ids.add(from);
    ids.add(to);
    memory.entities = [...ids];
  }

  // Restore pending suggestions (bounded & deduplicated).
  const existingSugIds = new Set(state.memorySuggestions.map((s) => s.id));
  const rawSuggestions = Array.isArray(input.suggestions) ? input.suggestions : [];
  let addedSuggestions = 0;
  for (const rawItem of rawSuggestions) {
    const raw = asPlainObject(rawItem);
    if (!raw || typeof raw.text !== "string") throw new DataTransferError("Invalid memory in archive.");
    const { scope, projectId } = resolveScope(raw);

    let checkedText: string;
    try {
      checkedText = checkNote(raw.text, person).text;
    } catch {
      throw new DataTransferError("A memory could not be restored safely.", 422);
    }

    const oldId = typeof raw.id === "string" ? raw.id : "";
    if (oldId && existingSugIds.has(oldId)) continue;

    const lower = checkedText.toLowerCase();

    const duplicateSaved = state.memories.some(
      (m) => !m.outdated && m.scope === scope && (scope !== "project" || m.projectId === projectId) && m.text.toLowerCase() === lower,
    );
    const duplicatePending = state.memorySuggestions.some(
      (s) => s.scope === scope && (scope !== "project" || s.projectId === projectId) && s.text.toLowerCase() === lower,
    );
    if (duplicateSaved || duplicatePending) continue;
    if (state.memorySuggestions.length >= MAX_MEMORY_SUGGESTIONS) {
      throw new DataTransferError("Too many pending memory suggestions. Review existing suggestions before restoring.", 413);
    }

    const id = oldId && MEMORY_SUGGESTION_ID_RE.test(oldId) && !existingSugIds.has(oldId) ? oldId : newId("memsug");
    existingSugIds.add(id);

    const kind: MemoryKind = VALID_MEMORY_KINDS.has(raw.kind as MemoryKind) ? (raw.kind as MemoryKind) : "fact";
    const origin: MemorySuggestion["origin"] = raw.origin === "inferred" ? "inferred" : "stated";
    const rawChatId = typeof raw.sourceChatId === "string" ? raw.sourceChatId : undefined;
    const mappedChatId = rawChatId ? (refs.chatIdMap.get(rawChatId) ?? rawChatId) : undefined;
    const sourceChatId = mappedChatId && refs.validChatIds.has(mappedChatId) ? mappedChatId : undefined;
    const sourceLabel = oneLine(typeof raw.sourceLabel === "string" ? raw.sourceLabel : "").slice(0, 120) || "Imported";
    const createdAt = safeTimestamp(raw.createdAt, now);
    const always = raw.always === true && checkedText.length <= ALWAYS_BUDGET ? true : undefined;
    const expiresAt = always ? undefined : parseExpiresAt(raw.expiresAt, now);
    const graph = sanitizeSuggestionGraph(
      person,
      checkedText,
      Array.isArray(raw.entities) ? (raw.entities as EntityInput[]) : undefined,
      Array.isArray(raw.relations) ? (raw.relations as RelationInput[]) : undefined,
    );

    state.memorySuggestions.push({
      id,
      text: checkedText,
      scope,
      ...(projectId ? { projectId } : {}),
      kind,
      origin,
      fromExternalContext: true,
      ...(sourceChatId ? { sourceChatId } : {}),
      sourceLabel,
      ...(validNotePath(raw.sourceNotePath) ? { sourceNotePath: raw.sourceNotePath } : {}),
      createdAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(always ? { always: true } : {}),
      ...(graph.entities.length ? { entities: graph.entities } : {}),
      ...(graph.relations.length ? { relations: graph.relations } : {}),
    });
    addedSuggestions++;
  }

  if (addedMemories.length > 0) {
    if (alwaysSize(state) > ALWAYS_BUDGET) {
      throw new DataTransferError(message(state.settings.locale, "memory.restoreLimit"), 413);
    }
    prune(state);
    state.memories.sort((a, b) => b.createdAt - a.createdAt);
  }

  return {
    changes: {
      memories: state.memories,
      graph: addedMemories.length ? state.graph : current.graph,
      memorySuggestions: state.memorySuggestions,
    },
    notify() {
      if (!addedMemories.length && !addedSuggestions) return;
      emit(userId, { type: "memories", memories: current.memories, graph: current.graph, suggestions: current.memorySuggestions });
      if (addedMemories.length) notesChanged(userId);
    },
    memories: addedMemories.length,
    memorySuggestions: addedSuggestions,
    skippedMemories,
    memoryIdMap,
  };
}
