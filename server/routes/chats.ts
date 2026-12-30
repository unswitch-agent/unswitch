import { isModelConsent } from "../../shared/model-consent.ts";
import { isAccountChanges } from "../../shared/account-changes.ts";
import { browserSessionChoice, isBrowserConsent } from "../../shared/browser-navigation.ts";
import { message, translator } from "../../shared/messages.ts";
// Chat CRUD, streaming message triggers, retries, stops, and approval decisions.

import { Hono } from "hono";
import { THINKING_EFFORTS, WEB_PERMISSION_KINDS, type Chat, type DecisionBody, type SendMessageBody } from "../../shared/types.ts";
import { notifyPluginsChatDeleted } from "../core/plugins.ts";
import { knownModel } from "../core/providers.ts";
import { isRecord } from "../../shared/record.ts";
import { redirectRun, reserveDecision, retry, sendMessage, stopRun } from "../engine/run.ts";
import { liveDesktopController } from "../desktop/live-stream.ts";
import { liveChatReserved } from "../desktop/live-eligibility.ts";
import { setVoiceDesktopHold } from "../desktop/voice-hold.ts";
import { deleteArchivedChat } from "../engine/context-archive.ts";
import { reviewToday } from "../today/runner.ts";
import { forgetTodayChat } from "../today/store.ts";
import { readSkillStart } from "../../shared/saved-skills.ts";
import { skillToRun, unlinkSkills } from "../saved-skills/store.ts";
import { draftScheduleFromChat, ScheduleDraftError } from "../schedules/draft.ts";
import { resolveRequestOrigin, verifiedSessionId, commitSignedBrokerAction, discardSignedBrokerAction, SignedActionExpired } from "../security/gate.ts";
import { emit, findChat, flush, LOCAL_USER, newId, save, touchChat, user } from "../store/db.ts";
import { onlyReadsChats } from "../store/chat-logs.ts";
import { readChatAbout } from "../../shared/chat-about.ts";
import { readScreenSight } from "../../shared/screen.ts";
import { pageContext } from "../pages/context.ts";
import { oneOf, optionalJsonObject, parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
const MAX_BATCH_IDS = 500;

function parseIdList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > MAX_BATCH_IDS) return null;
  }
  return out.length > 0 ? out : null;
}

export const chatRoutes = new Hono();

chatRoutes.post("/chats/batch-delete", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const ids = parseIdList(raw.ids);
  if (!ids) return c.json({ error: "Select between 1 and 500 chats to delete." }, 400);

  const state = user(uid);
  const idSet = new Set(ids);
  for (const id of ids) stopRun(id);

  const { chats, messages, transcripts, disclosureEvidence } = state;
  const prior = new Map(
    ids.map((id) => [
      id,
      {
        messages: messages[id],
        transcript: transcripts[id],
        evidence: disclosureEvidence?.[id],
      },
    ]),
  );

  try {
    for (const id of ids) deleteArchivedChat(id);
    state.chats = chats.filter((chat) => !idSet.has(chat.id));
    for (const id of ids) {
      delete messages[id];
      delete transcripts[id];
      if (disclosureEvidence) delete disclosureEvidence[id];
    }
    flush();
  } catch {
    state.chats = chats;
    for (const [id, entry] of prior) {
      if (entry.messages) messages[id] = entry.messages;
      if (entry.transcript) transcripts[id] = entry.transcript;
      if (entry.evidence && disclosureEvidence) disclosureEvidence[id] = entry.evidence;
    }
    return c.json({ error: "Could not finish deleting these chats. Check disk access and try again." }, 500);
  }

  for (const id of ids) {
    forgetTodayChat(uid, id);
    unlinkSkills(uid, id);
    emit(uid, { type: "chat.removed", chatId: id });
  }

  let pluginCleanupFailed = false;
  for (const id of ids) {
    const cleaned = await notifyPluginsChatDeleted(id);
    if (!cleaned) pluginCleanupFailed = true;
  }
  return c.json(pluginCleanupFailed ? { ok: true, deletedIds: ids, pluginCleanupFailed: true } : { ok: true, deletedIds: ids });
});

