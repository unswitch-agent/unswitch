import { commitPermission } from "../store/permission-commit.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { matchingPrivateTokens } from "../disclosure/precheck.ts";
import { extractUrlsFromText } from "../security/prompt-urls.ts";
// Persistent Scheduled Tasks CRUD store (pure state & validation, no engine dependency).

import {
  MAX_SCHEDULE_TIMEOUT_MINUTES,
  MIN_SCHEDULE_TIMEOUT_MINUTES,
  type ModelRef,
  type ScheduledTask,
  type ScheduledTaskInput,
} from "../../shared/types.ts";
import { knownModel } from "../core/providers.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { emit, newId, save, user } from "../store/db.ts";
import { computeNextRun, normalizeScheduleSpec } from "./cron.ts";

const MAX_TASKS = 100;

export function publishSchedules(userId: string): ScheduledTask[] {
  const list = user(userId).schedules;
  save();
  return notifySchedules(userId, list);
}

function notifySchedules(userId: string, list = user(userId).schedules) {
  emit(userId, { type: "schedules", schedules: list.map((t) => ({ ...t })) });
  return list;
}

export function prepareScheduleName(raw: unknown): { name: string; truncated: boolean } {
  const normalized = String(raw ?? "").replace(/\s+/g, " ").trim();
  return { name: normalized.slice(0, 80), truncated: normalized.length > 80 };
}

export function prepareSchedulePrompt(raw: unknown): { prompt: string; truncated: boolean; approvedUrls: string[] } {
  const normalized = String(raw ?? "").trim();
  const prompt = normalized.slice(0, 8000);
  return { prompt, truncated: normalized.length > 8000, approvedUrls: extractUrlsFromText(prompt) };
}

function cleanName(raw: unknown): string {
  const { name } = prepareScheduleName(raw);
  if (!name) throw new Error("Give the scheduled task a name.");
  return name;
}

function cleanModel(raw: unknown): ModelRef | null {
  if (raw === null || raw === undefined) return null;
  const known = knownModel(raw);
  if (!known) throw new Error("That model is not available. Choose one from the list or use your default model.");
  return known;
}

function cleanProject(userId: string, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && user(userId).projects.some(p => p.id === raw)) return raw;
  throw new Error("That project no longer exists.");
}

function cleanTimeoutMinutes(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < MIN_SCHEDULE_TIMEOUT_MINUTES || n > MAX_SCHEDULE_TIMEOUT_MINUTES) {
    throw new Error(`Timeout must be a whole number between ${MIN_SCHEDULE_TIMEOUT_MINUTES} and ${MAX_SCHEDULE_TIMEOUT_MINUTES} minutes.`);
  }
  return n;
}

export function scheduleProvenance(state: ReturnType<typeof user>, task: ScheduledTask) {
  const saved = state.scheduleEvidence?.[task.id];
  return { ...saved, incomplete: saved ? saved.incomplete : task.createdBy !== "user" };
}

export function listSchedules(userId: string): ScheduledTask[] {
  return user(userId).schedules;
}

export function createSchedule(
  userId: string,
  input: ScheduledTaskInput,
  now = Date.now(),
  origin?: { createdBy?: "user" | "assistant"; privateContext?: boolean; chatId?: string; externalUntrustedRead?: boolean },
): ScheduledTask {
  const state = user(userId);
  if (state.schedules.length >= MAX_TASKS) {
    throw new Error(`You can keep up to ${MAX_TASKS} scheduled tasks at once.`);
  }
  const name = cleanName(input.name);
  const prepared = prepareSchedulePrompt(input.prompt);
  if (!prepared.prompt) throw new Error("Describe what the assistant should do when this task runs.");
  const prompt = prepared.prompt;
  const model = cleanModel(input.model);
  const projectId = cleanProject(userId, input.projectId);
  const timeoutMinutes = cleanTimeoutMinutes(input.timeoutMinutes);
  const schedule = normalizeScheduleSpec(input.schedule);
  const enabled = input.enabled !== false;
  const nextRunAt = enabled ? computeNextRun(schedule, now) : null;

  const task: ScheduledTask = {
    id: newId("sch"),
    createdBy: origin?.createdBy ?? "user",
    approvedUrls: prepared.approvedUrls,
    privateContext: origin?.privateContext,
    externalUntrustedRead: origin?.externalUntrustedRead,
    name,
    prompt,
    model,
    projectId,
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
    schedule,
    enabled,
    createdAt: now,
    updatedAt: now,
    nextRunAt,
    lastRunAt: null,
    lastRunStatus: "idle",
    lastRunChatId: null,
    runCount: 0,
  };
  if (origin?.chatId) {
    const chat = state.chats.find(c => c.id === origin.chatId);
    if (chat) {
      const evidence = chatDisclosureEvidence(state, chat, true);
      const sources = chat.privateSources ?? [];
      const metadata = chat.modelMetadataSources ?? [];
      (state.scheduleEvidence ??= {})[task.id] = {
        sources: [...sources], metadata: [...metadata],
        tokens: matchingPrivateTokens([name, prompt], evidence.privateTokens ?? []),
        incomplete: !evidence.allowed(),
      };
    }
  }
  try { commitPermission(state, { schedules: [task, ...state.schedules] }); }
  catch (error) {
    if (state.scheduleEvidence) delete state.scheduleEvidence[task.id];
    throw error;
  }
  notifySchedules(userId);
  return task;
}

