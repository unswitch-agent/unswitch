import { z } from "zod";
import { normalizeRecipientEmail } from "../../shared/mail-address.ts";
import { isRecord } from "../../shared/record.ts";
import { availableTodayAccount, hasTodaySource, resolveTodayAccount, sameTodayAccount } from "../../shared/today-selection.ts";
import { gmailSubject, validGmailId, validNotePath, validRfc822MessageId } from "../../shared/today-source.ts";
import { APP_IDS, TODAY_ITEM_KINDS, TODAY_ITEM_STATUSES, type TodayAccount, type TodayGoalInput, type TodayScope, type TodaySettings } from "../../shared/types.ts";
import { knownModel } from "../core/providers.ts";
import type { UserState } from "../store/db.ts";

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const identifier = z.string().min(1).max(512);
const account = z.strictObject({
  app: z.enum(APP_IDS),
  accountId: identifier,
  connectedAt: z.number().int().positive().optional(),
  channels: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)).max(50).optional(),
});
const hours = {
  notifications: z.boolean(),
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  startTime: time, endTime: time, briefTime: time,
  intervalMinutes: z.number().int().min(15).max(720),
  reminderMinutes: z.number().int().min(0).max(120),
  quietHours: z.strictObject({ enabled: z.boolean(), start: time, end: time }).optional(),
};
export const settingsSchema = z.strictObject({
  enabled: z.boolean(), paused: z.boolean(), ...hours,
  model: z.object({ provider: identifier, id: identifier }).nullable(),
  accounts: z.array(account).max(100),
  projectIds: z.array(identifier).max(100),
  notes: z.boolean(), memory: z.boolean(),
}).refine(s => s.startTime < s.endTime && (!s.enabled || hasTodaySource(s)));

const short = z.string().trim().min(1);
const goalSchema = z.strictObject({
  objective: short.max(4000), steps: z.array(short.max(300)).max(12),
  projectId: identifier.nullable(), deadline: z.number().int().positive().max(8640000000000000).optional(),
  action: z.strictObject({
    kind: z.enum(["send", "write"]), app: z.enum([...APP_IDS, "notes"]),
    target: short.max(512), accountId: identifier.optional(),
    reviewedDraft: z.strictObject({
      runId: identifier, body: z.string().min(1).max(16000), subject: short.max(200).regex(/^[^\r\n]+$/),
    }).optional(),
  }).optional(),
});

export function selectedAccount(state: UserState, selected: TodayAccount) {
  return resolveTodayAccount(state.connections.find(c => c.app === selected.app), selected);
}

export function validateSettings(state: UserState, raw: unknown): TodaySettings {
  const result = settingsSchema.safeParse(raw);
  if (!result.success) throw new Error("Check the sources, hours and frequency.");
  const settings = result.data;
  if (!settings.enabled || settings.paused) return settings;
  if (settings.model && !knownModel(settings.model)) throw new Error("Choose an available model.");
  // A saved source can disappear between edits or while paused. Only discard a
  // previously selected enrollment. A new, unverifiable selection must still fail.
  const previous = state.today?.settings;
  const seen = new Set<string>();
  settings.accounts = settings.accounts.filter(a => {
    const conn = state.connections.find(c => c.app === a.app);
    if (!availableTodayAccount(conn, a, state.settings.scheduledConnectors)) {
      if (previous?.accounts.some(old => sameTodayAccount(old, a))) return false;
      throw new Error("Review the selected accounts in Today.");
    }
    const key = JSON.stringify([a.app, a.accountId]);
    if (seen.has(key) || (a.app !== "slack" && a.channels?.length)) {
      throw new Error("Review the selected accounts in Today.");
    }
    seen.add(key);
    return true;
  });
  settings.projectIds = settings.projectIds.filter(id => {
    if (state.projects.some(p => p.id === id)) return true;
    if (previous?.projectIds.includes(id)) return false;
    throw new Error("Choose an existing project.");
  });
  if (!hasTodaySource(settings)) throw new Error("Choose an available source in Today.");
  return { ...settings, projectIds: [...new Set(settings.projectIds)], days: [...new Set(settings.days)] };
}

export function validateGoal(raw: unknown, settings: TodaySettings, now: number): TodayGoalInput {
  const result = goalSchema.safeParse(raw);
  if (!result.success) throw new Error("Check the objective, steps and destination.");
  const goal = result.data;
  if (goal.deadline !== undefined && goal.deadline <= now) throw new Error("Choose a future deadline.");
  if (goal.projectId && !settings.projectIds.includes(goal.projectId)) throw new Error("Select this project in Today first.");
  const problem = destinationProblem(goal.action, settings);
  if (problem) throw new Error(problem);
  return goal;
}

function destinationProblem(action: TodayGoalInput["action"], settings: Pick<TodayScope, "accounts" | "notes">) {
  if (action?.reviewedDraft && (action.kind !== "send" ||
      !["icloud-mail","yahoo-mail","proton-mail","imap-mail"].includes(action.app))) return "Select a direct mail account.";
  if (action?.kind === "send") {
    if (!["gmail", "outlook", "icloud-mail", "yahoo-mail", "proton-mail", "imap-mail"].includes(action.app)
      || !settings.accounts.some(a => a.app === action.app && a.accountId === action.accountId)
      || !normalizeRecipientEmail(action.target)) return "Choose a selected mail account and one email address.";
  } else if (action && (!settings.notes || action.app !== "notes" || action.accountId !== undefined
    || !/\.md$/i.test(action.target) || /[\\:\x00-\x1f]/.test(action.target)
    || action.target.split("/").some(p => !p.trim() || p.trim().startsWith(".")))) {
    return "Choose a Markdown note in the selected workspace.";
  }
}