chatRoutes.post("/chats/batch-move", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const ids = parseIdList(raw.ids);
  if (!ids) return c.json({ error: "Select between 1 and 500 chats to move." }, 400);

  const state = user(uid);
  const rawProjectId = raw.projectId;
  if (rawProjectId !== null && rawProjectId !== undefined && typeof rawProjectId !== "string") {
    return c.json({ error: "Invalid project selection." }, 400);
  }
  const nextProjectId = rawProjectId ?? null;
  if (nextProjectId !== null && !state.projects.some((p) => p.id === nextProjectId)) {
    return c.json({ error: "That project no longer exists." }, 400);
  }

  const movable: Chat[] = [];
  const missingIds: string[] = [];
  const todayBlockedIds: string[] = [];
  for (const id of ids) {
    const chat = findChat(state, id);
    if (!chat) {
      missingIds.push(id);
      continue;
    }
    if (chat.todayRunId) {
      todayBlockedIds.push(id);
      continue;
    }
    movable.push(chat);
  }

  if (movable.length === 0) {
    if (todayBlockedIds.length > 0) {
      return c.json({ error: translator(state.settings.locale)("today.review") }, 409);
    }
    return c.json({ error: "Those chats no longer exist." }, 404);
  }

  const movedChats: Chat[] = [];
  let changedAny = false;
  for (const chat of movable) {
    if (chat.projectId !== nextProjectId) {
      stopRun(chat.id);
      touchChat(uid, chat, { projectId: nextProjectId, pinned: false }, { deferSave: true });
      changedAny = true;
    }
    movedChats.push(chat);
  }

  if (changedAny && nextProjectId !== null) {
    const targetProject = state.projects.find((p) => p.id === nextProjectId);
    if (targetProject) {
      targetProject.updatedAt = Date.now();
      emit(uid, { type: "projects", projects: state.projects });
    }
  }
  if (changedAny) save();

  return c.json({
    chats: movedChats,
    skippedIds: [...missingIds, ...todayBlockedIds],
  });
});

chatRoutes.post("/chats", async (c) => {
  const body = await optionalJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const projectId = typeof body.projectId === "string" ? body.projectId : null;
  const state = user(uid);
  if (body.projectId != null && !state.projects.some(p => p.id === body.projectId)) {
    return c.json({ error: "That project no longer exists." }, 400);
  }
  const now = Date.now();
  const chat: Chat = {
    id: newId("chat"),
    privateSources: [],
    title: "New chat",
    projectId,
    createdAt: now,
    updatedAt: now,
    model: null,
    thinkingEffort: null,
    pinned: false,
    memoryPaused: body.temporary === true ? true : false,
    ...(body.temporary === true ? { temporary: true } : {}),
    running: false,
    waiting: null,
    preview: "",
  };
  state.chats.unshift(chat);
  state.messages[chat.id] = [];
  state.transcripts[chat.id] = [];
  emit(uid, { type: "chat.upsert", chat });
  save();
  return c.json(chat);
});

chatRoutes.get("/chats/:id", (c) => {
  const state = user(uid);
  const chat = findChat(state, c.req.param("id"));
  if (!chat) return c.json({ error: "That chat no longer exists." }, 404);
  return c.json({ chat, messages: onlyReadsChats(() => state.messages[chat.id]) ?? [] });
});