export function updateSchedule(
  userId: string,
  id: string,
  patch: Partial<ScheduledTaskInput>,
  now = Date.now(),
): ScheduledTask {
  const state = user(userId);
  const stored = state.schedules.find((t) => t.id === id);
  if (!stored) throw new Error("That scheduled task was not found.");

  const task = { ...stored };
  if (patch.name !== undefined) task.name = cleanName(patch.name);
  if (patch.prompt !== undefined) {
    const prepared = prepareSchedulePrompt(patch.prompt);
    if (!prepared.prompt) throw new Error("Describe what the assistant should do when this task runs.");
    if (prepared.prompt !== task.prompt) {
      task.prompt = prepared.prompt;
      // Editing instructions cannot silently grant access to a new address in an assistant-authored task.
      const addresses = prepared.approvedUrls;
      task.approvedUrls = task.createdBy === "assistant" ? (task.approvedUrls ?? []).filter(url => addresses.includes(url)) : addresses;
    }
  }
  if (patch.model !== undefined) task.model = cleanModel(patch.model);
  if (patch.projectId !== undefined) {
    task.projectId = cleanProject(userId, patch.projectId);
    task.needsProjectSelection = false;
  }
  if (task.needsProjectSelection && patch.enabled) throw new Error("Choose where this task should run first.");
  if (patch.timeoutMinutes !== undefined) {
    task.timeoutMinutes = cleanTimeoutMinutes(patch.timeoutMinutes);
  }
  if (patch.schedule !== undefined) task.schedule = normalizeScheduleSpec(patch.schedule);
  if (typeof patch.enabled === "boolean") task.enabled = patch.enabled;

  task.updatedAt = now;
  task.nextRunAt = task.enabled ? computeNextRun(task.schedule, now) : null;
  const previousUrls = stored.approvedUrls ?? [];
  const nextUrls = task.approvedUrls ?? [];
  const intersectedUrls = previousUrls.filter((url) => nextUrls.includes(url));
  const withdrewDestination = previousUrls.some((url) => !nextUrls.includes(url));
  const fallbackEnabled = stored.enabled && task.enabled && !withdrewDestination;
  if (
    stored.enabled !== task.enabled ||
    stored.prompt !== task.prompt ||
    stored.projectId !== task.projectId ||
    withdrewDestination
  ) {
    invalidatePendingSends(stored);
  }
  commitPermission(stored, task, {
    enabled: fallbackEnabled,
    nextRunAt: fallbackEnabled ? stored.nextRunAt : null,
    approvedUrls: intersectedUrls,
  });
  notifySchedules(userId);
  return stored;
}

const pendingDeletes = new WeakMap<ReturnType<typeof user>, Set<string>>();

export function deleteSchedule(userId: string, id: string): boolean {
  const state = user(userId);
  const removed = state.schedules.find((t) => t.id === id);
  const before = state.schedules.length;
  const remaining = state.schedules.filter((t) => t.id !== id);
  const pending = pendingDeletes.get(state) ?? new Set<string>();
  if (remaining.length === before && !pending.has(id)) return false;
  pendingDeletes.set(state, pending);
  pending.add(id);
  if (removed) invalidatePendingSends(removed);
  const prevEvidence = state.scheduleEvidence?.[id];
  if (state.scheduleEvidence) delete state.scheduleEvidence[id];
  try {
    commitPermission(state, { schedules: remaining }, { schedules: remaining });
    pending.delete(id);
    notifySchedules(userId);
    return true;
  } catch (error) {
    if (prevEvidence) (state.scheduleEvidence ??= {})[id] = prevEvidence;
    throw error;
  }
}
