// Continuous learning API routes (Phase 1: L1-L4).
// All bodies validated via `parseJsonObject` / `optionalJsonObject` (zero raw `c.req.json()`).
// Activation/edit/restore strictly require `via === "click"`.

import { Hono } from "hono";
import type { LearnedProcedureScope } from "../../shared/types/learning.ts";
import { runLearnedProcedureDryRun } from "../learning/dry-run.ts";
import { exportLearnedProcedure } from "../learning/maintenance.ts";
import {
  activateProcedure,
  dismissCandidate,
  getLearningSnapshot,
  importInactiveLearnedProcedure,
  proposeManualProcedure,
  setLearningSettings,
  updateProcedureLifecycle,
} from "../learning/store.ts";
import { LOCAL_USER, user } from "../store/db.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
export const learningRoutes = new Hono();

learningRoutes.get("/learning", (c) => {
  return c.json(getLearningSnapshot(uid));
});

learningRoutes.patch("/learning/settings", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const patch: { autoSuggestEnabled?: boolean; maintenanceSuggestionsEnabled?: boolean } = {};
  if (typeof body.autoSuggestEnabled === "boolean") patch.autoSuggestEnabled = body.autoSuggestEnabled;
  if (typeof body.maintenanceSuggestionsEnabled === "boolean") {
    patch.maintenanceSuggestionsEnabled = body.maintenanceSuggestionsEnabled;
  }
  const settings = setLearningSettings(uid, patch);
  return c.json({ settings });
});

learningRoutes.post("/learning/candidates/from-turn", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const chatId = typeof body.chatId === "string" ? body.chatId : "";
  const messageId = typeof body.messageId === "string" ? body.messageId : undefined;
  const title = typeof body.title === "string" ? body.title : "";
  if (!chatId || !title.trim()) {
    return c.json({ error: "Provide chatId and a workflow title." }, 400);
  }
  const result = proposeManualProcedure(uid, chatId, messageId, { title });
  if (!result.ok) {
    return c.json({ error: result.error, code: result.code, issues: result.issues }, result.status);
  }
  return c.json({ candidate: result.candidate }, 201);
});

learningRoutes.post("/learning/candidates/:id/dismiss", async (c) => {
  const body = (await optionalJsonObject(c)) ?? {};
  const ok = dismissCandidate(uid, c.req.param("id"), {
    neverSuggest: body.neverSuggest === true,
  });
  if (!ok) return c.json({ error: "Workflow candidate was not found." }, 404);
  return c.json({ ok: true });
});

learningRoutes.post("/learning/dry-run", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const state = user(uid);
  const availableCaps = new Set<string>(
    state.connections.filter((conn) => conn.state === "ready").map((conn) => conn.app),
  );
  if (state.settings.notes) availableCaps.add("notes");
  if (state.settings.memoryEnabled) availableCaps.add("memory");
  availableCaps.add("documents");
  availableCaps.add("skills");

  if (typeof body.candidateId === "string") {
    const cand = state.learning?.candidates.find((x) => x.id === body.candidateId);
    if (!cand) return c.json({ error: "Workflow candidate was not found." }, 404);
    return c.json(runLearnedProcedureDryRun(cand.draft, availableCaps));
  }
  if (typeof body.procedureId === "string") {
    const versions = (state.learning?.procedures ?? []).filter((p) => p.id === body.procedureId);
    const target =
      typeof body.version === "number"
        ? versions.find((p) => p.version === body.version)
        : versions.reduce((a, b) => (b.version > a.version ? b : a), versions[0]);
    if (!target) return c.json({ error: "Learned workflow was not found." }, 404);
    return c.json(runLearnedProcedureDryRun(target, availableCaps));
  }
  return c.json({ error: "Provide candidateId or procedureId." }, 400);
});

// Explicit activation / edit / restore endpoint. Enforces `via === "click"` (voice cannot activate).
learningRoutes.post("/learning/procedures/decision", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const via = body.via === "click" || body.via === "voice" ? body.via : null;
  if (!via) {
    return c.json({ error: "Explicit decision channel (via: click or voice) is required." }, 400);
  }
  if (via !== "click") {
    return c.json({ error: "Spoken confirmation cannot activate or edit a learned workflow. Confirm on screen." }, 403);
  }
  const scope: LearnedProcedureScope | null =
    body.scope === "project" || body.scope === "personal" ? body.scope : null;
  if (!scope) return c.json({ error: "Choose project or personal scope." }, 400);
  if (!Number.isSafeInteger(body.expectedRevision)) return c.json({error:"Review the latest version before saving."},409);
  const patch = body.patch;
  if (patch !== undefined && (!patch || typeof patch !== "object" || Array.isArray(patch) ||
      Object.entries(patch).some(([key,value]) => !["title","whenToUse"].includes(key) || typeof value !== "string"))) {
    return c.json({error:"Only the name and usage text can change during review."},400);
  }
  const result = activateProcedure(uid, {
    candidateId: typeof body.candidateId === "string" ? body.candidateId : undefined,
    procedureId: typeof body.procedureId === "string" ? body.procedureId : undefined,
    restoreFromVersion: typeof body.restoreFromVersion === "number" ? body.restoreFromVersion : undefined,
    expectedRevision: typeof body.expectedRevision === "number" ? body.expectedRevision : undefined,
    scope,
    projectId: typeof body.projectId === "string" ? body.projectId : null,
    confirmPersonal: body.confirmPersonal === true,
    via,
    patch: body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
      ? (body.patch as Parameters<typeof activateProcedure>[1]["patch"])
      : undefined,
  });
  if (!result.ok) {
    return c.json({ error: result.error, issues: result.issues }, result.status);
  }
  return c.json({ procedure: result.procedure });
});

learningRoutes.post("/learning/procedures/:id/lifecycle", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const action = body.action;
  if (
    action !== "disable" &&
    action !== "archive" &&
    action !== "lock" &&
    action !== "unlock" &&
    action !== "delete"
  ) {
    return c.json({ error: "Choose disable, archive, lock, unlock, or delete." }, 400);
  }
  const res = updateProcedureLifecycle(uid, c.req.param("id"), action);
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json({ ok: true });
});

learningRoutes.post("/learning/procedures/:id/stop-using", async (c) => {
  const body = (await optionalJsonObject(c)) ?? {};
  const id = c.req.param("id");
  const disable = body.disable === true;
  if (disable) {
    const res = updateProcedureLifecycle(uid, id, "disable");
    if (!res.ok) return c.json({ error: res.error }, res.status);
  }
  return c.json({ ok: true, disabled: disable });
});

learningRoutes.get("/learning/procedures/:id/export", (c) => {
  const id = c.req.param("id");
  const versions = (user(uid).learning?.procedures ?? []).filter((p) => p.id === id);
  if (!versions.length) return c.json({ error: "Learned workflow was not found." }, 404);
  const requested = c.req.query("version");
  const target = requested
    ? versions.find((p) => p.version === Number(requested))
    : versions.reduce((a, b) => (b.version > a.version ? b : a));
  if (!target) return c.json({ error: "Requested workflow version was not found." }, 404);
  return c.json(exportLearnedProcedure(target));
});

learningRoutes.post("/learning/procedures/import", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const scope: LearnedProcedureScope = body.scope === "project" ? "project" : "personal";
  const projectId = scope === "project" && typeof body.projectId === "string" ? body.projectId : null;
  const res = importInactiveLearnedProcedure(uid, body.data, scope, projectId);
  if (!res.ok) return c.json({ error: res.error, issues: res.issues }, res.status);
  return c.json({ procedure: res.procedure }, 201);
});