chatRoutes.patch("/chats/:id", async (c) => {
  const state = user(uid);
  const chat = findChat(state, c.req.param("id"));
  if (!chat) return c.json({ error: "That chat no longer exists." }, 404);
  if (chat.todayRunId) return c.json({ error: translator(state.settings.locale)("today.review") }, 409);
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = raw as Partial<Pick<Chat, "title" | "projectId" | "model" | "pinnedRoute" | "thinkingEffort" | "pinned" | "memoryPaused">>;
  const patch: Partial<Chat> = {};
  if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim().slice(0, 80);
  if ("projectId" in body) {
    if (body.projectId != null && !state.projects.some(p => p.id === body.projectId)) return c.json({ error: "That project no longer exists." }, 400);
    const nextProjectId = body.projectId ?? null;
    patch.projectId = nextProjectId;
    // Pins are scoped to either a project or the main list — clear pin when moving across scopes unless explicitly set.
    if (nextProjectId !== chat.projectId && typeof body.pinned !== "boolean") {
      patch.pinned = false;
    }
  }
  if ("model" in body) {
    const model = body.model === null ? null : knownModel(body.model);
    if (model === undefined) return c.json({ error: "That model is not one this app offers." }, 400);
    patch.model = model;
    patch.pinnedRoute = null;
  }
  if ("pinnedRoute" in body) {
    const pinnedRoute = body.pinnedRoute === null ? null : knownModel(body.pinnedRoute);
    if (pinnedRoute === undefined) return c.json({ error: "That model is not one this app offers." }, 400);
    patch.pinnedRoute = pinnedRoute;
    if (pinnedRoute) patch.model = pinnedRoute;
  }
  if ("thinkingEffort" in body) {
    if (body.thinkingEffort === null) {
      patch.thinkingEffort = null;
    } else {
      const effort = oneOf(body.thinkingEffort, THINKING_EFFORTS);
      if (!effort) return c.json({ error: "Choose off, low, medium, high, or max for thinking effort." }, 400);
      patch.thinkingEffort = effort;
    }
  }
  if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
  if (typeof body.memoryPaused === "boolean") patch.memoryPaused = body.memoryPaused;
  const movedProject = patch.projectId !== undefined && patch.projectId !== chat.projectId;
  let updatedTargetProject = false;
  if ("pinnedRoute" in patch && chat.running) stopRun(chat.id);
  if (movedProject) {
    stopRun(chat.id);
    if (patch.projectId) {
      const targetProject = state.projects.find((p) => p.id === patch.projectId);
      if (targetProject) {
        targetProject.updatedAt = Date.now();
        updatedTargetProject = true;
      }
    }
  }
  touchChat(uid, chat, patch);
  if (updatedTargetProject) emit(uid, { type: "projects", projects: state.projects });
  return c.json(chat);
});

chatRoutes.delete("/chats/:id", async (c) => {
  const state = user(uid);
  const id = c.req.param("id");
  // Remove chat state synchronously before any awaited cleanup so concurrent requests cannot race on a deleted chat.
  stopRun(id);
  const { chats, messages, transcripts, disclosureEvidence } = state;
  const prior = { messages: messages[id], transcript: transcripts[id], evidence: disclosureEvidence?.[id] };
  try {
    deleteArchivedChat(id);
    state.chats = chats.filter((chat) => chat.id !== id);
    delete messages[id];
    delete transcripts[id];
    if (disclosureEvidence) delete disclosureEvidence[id];
    flush();
  } catch {
    // Restore the live record so deletion can be retried. Archive deletion is idempotent.
    state.chats = chats;
    if (prior.messages) messages[id] = prior.messages;
    if (prior.transcript) transcripts[id] = prior.transcript;
    if (prior.evidence && disclosureEvidence) disclosureEvidence[id] = prior.evidence;
    return c.json({ error: "Could not finish deleting this chat. Check disk access and try again." }, 500);
  }
  forgetTodayChat(uid, id);
  unlinkSkills(uid, id);
  emit(uid, { type: "chat.removed", chatId: id });
  const cleaned = await notifyPluginsChatDeleted(id);
  return c.json(cleaned ? { ok: true } : { ok: true, pluginCleanupFailed: true });
});

chatRoutes.post("/chats/:id/messages", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw) return c.json({ error: "Expected a JSON object body." }, 400);
  const text = typeof raw.text === "string" ? raw.text : "";
  if (raw.text !== undefined && typeof raw.text !== "string") {
    return c.json({ error: "Message text must be a string." }, 400);
  }
  if (raw.attachments !== undefined && !Array.isArray(raw.attachments)) {
    return c.json({ error: "Attachments must be an array." }, 400);
  }
  if (raw.viaVoice !== undefined && typeof raw.viaVoice !== "boolean") {
    return c.json({ error: "viaVoice must be a boolean." }, 400);
  }
  const body: SendMessageBody = {
    text,
    ...(Array.isArray(raw.attachments) ? { attachments: raw.attachments as SendMessageBody["attachments"] } : {}),
    ...(typeof raw.viaVoice === "boolean" ? { viaVoice: raw.viaVoice } : {}),
    ...(isRecord(raw.dock) && typeof raw.dock.dockId === "string"
      ? { dock: { dockId: raw.dock.dockId, ...(typeof raw.dock.panelId === "string" ? { panelId: raw.dock.panelId } : {}) } } : {}),
    ...(raw.card === undefined ? {} : { card: String(raw.card) }),
  };
  const screen = body.viaVoice ? readScreenSight(raw.screen) : undefined;
  if (screen) body.screen = screen;
  const about = readChatAbout(raw.about);
  if (raw.about !== undefined && !about) return c.json({ error: "That page can't be sent along." }, 400);
  const start = readSkillStart(raw.skill), skill = start && skillToRun(user(uid), start);
  if (raw.skill !== undefined && !skill) return c.json({ error: message(user(uid).settings.locale, "skill.changed") }, 409);
  await commitSignedBrokerAction(c);
  const page = about && await pageContext(uid, about);
  const result = sendMessage(uid, c.req.param("id"), body, { ...(page ? { page } : {}), ...(skill ? { skill } : {}) });
  if (!result.ok) return c.json({ error: result.error }, result.status as 400);
  return c.json({ ok: true }, 202);
});

