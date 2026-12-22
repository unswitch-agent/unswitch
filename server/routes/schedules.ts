// Scheduled Tasks HTTP API routes (/api/schedules).

import { Hono } from "hono";
import { message } from "../../shared/messages.ts";
import type { ReadReceipt } from "../../shared/dispatch-permissions.ts";
import { saveSchedulePermission } from "../schedules/consent.ts";
import { commitSignedBrokerAction, discardSignedBrokerAction } from "../security/gate.ts";
import { PermissionSaveError } from "../store/permission-commit.ts";
import type { ModelRef, ScheduledTaskInput } from "../../shared/types.ts";
import { findChat, LOCAL_USER, user } from "../store/db.ts";
import { runScheduledTaskNow } from "../schedules/runner.ts";
import { createSchedule, deleteSchedule, updateSchedule } from "../schedules/store.ts";
import { stopOccurrencesForDefinition } from "../jobs/store.ts";
import { parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;

export const scheduleRoutes = new Hono<{ Variables: { readReceipt?: ReadReceipt } }>();

scheduleRoutes.post("/schedules", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  if (body.projectId != null && typeof body.projectId !== "string") return c.json({ error: "Choose an existing project." }, 400);
  let origin:
    | { createdBy?: "user" | "assistant"; privateContext?: boolean; chatId?: string; externalUntrustedRead?: boolean }
    | undefined;
  if (body.sourceChatId !== undefined && body.sourceChatId !== null) {
    if (typeof body.sourceChatId !== "string" || !body.sourceChatId.trim()) {
      return c.json({ error: "Invalid source chat." }, 400);
    }
    const sourceChat = findChat(user(uid), body.sourceChatId);
    if (!sourceChat) return c.json({ error: "The source chat no longer exists." }, 404);
    origin = {
      createdBy: "user",
      chatId: sourceChat.id,
      privateContext: Boolean(sourceChat.privateSources?.length),
      externalUntrustedRead: sourceChat.untrustedContentRead === true,
    };
  }
  try {
    const task = createSchedule(uid, {
      name: typeof body.name === "string" ? body.name : "",
      prompt: typeof body.prompt === "string" ? body.prompt : "",
      model: (body.model ?? null) as ModelRef | null,
      projectId: typeof body.projectId === "string" ? body.projectId : null,
      ...("timeoutMinutes" in body ? { timeoutMinutes: body.timeoutMinutes as number | null } : {}),
      schedule: body.schedule as ScheduledTaskInput["schedule"],
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    }, undefined, origin);
    return c.json(task, 201);
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

scheduleRoutes.patch("/schedules/:id", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  if (body.projectId != null && typeof body.projectId !== "string") return c.json({ error: "Choose an existing project." }, 400);
  const patch: Partial<ScheduledTaskInput> = {};
  if (typeof body.name === "string") patch.name = body.name;
  if (typeof body.prompt === "string") patch.prompt = body.prompt;
  if ("model" in body) patch.model = (body.model ?? null) as ModelRef | null;
  if ("projectId" in body) patch.projectId = typeof body.projectId === "string" ? body.projectId : null;
  if ("timeoutMinutes" in body) patch.timeoutMinutes = body.timeoutMinutes as number | null;
  if ("schedule" in body) patch.schedule = body.schedule as ScheduledTaskInput["schedule"];
  if (typeof body.enabled === "boolean") patch.enabled = body.enabled;

  try {
    const task = updateSchedule(uid, c.req.param("id"), patch, Date.now(), "signed-form");
    return c.json(task);
  } catch (err) {
    const msg = plainError(err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

scheduleRoutes.delete("/schedules/:id", (c) => {
  const id = c.req.param("id");
  const ok = deleteSchedule(uid, id);
  if (!ok) return c.json({ error: "That scheduled task was not found." }, 404);
  if (c.req.query("stopActive") === "true") {
    stopOccurrencesForDefinition(uid, `job_sched_${id}`);
  }
  return c.json({ ok: true });
});

scheduleRoutes.post("/schedules/:id/permission", async c => {
  const body = await parseJsonObject(c);
  const { chatId, permissionId, via, ...evidence } = body ?? {};
  if (via !== "click" || typeof chatId !== "string" || typeof permissionId !== "string" ||
      Object.keys(evidence).some(k => !["refused", "readAccess", "changeAccess", "budgetRead"].includes(k))) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Select a permission on the current scheduled task." }, 400);
  }
  const locale = user(uid).settings.locale;
  try {
    const commitVault = async () => {
      await commitSignedBrokerAction(c, true);
      return c.get("readReceipt");
    };
    if (await saveSchedulePermission(uid, { taskId: c.req.param("id"), chatId, permissionId, evidence, commitVault })) return c.json({ ok: true });
  } catch (error) {
    if (error instanceof PermissionSaveError) return c.json({ error: message(locale, "approval.saveFailed") }, 500);
    // An identity or scope that can no longer be verified needs fresh review.
  } finally {
    await discardSignedBrokerAction(c);
  }
  return c.json({ error: message(locale, "approval.invalidConfirmation") }, 409);
});

scheduleRoutes.post("/schedules/:id/run", (c) => {
  try {
    const result = runScheduledTaskNow(uid, c.req.param("id"), { manual: true });
    return c.json(result);
  } catch (err) {
    const msg = plainError(err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 409);
  }
});
