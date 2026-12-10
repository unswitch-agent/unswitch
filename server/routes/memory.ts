// Memory CRUD, local semantic search settings, and export routes.

import { Hono } from "hono";
import { BRAND } from "../../shared/brand.ts";
import { ALWAYS_BUDGET, type MemoryKind, type MemoryScope } from "../../shared/types.ts";
import { NoteRefused } from "../memory/guard.ts";
import { setMemorySearch } from "../memory/search.ts";
import {
  acceptMemorySuggestion,
  addMemory,
  alwaysSize,
  clearMemorySuggestions,
  dismissMemorySuggestion,
  forgetMemory,
  NoRoomError,
  parseExpiresAt,
  updateMemory,
} from "../memory/store.ts";
import { emit, LOCAL_USER, save, user } from "../store/db.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
const MEMORY_KINDS: MemoryKind[] = ["preference", "fact", "decision", "task", "procedure"];

export const memoryRoutes = new Hono();

memoryRoutes.post("/memories", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = raw as {
    text: string;
    scope: MemoryScope;
    projectId?: string;
    kind?: MemoryKind;
    always?: boolean;
    expiresAt?: number | string | null;
  };
  if (typeof body.text !== "string" || !body.text.trim()) return c.json({ error: "Write what should be remembered." }, 400);
  const rawExpiry =
    body.expiresAt === null || typeof body.expiresAt === "number" || typeof body.expiresAt === "string" ? body.expiresAt : undefined;
  const hasExplicitExpiry = rawExpiry !== undefined && rawExpiry !== null && rawExpiry !== "";
  if (hasExplicitExpiry && !body.always && parseExpiresAt(rawExpiry) === undefined) {
    return c.json({ error: "Choose an expiration date from today up to 2 years ahead." }, 400);
  }
  if (body.always && alwaysSize(user(uid)) + body.text.trim().length > ALWAYS_BUDGET) {
    return c.json(
      { error: "There is no room to always keep that in mind. Add it as an ordinary note, or shorten or move another always-in-mind note first." },
      409,
    );
  }
  try {
    return c.json(
      addMemory(uid, {
        author: { by: "person" },
        text: body.text,
        scope: body.scope === "project" ? "project" : "personal",
        projectId: typeof body.projectId === "string" && user(uid).projects.some((p) => p.id === body.projectId) ? body.projectId : undefined,
        kind: MEMORY_KINDS.includes(body.kind as MemoryKind) ? body.kind : undefined,
        origin: "stated",
        via: "manual",
        sourceLabel: "Added by you",
        always: body.always === true,
        expiresAt: body.always ? undefined : rawExpiry,
      }),
    );
  } catch (err) {
    if (err instanceof NoteRefused) return c.json({ error: err.message }, 400);
    throw err;
  }
});

function syncSuggestionParts(
  suggestionId: string,
  update:
    | { status: "saved"; memoryId: string; text: string; scope: MemoryScope; projectId?: string }
    | { status: "dismissed" },
): void {
  const state = user(uid);
  let touched = false;
  for (const [chatId, list] of Object.entries(state.messages)) {
    for (const message of list) {
      for (const part of message.parts ?? []) {
        if (part.type !== "memory" || part.suggestionId !== suggestionId) continue;
        if (update.status === "saved") {
          part.status = "saved";
          part.memoryId = update.memoryId;
          part.text = update.text;
          part.scope = update.scope;
          part.projectId = update.projectId;
        } else if (part.status === "suggested") {
          part.status = "dismissed";
        }
        touched = true;
        emit(uid, { type: "part.upsert", chatId, messageId: message.id, part });
      }
    }
  }
  if (touched) save();
}