chatRoutes.post("/chats/:id/retry", async (c) => {
  const id = c.req.param("id");
  // A Today run is repeated in a new chat, where any permission card can be answered.
  const runs = user(uid).today?.runs;
  const run = runs?.find(item => item.chatId === id && (item.status === "needs-approval" || item.status === "error"));
  if (run) {
    if (runs?.some(item => item.status === "running")) return c.json({ error: message(user(uid).settings.locale, "today.busy") }, 409);
    try {
      return c.json({ ok: true, chatId: reviewToday(uid, run.goalId, id) }, 202);
    } catch {
      return c.json({ error: message(user(uid).settings.locale, "today.reviewGone") }, 409);
    }
  }
  const { about, skill: picked } = user(uid).messages[id]?.findLast(item => item.role === "user") ?? {};
  const page = about && await pageContext(uid, about), skill = picked && skillToRun(user(uid), picked);
  if (picked && !skill) return c.json({ error: message(user(uid).settings.locale, "skill.changed") }, 409);
  const result = retry(uid, id, { ...(page ? { page } : {}), ...(skill ? { skill } : {}) });
  if (!result.ok) return c.json({ error: result.error }, result.status as 400);
  return c.json({ ok: true }, 202);
});

chatRoutes.post("/chats/:id/stop", (c) => {
  const id = c.req.param("id");
  void setVoiceDesktopHold(id, false, { cancelActive: true });
  return c.json({ ok: stopRun(id) });
});

chatRoutes.post("/chats/:id/voice-hold", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.held !== "boolean") {
    return c.json({ error: "Expected a JSON body with boolean `held`." }, 400);
  }
  const id = c.req.param("id");
  const state = user(uid);
  if (!findChat(state, id)) return c.json({ error: "That chat no longer exists." }, 404);
  // Live holds use the owner-bound session and media generation on /live-desktop/hold.
  if (liveChatReserved(id)) return c.json({ error: "Use Live Desktop controls while this session is active." }, 409);
  const res = await setVoiceDesktopHold(id, raw.held, { cancelActive: raw.cancelActive === true });
  return c.json({ ok: true, held: res.held });
});

chatRoutes.post("/chats/:id/voice-redirect", async (c) => {
  const raw = await parseJsonObject(c);
  if (!raw || typeof raw.text !== "string") {
    return c.json({ error: "Expected a JSON body with string `text`." }, 400);
  }
  const result = await redirectRun(uid, c.req.param("id"), raw.text, {
    viaVoice: raw.viaVoice === true,
  });
  if (!result.ok) return c.json({ error: result.error }, result.status as 400);
  return c.json({ ok: true, mode: result.mode, completedSteps: result.completedSteps }, 202);
});

chatRoutes.post("/chats/:id/schedule-draft", async (c) => {
  try {
    const draft = await draftScheduleFromChat(uid, c.req.param("id"), c.req.raw.signal);
    return c.json(draft);
  } catch (err) {
    if (err instanceof ScheduleDraftError) return c.json({ error: err.message }, err.status);
    throw err;
  }
});

const VALID_DECISIONS = ["approve", "deny", "connected", "dismiss"] as const;
const VALID_DECISION_VIA = ["voice", "click"] as const;

