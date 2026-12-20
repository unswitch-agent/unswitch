import { Hono, type Context } from "hono";
import { translator } from "../../shared/messages.ts";
import type { Chat, TodayItem, TodayView } from "../../shared/types.ts";
import { sendMessage } from "../engine/run.ts";
import { emit, LOCAL_USER as uid, newId, user } from "../store/db.ts";
import { checkNow, reviewToday, stopTodayRuns, tickToday } from "../today/runner.ts";
import { attachEvidence, carryEvidence, changeGoal, createGoal, deleteCompletedToday, deleteEarlierToday, deleteTodayRuns, publishToday, setTodaySettings, todayView } from "../today/store.ts";
import { validateGoal } from "../today/policy.ts";
import { oneOf, parseJsonObject } from "./validation.ts";

export const todayRoutes = new Hono();
const view = (chatId?: string): TodayView => ({ ...todayView(user(uid)), chatId });
todayRoutes.get("/today", c => c.json(view()));

function mutate(apply: (body: Record<string, unknown>, c: Context) => string | undefined) {
  return async (c: Context) => {
    const raw = await parseJsonObject(c);
    const t = translator(user(uid).settings.locale);
    if (!raw) return c.json({ error: t("today.invalid") }, 400);
    if (raw.expectedRevision !== undefined && raw.expectedRevision !== (user(uid).today?.revision ?? 0)) {
      return c.json({ error: t("today.invalid") }, 409);
    }
    try {
      const chatId = apply(raw, c);
      return c.json(view(chatId));
    } catch {
      // Validation and broker errors may include private values. Never echo a failed request.
      return c.json({ error: t("today.invalid") }, 400);
    }
  };
}

todayRoutes.patch("/today/settings", mutate(({ expectedRevision, ...settings }) => {
  setTodaySettings(uid, settings, expectedRevision);
  stopTodayRuns(uid);
  tickToday(uid);
  return undefined;
}));

todayRoutes.post("/today/check", mutate(() => {
  checkNow(uid);
  return undefined;
}));

todayRoutes.post("/today/goals", mutate(({ expectedRevision, ...input }) => {
  if (expectedRevision === undefined) throw new Error("Review settings first.");
  createGoal(uid, validateGoal(input, todayView(user(uid)).settings, Date.now()));
  return undefined;
}));

todayRoutes.post("/today/goals/:id", mutate((body, c) => {
  const id = c.req.param("id");
  const command = oneOf(body.command, ["pause", "cancel", "resume", "steer", "complete", "review"]);
  if (!command || !id) throw new Error("Unknown command.");
  if (command === "review") return reviewToday(uid, id);
  changeGoal(uid, id, command, typeof body.instruction === "string" ? body.instruction : undefined);
  return undefined;
}));

/** Start a separate attended chat, without forwarding run authority, tool receipts or read grants. */
function discuss(item: TodayItem, podcast: boolean) {
  const state = user(uid);
  const now = Date.now();
  const source = state.chats.find(c => c.id === item.chatId && c.projectId === item.projectId);
  if (!source) throw new Error("Missing source.");
  const text = [item.title, item.detail, item.draft].filter(Boolean).join("\n\n");
  const evidence = carryEvidence(state, source.id, text);
  const chat: Chat = {
    id: newId("chat"), projectId: item.projectId, title: item.title.slice(0, 80), createdAt: now, updatedAt: now,
    model: source.model, pinned: false, memoryPaused: source.memoryPaused,
    privateSources: evidence.sources, modelMetadataSources: evidence.metadata, untrustedContentRead: true,
    preview: item.detail.slice(0, 120), running: false, waiting: null,
  };
  state.chats.unshift(chat);
  state.messages[chat.id] = [{ id: newId("msg"), chatId: chat.id, role: "assistant", status: "done", createdAt: now,
    parts: [{ type: "text", id: newId("part"), text }] }];
  attachEvidence(state, chat, evidence);
  emit(uid, { type: "chat.upsert", chat });
  if (podcast) {
    const t = translator(state.settings.locale);
    const result = sendMessage(uid, chat.id, { text: t("today.podcast") }, { approvedUrls: [] });
    if (!result.ok) throw new Error("Unable to start podcast.");
  }
  return chat.id;
}

function parseOptionalIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) return null;
    out.push(entry);
  }
  return out;
}

function batchDelete<T extends object>(apply: (raw: Record<string, unknown>) => T | null) {
  return async (c: Context) => {
    const raw = await parseJsonObject(c);
    const t = translator(user(uid).settings.locale);
    if (!raw) return c.json({ error: t("today.invalid") }, 400);
    if (raw.expectedRevision !== undefined && raw.expectedRevision !== (user(uid).today?.revision ?? 0)) {
      return c.json({ error: t("today.invalid") }, 409);
    }
    try {
      const result = apply(raw);
      if (!result) return c.json({ error: t("today.invalid") }, 400);
      return c.json({ ...view(), ...result });
    } catch {
      return c.json({ error: t("today.invalid") }, 400);
    }
  };
}

todayRoutes.post("/today/completed/batch-delete", batchDelete((raw) => {
  const itemIds = parseOptionalIds(raw.itemIds);
  const goalIds = parseOptionalIds(raw.goalIds);
  if (!itemIds || !goalIds) return null;
  const total = itemIds.length + goalIds.length;
  if (total < 1 || total > 500) return null;
  return deleteCompletedToday(uid, { itemIds, goalIds });
}));

todayRoutes.post("/today/earlier/batch-delete", batchDelete((raw) => {
  const itemIds = parseOptionalIds(raw.itemIds);
  if (!itemIds || itemIds.length < 1 || itemIds.length > 500) return null;
  return deleteEarlierToday(uid, { itemIds });
}));

todayRoutes.post("/today/runs/batch-delete", batchDelete((raw) => {
  const runIds = parseOptionalIds(raw.runIds);
  if (!runIds || runIds.length < 1 || runIds.length > 500) return null;
  return deleteTodayRuns(uid, { runIds });
}));

todayRoutes.post("/today/items/:id", mutate((body, c) => {
  const item = user(uid).today?.items.find(i => i.id === c.req.param("id"));
  if (!item) throw new Error("Missing item.");
  let chatId: string | undefined;
  const now = Date.now();
  switch (body.command) {
    case "read": break;
    case "done": item.status = "done"; break;
    case "dismiss": item.status = "dismissed"; break;
    case "restore": item.status = "open"; delete item.snoozedUntil; break;
    case "snooze":
      if (typeof body.until !== "number" || !Number.isSafeInteger(body.until) || body.until <= now || body.until > 8640000000000000) {
        throw new Error("Invalid time.");
      }
      item.snoozedUntil = body.until;
      break;
    case "discuss": case "podcast": chatId = discuss(item, body.command === "podcast"); break;
    case "review": chatId = reviewToday(uid, item.goalId, item.chatId); break;
    default: throw new Error("Unknown command.");
  }
  item.read = body.command !== "restore";
  item.updatedAt = now;
  publishToday(uid);
  return chatId;
}));