memoryRoutes.post("/memories/suggestions/:id/accept", async (c) => {
  const parsed = await optionalJsonObject(c);
  if (!parsed) {
    return c.json({ error: "Expected a JSON object body." }, 400);
  }
  const body = parsed as {
    text?: unknown;
    scope?: unknown;
    projectId?: unknown;
    kind?: unknown;
    always?: unknown;
    expiresAt?: unknown;
  };
  const expiresAt =
    body.expiresAt === null || typeof body.expiresAt === "number" || typeof body.expiresAt === "string"
      ? body.expiresAt
      : undefined;
  if (expiresAt !== undefined && expiresAt !== null && expiresAt !== "" && body.always !== true && parseExpiresAt(expiresAt) === undefined) {
    return c.json({ error: "Choose an expiration date from today up to 2 years ahead." }, 400);
  }
  const id = c.req.param("id");
  try {
    const memory = acceptMemorySuggestion(uid, id, {
      ...(typeof body.text === "string" ? { text: body.text } : {}),
      ...(body.scope === "personal" || body.scope === "project" ? { scope: body.scope } : {}),
      ...(typeof body.projectId === "string" || body.projectId === null ? { projectId: body.projectId ?? undefined } : {}),
      ...(typeof body.kind === "string" && MEMORY_KINDS.includes(body.kind as MemoryKind) ? { kind: body.kind as MemoryKind } : {}),
      ...(typeof body.always === "boolean" ? { always: body.always } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      strict: true,
    });
    if (!memory) return c.json({ error: "That suggestion no longer exists." }, 404);
    syncSuggestionParts(id, {
      status: "saved",
      memoryId: memory.id,
      text: memory.text,
      scope: memory.scope,
      projectId: memory.projectId,
    });
    return c.json(memory);
  } catch (err) {
    if (err instanceof NoRoomError) return c.json({ error: err.message }, 409);
    if (err instanceof NoteRefused) return c.json({ error: err.message }, 400);
    throw err;
  }
});

memoryRoutes.delete("/memories/suggestions/:id", (c) => {
  const id = c.req.param("id");
  const removed = dismissMemorySuggestion(uid, id);
  if (removed) syncSuggestionParts(id, { status: "dismissed" });
  return c.json({ ok: true, removed });
});

memoryRoutes.delete("/memories/suggestions", (c) => {
  const rawScope = c.req.query("scope");
  const projectId = c.req.query("projectId");
  const scope: MemoryScope | undefined = rawScope === "personal" || rawScope === "project" ? rawScope : undefined;
  const removedIds = clearMemorySuggestions(uid, {
    ...(scope ? { scope } : {}),
    ...(projectId ? { projectId } : {}),
  });
  for (const id of removedIds) syncSuggestionParts(id, { status: "dismissed" });
  return c.json({ ok: true, removed: removedIds.length });
});

memoryRoutes.patch("/memories/:id", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = raw as { text?: string; outdated?: boolean; kind?: MemoryKind; always?: boolean; expiresAt?: number | string | null };
  const expiresAt =
    body.expiresAt === null || typeof body.expiresAt === "number" || typeof body.expiresAt === "string" ? body.expiresAt : undefined;
  if (expiresAt !== undefined && expiresAt !== null && expiresAt !== "" && parseExpiresAt(expiresAt) === undefined) {
    return c.json({ error: "Choose an expiration date from today up to 2 years ahead." }, 400);
  }
  try {
    const memory = updateMemory(uid, c.req.param("id"), {
      author: { by: "person" },
      text: typeof body.text === "string" ? body.text : undefined,
      outdated: typeof body.outdated === "boolean" ? body.outdated : undefined,
      kind: MEMORY_KINDS.includes(body.kind as MemoryKind) ? body.kind : undefined,
      always: typeof body.always === "boolean" ? body.always : undefined,
      expiresAt,
      strict: true,
    });
    if (!memory) return c.json({ error: "That memory no longer exists." }, 404);
    return c.json(memory);
  } catch (err) {
    if (err instanceof NoRoomError) return c.json({ error: err.message }, 409);
    if (err instanceof NoteRefused) return c.json({ error: err.message }, 400);
    throw err;
  }
});

memoryRoutes.delete("/memories/:id", (c) => {
  const id = c.req.param("id");
  const state = user(uid);
  forgetMemory(uid, id);
  for (const [chatId, list] of Object.entries(state.messages)) {
    for (const message of list) {
      for (const part of message.parts ?? []) {
        if (part.type === "memory" && part.memoryId === id && part.status !== "removed") {
          part.status = "removed";
          emit(uid, { type: "part.upsert", chatId, messageId: message.id, part });
        }
      }
    }
  }
  save();
  return c.json({ ok: true });
});

memoryRoutes.post("/memories/search", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  return c.json(setMemorySearch(uid, body.enabled === true));
});

// POST for the same reason as /api/export: not reachable by navigation.
memoryRoutes.post("/memories/export", (c) => {
  const state = user(uid);
  c.header("Content-Disposition", `attachment; filename="${BRAND.id}-memory.json"`);
  return c.json({ exportedAt: new Date().toISOString(), memories: state.memories });
});