chatRoutes.post("/chats/:id/decisions", async (c) => {
  const preWebError = c.get("webPolicyError");
  if (preWebError) return c.json({ error: preWebError }, 400);
  const raw = await parseJsonObject(c);
  if (!raw) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Expected a JSON object body." }, 400);
  }
  const liveChatId = c.req.param("id");
  if (liveDesktopController.hasSession(liveChatId) && (resolveRequestOrigin(c).isHttps ||
      !liveDesktopController.ownsSession(liveChatId, verifiedSessionId(c), raw.liveOwner))) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Review this request in the tab that started Live Desktop." }, 403);
  }
  const partId = typeof raw.partId === "string" ? raw.partId.trim() : "";
  const decision = oneOf(raw.decision, VALID_DECISIONS);
  if (!partId || !decision) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid decision request." }, 400);
  }
  const webPermissionKind = oneOf(raw.webPermissionKind, WEB_PERMISSION_KINDS);
  if (raw.webPermissionKind !== undefined && !webPermissionKind) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid web permission." }, 400);
  }
  const via = oneOf(raw.via, VALID_DECISION_VIA);
  if (raw.via !== undefined && !via) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid decision source." }, 400);
  }
  if (via === "voice" && (raw.always === true || webPermissionKind !== undefined)) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Spoken consent cannot save a permanent permission." }, 400);
  }
  if ((raw.always === true || webPermissionKind !== undefined) && via !== "click") {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Saving a permanent permission requires clicking on screen." }, 400);
  }
  const displayedHash = typeof raw.displayedHash === "string" && /^[a-f0-9]{64}$/i.test(raw.displayedHash) ? raw.displayedHash.toLowerCase() : undefined;
  const browserSession = browserSessionChoice(raw.browserSession);
  if ((raw.browserChatTyping !== undefined && (raw.browserChatTyping !== true || via !== "click" || decision !== "approve")) ||
      (raw.desktopSession !== undefined && (raw.desktopSession !== true || via !== "click" || decision !== "approve")) ||
      (raw.browserSession !== undefined && (!browserSession || via !== "click" || decision !== "approve")) ||
      (raw.rememberBrowserResources !== undefined && (raw.rememberBrowserResources !== true || !browserSession?.resources))) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Choose session permissions on the approval card." }, 400);
  }
  if (raw.modelConsent !== undefined && !isModelConsent(raw.modelConsent)) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid model permission." }, 400);
  }
  if (raw.browserConsent !== undefined && !isBrowserConsent(raw.browserConsent)) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid site permission." }, 400);
  }
  if (raw.changeAccess !== undefined && !isAccountChanges(raw.changeAccess)) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "Invalid change permission." }, 400);
  }
  const body: DecisionBody = {
    ...(raw.browserConsent !== undefined ? { browserConsent: raw.browserConsent } : {}),
    ...(raw.changeAccess !== undefined ? { changeAccess: raw.changeAccess } : {}),
    ...(raw.modelConsent !== undefined ? { modelConsent: raw.modelConsent } : {}),
    ...(raw.browserChatTyping === true ? { browserChatTyping: true } : {}),
    ...(raw.desktopSession === true ? { desktopSession: true } : {}),
    ...(browserSession ? { browserSession } : {}),
    ...(raw.rememberBrowserResources === true ? { rememberBrowserResources: true } : {}),
    ...(webPermissionKind ? { webPermissionKind } : {}),
    ...(displayedHash ? { displayedHash } : {}),
    partId,
    decision,
    ...(typeof raw.always === "boolean" ? { always: raw.always } : {}),
    ...(via ? { via } : {}),
  };
  const chatId = c.req.param("id");
  const reservation = reserveDecision(chatId, body);
  if (!reservation) {
    await discardSignedBrokerAction(c);
    return c.json({ error: "This request is no longer waiting for an answer." }, 409);
  }
  try {
    await commitSignedBrokerAction(c, true);
    const webError = c.get("webPolicyError");
    if (webError) {
      reservation.release();
      return c.json({ error: webError }, 400);
    }
    const ok = reservation.commit();
    if (!ok) return c.json({ error: "This request is no longer waiting for an answer." }, 409);
    return c.json({ ok: true });
  } catch (err) {
    reservation.release();
    if (err instanceof SignedActionExpired) return c.json({ error: err.message }, 409);
    throw err;
  }
});
