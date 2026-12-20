// Durable jobs HTTP API routes (Phase 2: D4).
// All bodies validated via `parseJsonObject` / `optionalJsonObject`.
// `/jobs/:id/decision` explicitly validates `via` ("click" | "voice").

import { reviewLocally } from "../jobs/draft-specialist.ts";
import { recoverDelivery } from "../jobs/delivery.ts";
import { queuePrivateDraft } from "../jobs/private-draft.ts";
import { tickJobs } from "../jobs/runner.ts";
import { Hono } from "hono";
import { answerJobQuestion, controlJobOccurrence, decideJobReview, markJobReviewDisplayed } from "../jobs/reviews.ts";
import { getJobDetail, getJobsView, withJobsLock } from "../jobs/store.ts";
import { LOCAL_USER } from "../store/db.ts";
import { optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
export const jobRoutes = new Hono();

jobRoutes.post("/jobs/private-draft", async c => {
  const body = await parseJsonObject(c);
  if (typeof body?.chatId !== "string" || typeof body.messageId !== "string") {
    return c.json({error:"Select a completed draft."},400);
  }
  const occ = queuePrivateDraft(uid,body.chatId,body.messageId);
  if (!occ) return c.json({error:"Select a finished weekly draft of at most 16,000 characters."},409);
  await tickJobs(uid);
  return c.json({runId:occ.runId});
});

jobRoutes.get("/jobs", (c) => {
  return c.json(getJobsView(uid));
});

jobRoutes.get("/jobs/:id", (c) => {
  const detail = getJobDetail(uid, c.req.param("id"));
  if (!detail) return c.json({ error: "Job occurrence was not found." }, 404);
  return c.json(detail);
});

jobRoutes.post("/jobs/:id/answer", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : NaN;
  const questionId = typeof body.questionId === "string" ? body.questionId : "";
  const answer = typeof body.answer === "string" ? body.answer : "";
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!Number.isInteger(expectedRevision) || !questionId || !requestId) {
    return c.json({ error: "Provide expectedRevision, questionId, answer, and requestId." }, 400);
  }
  const runId = c.req.param("id");
  const result = await withJobsLock(uid, () =>
    answerJobQuestion(uid, runId, { expectedRevision, questionId, answer, requestId }),
  );
  return c.json(result.body, result.status as 200);
});

jobRoutes.post("/jobs/:id/decision", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const via = body.via === "click" || body.via === "voice" ? body.via : null;
  if (!via) {
    return c.json({ error: "Explicit decision channel (via: click or voice) is required." }, 400);
  }
  const choice = body.choice;
  if (choice !== "approve" && choice !== "edit" && choice !== "decline" && choice !== "cancel-job") {
    return c.json({ error: "Choose approve, edit, decline, or cancel-job." }, 400);
  }
  const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : NaN;
  const reviewId = typeof body.reviewId === "string" ? body.reviewId : "";
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!Number.isInteger(expectedRevision) || !reviewId || !requestId) {
    return c.json({ error: "Provide expectedRevision, reviewId, choice, via, and requestId." }, 400);
  }
  const runId = c.req.param("id");
  const result = await withJobsLock(uid, () =>
    decideJobReview(uid, runId, {
      expectedRevision,
      reviewId,
      choice,
      via,
      channel: typeof body.channel === "string" ? body.channel : undefined,
      requestId,
      editedContent: typeof body.editedContent === "string" ? body.editedContent : undefined,
      recordedAt: typeof body.recordedAt === "number" ? body.recordedAt : undefined,
    }),
  );
  if (result.status === 200 && choice === "approve") await tickJobs(uid);
  return c.json(result.body, result.status as 200);
});

jobRoutes.post("/jobs/:id/control", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const action = body.action;
  if (action !== "pause" && action !== "resume" && action !== "cancel" && action !== "reconcile") {
    return c.json({ error: "Choose pause, resume, cancel, or reconcile." }, 400);
  }
  const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : NaN;
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!Number.isInteger(expectedRevision) || !requestId) {
    return c.json({ error: "Provide expectedRevision, action, and requestId." }, 400);
  }
  const runId = c.req.param("id");
  const result = await withJobsLock(uid, async () => {
    const response = controlJobOccurrence(uid, runId, { expectedRevision, action, requestId });
    if (response.status === 200 && action === "reconcile") {
      await recoverDelivery(uid, runId);
      const detail = getJobDetail(uid, runId);
      if (detail) return { ...response, body: { ...response.body, state: detail.occurrence.state,
        revision: detail.occurrence.revision, pendingEffects: detail.effects
          .filter(e => e.state === "pending" || e.state === "uncertain").map(e => e.effectId) } };
    }
    return response;
  });
  return c.json(result.body, result.status as 200);
});

jobRoutes.post("/jobs/:id/reviews/:reviewId/local", async c => {
  const result = await reviewLocally(uid, c.req.param("id"), c.req.param("reviewId"), c.req.raw.signal);
  return result ? c.json(result) : c.json({error:"Local review unavailable."},409);
});

jobRoutes.post("/jobs/:id/reviews/:reviewId/displayed", async (c) => {
  await optionalJsonObject(c);
  const ok = markJobReviewDisplayed(uid, c.req.param("id"), c.req.param("reviewId"));
  if (!ok) return c.json({ error: "Pending review was not found." }, 404);
  return c.json({ ok: true });
});
