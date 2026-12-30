import type { AppId } from "./connections.ts";
import type { ModelRef } from "./models.ts";
import type { QuietHoursConfig } from "../notification-dedup.ts";
import type { JobsView } from "./jobs.ts";
import type { TriggerSummary } from "./triggers.ts";

export interface TodayAccount {
  app: AppId;
  /** Local account identity and enrollment, never an alias or ordinal. */
  accountId: string;
  connectedAt?: number;
  /** Optional Slack conversation ids. Empty selects all conversations accessible to the account. */
  channels?: string[];
}

export interface TodaySettings {
  enabled: boolean;
  paused: boolean;
  accounts: TodayAccount[];
  projectIds: string[];
  notes: boolean;
  memory: boolean;
  days: number[];
  briefTime: string;
  startTime: string;
  endTime: string;
  intervalMinutes: number;
  reminderMinutes: number;
  /** No longer read: Settings → Notifications covers all of Unswitch. Saved profiles and backups still have it. */
  notifications: boolean;
  quietHours?: QuietHoursConfig;
  model: ModelRef | null;
}

export interface TodayAction {
  kind: "send" | "write";
  app: AppId | "notes";
  accountId?: string;
  target: string;
  reviewedDraft?: { runId: string; body: string; subject: string };
}

export interface TodayScope {
  accounts: TodayAccount[];
  notes: boolean;
  memory: boolean;
  projectId: string | null;
  action?: TodayAction;
}

export interface GmailMessageCitation {
  messageId: string;
  rfc822MessageId?: string;
  subject?: string;
}

export interface NoteSourceCitation {
  path: string;
}

export interface TodaySource {
  id: string;
  label: string;
  chatId: string;
  gmail?: GmailMessageCitation & { accountId: string };
  note?: NoteSourceCitation;
}

export const TODAY_ITEM_KINDS = ["brief", "decision", "meeting", "follow-up", "completed", "attention"] as const;
export const TODAY_ITEM_STATUSES = ["open", "dismissed", "done"] as const;
export type TodayItemKind = (typeof TODAY_ITEM_KINDS)[number];
export interface TodayItem {
  id: string;
  kind: TodayItemKind;
  title: string;
  detail: string;
  draft?: string;
  dueAt?: number;
  projectId: string | null;
  chatId: string;
  goalId?: string;
  sources: TodaySource[];
  createdAt: number;
  updatedAt: number;
  read: boolean;
  status: (typeof TODAY_ITEM_STATUSES)[number];
  snoozedUntil?: number;
  remindedAt?: number;
}

export interface TodayGoalInput {
  objective: string;
  projectId: string | null;
  deadline?: number;
  steps: string[];
  action?: TodayAction;
}

export interface BackgroundGoal extends TodayGoalInput {
  id: string;
  status: "queued" | "working" | "waiting" | "needs-input" | "review" | "completed" | "paused" | "cancelled" | "failed" | "overdue";
  createdAt: number;
  updatedAt: number;
  progress: string;
  nextStep?: string;
  sources?: TodaySource[];
  completedSteps: number;
  lastChatId?: string;
  nextRunAt?: number;
  actionStatus?: "pending" | "confirmed" | "uncertain";
}

export type TodayGoalCommand = "pause" | "resume" | "cancel" | "complete" | "steer" | "review";
export type TodayItemCommand = "read" | "done" | "dismiss" | "snooze" | "restore" | "discuss" | "podcast" | "review";

export interface TodayRun {
  id: string;
  kind: "brief" | "check" | "goal";
  chatId: string;
  projectId: string | null;
  goalId?: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "done" | "error" | "needs-approval" | "stopped";
  error?: string;
  tokens?: number;
  cost?: number;
}

export interface TodayHostStatus {
  awakeHostRequired: boolean;
  lastSuccessfulCheckAt?: number;
  missedChecks: number;
}

export interface TodaySummary {
  enabled: boolean;
  paused: boolean;
  unread: number;
  /** Items and goals in Today's Needs you section. Jobs are counted in their own summary. */
  needsYou: number;
  running: boolean;
  nextCheckAt?: number;
  lastCheckAt?: number;
  lastSuccessfulCheckAt?: number;
  missedWorkCount?: number;
  revision: number;
}

export interface TodayView {
  summary: TodaySummary;
  settings: TodaySettings;
  items: TodayItem[];
  goals: BackgroundGoal[];
  runs: TodayRun[];
  jobs?: JobsView;
  triggers?: TriggerSummary[];
  hostStatus?: TodayHostStatus;
  /** Set on an attended handoff or retry. */
  chatId?: string;
}

export interface TodayMemorySuggestionInput {
  text: string;
  kind?: "preference" | "procedure" | "fact";
  sourceId: string;
}

export interface TodayReport {
  items: {
    kind: Exclude<TodayItemKind, "attention">;
    title: string;
    detail: string;
    draft?: string;
    dueAt?: number;
    sourceIds: string[];
  }[];
  progress?: string;
  nextStep?: string;
  sourceIds?: string[];
  memorySuggestions?: TodayMemorySuggestionInput[];
  completedSteps?: number;
  outcome?: "waiting" | "needs-input" | "review" | "completed";
}
