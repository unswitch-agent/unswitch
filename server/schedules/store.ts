import { commitPermission } from "../store/permission-commit.ts";
import { chatDisclosureEvidence } from "../disclosure/model-transfer.ts";
import { matchingPrivateTokens } from "../disclosure/precheck.ts";
import { extractUrlsFromText } from "../security/prompt-urls.ts";
// Persistent Scheduled Tasks CRUD store (pure state & validation, no engine dependency).

import {
  MAX_SCHEDULE_TIMEOUT_MINUTES,
  MIN_SCHEDULE_TIMEOUT_MINUTES,
  type Chat,
  type ModelRef,
  type ScheduledTask,
  type ScheduledTaskInput,
} from "../../shared/types.ts";
import { deleteArchivedChat } from "../engine/context-archive.ts";
import { knownModel } from "../core/providers.ts";
import { invalidatePendingSends } from "../security/permission-revision.ts";
import { DataTransferError } from "../store/data-transfer-limits.ts";
import { emit, newId, save, saveSoon, user, type UserState } from "../store/db.ts";
import { scrubLogMessage } from "../store/private.ts";
import { computeNextRun, normalizeScheduleSpec, restoreScheduleSpec } from "./cron.ts";

export const MAX_TASKS = 100;

export function publishSchedules(userId: string): ScheduledTask[] {
  const list = user(userId).schedules;
  save();
  return notifySchedules(userId, list);
}

/** Publishes how a run starts and ends. A disk that refuses it now gets it again soon, and never leaves a task "running". */
export function publishRun(userId: string): void {
  try {
    save();
  } catch (err) {
    console.error("[schedules] A run could not be saved:", scrubLogMessage(err));
    saveSoon();
  }
  notifySchedules(userId);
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
  origin?: { createdBy?: "user" | "assistant"; privateContext?: boolean; chatId?: string; externalUntrustedRead?: boolean; plugin?: ScheduledTask["plugin"] },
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
  const schedule = normalizeScheduleSpec(input.schedule, state.settings.locale);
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
    ...(origin?.plugin ? { plugin: origin.plugin } : {}),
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
  review?: "signed-form",
): ScheduledTask {
  const state = user(userId);
  const stored = state.schedules.find((t) => t.id === id);
  if (!stored) throw new Error("That scheduled task was not found.");

  const task = { ...stored };
  if (task.needsImportReview) {
    if (review !== "signed-form" || patch.name === undefined || patch.prompt === undefined || patch.schedule === undefined ||
        patch.projectId === undefined || patch.model === undefined) {
      throw new Error("Review the task, destination and model before saving this imported task.");
    }
    task.needsImportReview = false;
  }
  // Nothing follows the words of such a task, and it has no model or project.
  if (task.plugin) patch = { ...patch, prompt: undefined, model: undefined, projectId: undefined };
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
  if (patch.schedule !== undefined) task.schedule = normalizeScheduleSpec(patch.schedule, state.settings.locale);
  if (typeof patch.enabled === "boolean") task.enabled = patch.enabled;

  const sameTiming = stored.enabled === task.enabled && JSON.stringify(stored.schedule) === JSON.stringify(task.schedule);
  task.updatedAt = now;
  // Editing something else must not postpone a run. A clock time still ahead is worked out again, because the
  // computer may be in another time zone by now.
  const keepsDue = sameTiming && task.enabled && stored.nextRunAt !== null && (stored.nextRunAt <= now || task.schedule.kind === "interval");
  if (!keepsDue) task.nextRunAt = task.enabled ? computeNextRun(task.schedule, now) : null;
  const previousUrls = stored.approvedUrls ?? [];
  const nextUrls = task.approvedUrls ?? [];
  const intersectedUrls = previousUrls.filter((url) => nextUrls.includes(url));
  const withdrewDestination = previousUrls.some((url) => !nextUrls.includes(url));
  const fallbackEnabled = stored.enabled && task.enabled && !withdrewDestination;
  if (
    !sameTiming ||
    stored.prompt !== task.prompt ||
    stored.timeoutMinutes !== task.timeoutMinutes ||
    stored.projectId !== task.projectId ||
    stored.model?.id !== task.model?.id || stored.model?.provider !== task.model?.provider ||
    withdrewDestination
  ) {
    invalidatePendingSends(stored);
    if (task.stoppedFor?.permissionId) task.stoppedFor = { ...task.stoppedFor, permissionId: undefined };
  }
  commitPermission(stored, task, {
    enabled: fallbackEnabled,
    nextRunAt: fallbackEnabled ? stored.nextRunAt : null,
    approvedUrls: intersectedUrls,
  });
  notifySchedules(userId);
  return stored;
}

