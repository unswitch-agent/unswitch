// Phase 3 A3: Built-in change trigger HTTP API routes.
// All JSON bodies validated via `parseJsonObject` / `optionalJsonObject`.

import { Hono } from "hono";
import type { TriggerScope, TriggerSourceKind } from "../../shared/types/triggers.ts";
import { readNoteAsync } from "../notes/store.ts";
import {
  createTrigger,
  validateTriggerEnrollment,
  deleteTrigger,
  listTriggerSummaries,
  previewAndDryRunTrigger,
  setTriggerPaused,
} from "../triggers/store.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
export const triggerRoutes = new Hono();

const VALID_KINDS = new Set<TriggerSourceKind>(["note-changed", "calendar-event-moved", "mail-thread-reply"]);

triggerRoutes.get("/triggers", (c) => {
  return c.json({
    triggers: listTriggerSummaries(uid),
    definitions: user(uid).triggers?.definitions ?? [],
    matches: user(uid).triggers?.matches ?? [],
  });
});

triggerRoutes.post("/triggers/preview", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const sourceKind = body.sourceKind as TriggerSourceKind;
  if (!VALID_KINDS.has(sourceKind)) return c.json({ error: "Unsupported trigger source kind." }, 400);
  const result = previewAndDryRunTrigger(
    {
      sourceKind,
      scope: (body.scope ?? {}) as TriggerScope,
      predicate: {
        ignoreSelfOrigin: true,
        minChangedChars: typeof body.minChangedChars === "number" ? body.minChangedChars : undefined,
        titleContains: typeof body.titleContains === "string" ? body.titleContains : undefined,
      },
    },
    {
      origin: body.origin === "assistant" ? "assistant" : "user",
      payload: (body.payload ?? {}) as Parameters<typeof previewAndDryRunTrigger>[1]["payload"],
    },
  );
  return c.json(result);
});

triggerRoutes.post("/triggers", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const sourceKind = body.sourceKind as TriggerSourceKind;
  if (!VALID_KINDS.has(sourceKind)) return c.json({ error: "Unsupported trigger source kind." }, 400);
  const scope = (body.scope && typeof body.scope === "object" && !Array.isArray(body.scope)
    ? body.scope
    : {}) as TriggerScope;

  if (sourceKind === "note-changed" && typeof scope.notePath !== "string") return c.json({error:"Select a note."},400);
  const enrollment = validateTriggerEnrollment(user(uid),sourceKind,scope);
  if (!enrollment.ok) return c.json({error:enrollment.error},400);
  let baselineContent: string | undefined;
  let baselineUpdatedAt: number | undefined;
  if (sourceKind === "note-changed" && scope.notePath) {
    try {
      const doc = await readNoteAsync(uid, scope.notePath);
      baselineContent = doc.content;
      baselineUpdatedAt = doc.updatedAt;
    } catch {
      return c.json({ error: "Could not read the selected note to establish a baseline." }, 400);
    }
  }

  const res = createTrigger(uid, {
    name: typeof body.name === "string" ? body.name : "",
    sourceKind,
    projectId: typeof body.projectId === "string" ? body.projectId : null,
    scope: sourceKind === "note-changed" ? { notePath: scope.notePath } : {
      app: scope.app, connectedAt: scope.connectedAt,
      ...(sourceKind === "calendar-event-moved"
        ? { calendarAccountId: scope.calendarAccountId, calendarEventId: scope.calendarEventId }
        : { mailAccountId: scope.mailAccountId, mailThreadId: scope.mailThreadId }),
    },
    minChangedChars: typeof body.minChangedChars === "number" ? body.minChangedChars : undefined,
    titleContains: typeof body.titleContains === "string" ? body.titleContains : undefined,
    catchUpHistorical: body.catchUpHistorical === true,
    debounceMs: typeof body.debounceMs === "number" ? body.debounceMs : undefined,
    cooldownMs: typeof body.cooldownMs === "number" ? body.cooldownMs : undefined,
    maxJobsPerDay: typeof body.maxJobsPerDay === "number" ? body.maxJobsPerDay : undefined,
    baselineContent,
    baselineUpdatedAt,
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json({ trigger: res.trigger, cursor: res.cursor }, 201);
});

triggerRoutes.post("/triggers/:id/control", async (c) => {
  const body = (await optionalJsonObject(c)) ?? {};
  const action = body.action;
  if (action !== "pause" && action !== "resume") {
    return c.json({ error: "Choose pause or resume." }, 400);
  }
  const id = c.req.param("id"), triggers = user(uid).triggers;
  const watch = triggers?.definitions.find((t) => t.id === id);
  let baseline: { content: string; updatedAt?: number } | undefined;
  if (watch && action === "resume") {
    if (!validateTriggerEnrollment(user(uid), watch.sourceKind, watch.scope).ok) {
      return c.json({ error: "This watch needs the account or note it was made with. Remove it and make a new one." }, 409);
    }
    if (watch.scope.notePath && triggers?.cursors[id]?.baselineContent === undefined) {
      try {
        baseline = await readNoteAsync(uid, watch.scope.notePath);
      } catch {
        return c.json({ error: "Could not read the note this watch follows. Check that it is still there." }, 409);
      }
    }
  }
  const updated = setTriggerPaused(uid, id, action === "pause", action === "pause" ? "user-paused" : undefined, Date.now(), baseline);
  if (!updated) return c.json({ error: "Trigger was not found." }, 404);
  return c.json({ trigger: updated });
});

triggerRoutes.delete("/triggers/:id", (c) => {
  const stopActiveOccurrence = c.req.query("stopActive") === "true";
  const ok = deleteTrigger(uid, c.req.param("id"), { stopActiveOccurrence });
  if (!ok) return c.json({ error: "Trigger was not found." }, 404);
  return c.json({ ok: true });
});