const timestamp = z.number().int().nonnegative().max(8640000000000000);
const storedRun = z.object({
  id: identifier, chatId: identifier, projectId: identifier.nullable(), goalId: identifier.optional(),
  kind: z.enum(["brief", "check", "goal"]), startedAt: timestamp, finishedAt: timestamp.optional(),
  status: z.enum(["running", "done", "error", "needs-approval", "stopped"]),
  error: z.string().optional(), cost: z.number().optional(), tokens: z.number().optional(),
});
const storedSource = z.object({
  id: identifier, chatId: identifier, label: z.string(),
  gmail: z.strictObject({
    messageId: z.string().refine(validGmailId), accountId: identifier,
    rfc822MessageId: z.string().refine(validRfc822MessageId).optional(),
    subject: z.string().refine(s => gmailSubject(s) === s).optional(),
  }).optional(),
  note: z.strictObject({
    path: z.string().refine(validNotePath),
  }).optional(),
});
const storedItem = z.object({
  id: identifier, chatId: identifier, projectId: identifier.nullable(), goalId: identifier.optional(),
  kind: z.enum(TODAY_ITEM_KINDS),
  title: z.string(), detail: z.string(), draft: z.string().optional(), read: z.boolean(),
  status: z.enum(TODAY_ITEM_STATUSES), createdAt: timestamp, updatedAt: timestamp,
  snoozedUntil: timestamp.optional(), dueAt: timestamp.optional(), remindedAt: timestamp.optional(),
  sources: z.array(storedSource),
});

export function recoverTodayHistory(data: NonNullable<UserState["today"]>) {
  data.runs = data.runs.filter(r => storedRun.safeParse(r).success);
  const chats = new Map(data.runs.map(r => [r.chatId, r]));
  data.items = data.items.filter(i => {
    if (!storedItem.safeParse(i).success) return false;
    const run = chats.get(i.chatId);
    return run && run.projectId === i.projectId && run.goalId === i.goalId && i.sources.every(s => s.chatId === i.chatId);
  });
  const cursor = z.object({ lastSuccessAt: timestamp, localRevision: timestamp });
  data.sources = Object.fromEntries(Object.entries(data.sources).filter(([, value]) => cursor.safeParse(value).success));
}

const storedGoal = goalSchema.extend({
  id: identifier.regex(/^goal_[a-zA-Z0-9_-]+$/),
  status: z.enum(["queued", "working", "waiting", "needs-input", "review", "completed", "paused", "cancelled", "failed", "overdue"]),
  createdAt: timestamp, updatedAt: timestamp, nextRunAt: timestamp.optional(), lastChatId: identifier.optional(),
  progress: z.string().max(2000), completedSteps: z.number().int().nonnegative(),
  nextStep: z.string().max(240).optional(),
  sources: z.array(storedSource).max(12).optional(),
  actionStatus: z.enum(["pending", "confirmed", "uncertain"]).optional(),
});
const storedAssignment = z.strictObject({
  scope: z.strictObject({
    projectId: identifier.nullable(), notes: z.boolean(), memory: z.boolean(),
    accounts: z.array(account.required({ connectedAt: true })).max(100),
  }),
  notesWorkspace: z.string().min(1).optional(),
  evidence: z.strictObject({
    tokens: z.array(z.string().min(1)).max(512), sources: z.array(z.string().min(1)), metadata: z.array(z.string().min(1)),
    incomplete: z.boolean(), untrusted: z.boolean(),
  }).optional(),
});

/** Today in an export. It has no accounts and nothing a goal may deliver to. Anything else in the file is dropped. */
export const archivedToday = z.object({
  settings: z.object(hours).refine(s => s.startTime < s.endTime),
  runs: z.array(storedRun).max(10_000), items: z.array(storedItem).max(10_000),
  goals: z.array(storedGoal.omit({ action: true, actionStatus: true, nextRunAt: true }).extend({ notes: z.boolean(), memory: z.boolean() })).max(5_000),
});

/** Corrupt permission records are never repaired from a potentially broader current selection. */
export function recoverTodayAssignments(data: NonNullable<UserState["today"]>) {
  const assignments = data.assignments;
  const retained: typeof assignments = {};
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const goal of data.goals) {
    if (!goal || typeof goal.id !== "string") continue;
    if (ids.has(goal.id)) duplicates.add(goal.id);
    ids.add(goal.id);
  }
  data.goals = data.goals.filter(goal => {
    if (!storedGoal.safeParse(goal).success || duplicates.has(goal.id) || goal.completedSteps > goal.steps.length ||
        (goal.actionStatus && !goal.action) || !isRecord(assignments) || !Object.hasOwn(assignments, goal.id)) return false;
    const parsed = storedAssignment.safeParse(assignments[goal.id]);
    if (!parsed.success) return false;
    const { scope, notesWorkspace } = parsed.data;
    if (scope.projectId !== goal.projectId || (scope.notes && !notesWorkspace) || destinationProblem(goal.action, scope)) return false;
    const keys = scope.accounts.map(a => JSON.stringify([a.app, a.accountId]));
    if (new Set(keys).size !== keys.length || scope.accounts.some(a => a.app !== "slack" && a.channels?.length)) return false;
    retained[goal.id] = parsed.data;
    return true;
  });
  data.assignments = retained;
}

export function selectedScope(settings: TodaySettings, projectId: string | null): TodayScope {
  return { accounts: settings.accounts, notes: settings.notes, memory: settings.memory, projectId };
}