/** Removes the steps of a plugin's last run, which the next one replaces. The chat stays when the person wrote something there. */
export function forgetLastRun(userId: string, task: ScheduledTask): Chat | undefined {
  const state = user(userId), chat = state.chats.find(item => item.id === task.lastRunChatId && item.scheduledTaskId === task.id);
  if (!task.plugin || !chat || chat.running || state.messages[chat.id]?.some(({ role }) => role === "user")) return undefined;
  try { deleteArchivedChat(chat.id); } catch (error) {
    console.warn("[schedules] The last run could not be removed:", scrubLogMessage(error));
    return undefined;
  }
  state.chats = state.chats.filter(item => item !== chat);
  delete state.messages[chat.id];
  delete state.transcripts[chat.id];
  if (state.disclosureEvidence) delete state.disclosureEvidence[chat.id];
  emit(userId, { type: "chat.removed", chatId: chat.id });
  return chat;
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
    if (removed) forgetLastRun(userId, removed);
    notifySchedules(userId);
    return true;
  } catch (error) {
    if (prevEvidence) (state.scheduleEvidence ??= {})[id] = prevEvidence;
    throw error;
  }
}

const SCHEDULE_ID_RE = /^sch_[a-f0-9]{16}$/;
const VALID_RUN_STATUSES = new Set<ScheduledTask["lastRunStatus"]>(["idle", "ok", "error", "needs-approval"]);

/** Restore has a single durable commit, including all independently prepared collections. What could act by itself arrives turned off. */
type RestoredCollections = Pick<UserState, "projects" | "chats" | "messages" | "transcripts" | "artifacts"
  | "memories" | "memorySuggestions" | "graph">
  & Partial<Pick<UserState, "tiles" | "tileEvidence" | "docks" | "today" | "savedSkills" | "triggers" | "pages" | "personality" | "settings">>;

export function commitImportedData(
  userId: string,
  changes: RestoredCollections,
  rawSchedules: unknown[],
  refs: {
    projectIdMap: ReadonlyMap<string, string>;
    chatIdMap: ReadonlyMap<string, string>;
    validProjectIds: ReadonlySet<string>;
    validChatIds: ReadonlySet<string>;
  },
  now = Date.now(),
) {
  const state = user(userId);
  const existingIds = new Set(state.schedules.map((t) => t.id));
  const existingSignatures = new Set(
    state.schedules.map((t) => `${t.name.toLowerCase()}\0${t.prompt}\0${JSON.stringify(t.schedule)}`),
  );

  const added: ScheduledTask[] = [];
  let skippedSchedules = 0;

  for (const rawItem of rawSchedules) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) throw new DataTransferError("Invalid scheduled task.");
    const rec = rawItem as Record<string, unknown>;

    const oldId = typeof rec.id === "string" ? rec.id : "";
    if (oldId && existingIds.has(oldId)) {
      skippedSchedules++;
      continue;
    }

    const { name, truncated } = prepareScheduleName(rec.name);
    const prepared = prepareSchedulePrompt(rec.prompt);
    if (!name || !prepared.prompt || truncated || prepared.truncated) throw new DataTransferError("Invalid scheduled task name or prompt.");

    let schedule: ScheduledTask["schedule"];
    try {
      schedule = restoreScheduleSpec(rec.schedule);
    } catch {
      throw new DataTransferError("Invalid schedule in archive.");
    }

    const sig = `${name.toLowerCase()}\0${prepared.prompt}\0${JSON.stringify(schedule)}`;
    if (!oldId && existingSignatures.has(sig)) {
      skippedSchedules++;
      continue;
    }

    if (state.schedules.length + added.length >= MAX_TASKS) {
      throw new DataTransferError(`Restoring these tasks would exceed the ${MAX_TASKS}-task limit.`, 413);
    }
    const id = oldId && SCHEDULE_ID_RE.test(oldId) && !existingIds.has(oldId) ? oldId : newId("sch");
    const model = rec.model === null || rec.model === undefined ? null : (knownModel(rec.model) ?? null);

    let timeoutMinutes: number | undefined;
    try {
      timeoutMinutes = cleanTimeoutMinutes(rec.timeoutMinutes);
    } catch {
      timeoutMinutes = undefined;
    }

    const rawProjectId = typeof rec.projectId === "string" && rec.projectId ? rec.projectId : null;
    const mappedProject = rawProjectId ? (refs.projectIdMap.get(rawProjectId) ?? rawProjectId) : null;
    const projectMissing = rawProjectId !== null && (!mappedProject || !refs.validProjectIds.has(mappedProject));
    const projectId = mappedProject && refs.validProjectIds.has(mappedProject) ? mappedProject : null;
    const needsProjectSelection = rec.needsProjectSelection === true || projectMissing;

    const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? Math.round(rec.createdAt)
      : now;
    const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.round(rec.updatedAt)
      : createdAt;
    const lastRunAt = typeof rec.lastRunAt === "number" && Number.isFinite(rec.lastRunAt) && rec.lastRunAt > 0
      ? Math.round(rec.lastRunAt)
      : null;
    const rawLastChat = typeof rec.lastRunChatId === "string" && rec.lastRunChatId ? rec.lastRunChatId : null;
    const mappedLastChat = rawLastChat ? (refs.chatIdMap.get(rawLastChat) ?? rawLastChat) : null;
    const lastRunChatId = mappedLastChat && refs.validChatIds.has(mappedLastChat) ? mappedLastChat : null;
    const rawStatus = rec.lastRunStatus as ScheduledTask["lastRunStatus"];
    const lastRunStatus: ScheduledTask["lastRunStatus"] = VALID_RUN_STATUSES.has(rawStatus) ? rawStatus : "idle";
    const runCount = typeof rec.runCount === "number" && Number.isInteger(rec.runCount) && rec.runCount >= 0
      ? rec.runCount
      : 0;

    const task: ScheduledTask = {
      id,
      // Authorship and prior URL review are not portable between installations.
      createdBy: "assistant",
      approvedUrls: [],
      needsImportReview: true,
      ...(rec.privateContext === true ? { privateContext: true } : {}),
      ...(rec.externalUntrustedRead === true ? { externalUntrustedRead: true } : {}),
      ...(needsProjectSelection ? { needsProjectSelection: true } : {}),
      name,
      prompt: prepared.prompt,
      model,
      projectId,
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      schedule,
      enabled: false,
      createdAt,
      updatedAt,
      nextRunAt: null,
      lastRunAt,
      lastRunStatus,
      lastRunChatId,
      runCount,
    };

    existingIds.add(id);
    existingSignatures.add(sig);
    added.push(task);
  }

  const schedules = added.length
    ? [...added, ...state.schedules].sort((a, b) => b.updatedAt - a.updatedAt)
    : state.schedules;
  // Revocations are remembered per settings object. The new one starts revoked, so no waiting call outlives the old one.
  if (changes.settings) invalidatePendingSends(changes.settings);
  commitPermission(state, { ...changes, schedules });
  if (added.length) notifySchedules(userId);
  return { schedules: added.length, skippedSchedules };
}
