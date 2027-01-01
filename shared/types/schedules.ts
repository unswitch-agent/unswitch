// Scheduled tasks types: recurring or one-shot assistant jobs with model selection.

import type { AccountChanges } from "../account-changes.ts";
import type { ActionKind, ReadAccess } from "./connections.ts";
import type { ModelRef } from "./models.ts";
import type { OneTimeOnlyReason, RememberOffer } from "../consent-registry.ts";
import type { DispatchPermission } from "../dispatch-permissions.ts";

export const DEFAULT_SCHEDULE_TIMEOUT_MINUTES = 30;
export const MIN_SCHEDULE_TIMEOUT_MINUTES = 1;
export const MAX_SCHEDULE_TIMEOUT_MINUTES = 180;

export type ScheduleKind = "daily" | "weekdays" | "weekly" | "monthly" | "interval" | "once" | "cron";

export interface ScheduleSpec {
  kind: ScheduleKind;
  /** Local wall-clock time "HH:MM" (24-hour), used by daily, weekdays, weekly, and monthly. */
  time?: string;
  /** Days of week 0 (Sunday) through 6 (Saturday), used by weekly. */
  daysOfWeek?: number[];
  /** Day of month 1..31, used by monthly (clamped to the last day of shorter months). */
  dayOfMonth?: number;
  /** Interval in minutes (5..10080), used by interval. */
  intervalMinutes?: number;
  /** Epoch milliseconds for a one-time scheduled task. */
  runAt?: number;
  /** Standard 5-field local cron expression (minute hour dom month dow), used by cron. */
  cron?: string;
}

export type ScheduleRunStatus = "idle" | "running" | "ok" | "error" | "needs-approval";

interface StopDispositions {
  /** Describes the scope. A snapshot alone can never authorize a grant or run an action. */
  remember: RememberOffer;
  /** Why nothing can be saved for this step. */
  oneTimeReason: OneTimeOnlyReason;
  /** The permission the vault found missing. Always allow saves exactly this. */
  refused: DispatchPermission;
  /** The account needs connecting first. There is nothing to approve yet. */
  connect: true;
}

/** A stop as it was saved. Those from older versions can lack a disposition. */
export interface ScheduleApproval extends Partial<StopDispositions> {
  /** Opaque reference to a separate, server-verified permission for the latest stop. */
  permissionId?: string;
  /** Historical receipt. The stopped action was not executed. */
  savedConsent?: true;
  /** The account read that `remember` offers, in the form the vault checks. */
  readAccess?: ReadAccess;
  /** The account changes that `remember` offers, in the form the vault checks. */
  changeAccess?: AccountChanges;
  readDuration?: "chat" | "once";
  temporaryStorage?: boolean;
  title: string;
  app?: string;
  account?: string;
  kind?: ActionKind | "read";
  reason?: string;
  fields: { label: string; value: string }[];
}

/** A stop as a run reports it: something to save, or the reason why not. Exactly one, so no card is a dead end. */
export type ScheduleStop = Omit<ScheduleApproval, keyof StopDispositions> & {
  [Kind in keyof StopDispositions]: Pick<StopDispositions, Kind> & { [Other in Exclude<keyof StopDispositions, Kind>]?: never }
}[keyof StopDispositions];

export interface ScheduledTask {
  createdBy?: "user" | "assistant";
  approvedUrls?: string[];
  privateContext?: boolean;
  externalUntrustedRead?: boolean;
  needsProjectSelection?: boolean;
  /** Imported work must be explicitly reviewed on this installation before any run. */
  needsImportReview?: boolean;
  stoppedFor?: ScheduleApproval;
  id: string;
  name: string;
  prompt: string;
  /** What a plugin does by itself at these times, without a model. The prompt then only names it, and nothing follows it. */
  plugin?: { id: string; item: string };
  /** Specific model to run this task with, or null to use the user's default model. */
  model: ModelRef | null;
  /** Optional project context for chats created by this task. */
  projectId: string | null;
  /** Maximum runtime in minutes for automatic runs (1–180). Defaults to 30 when omitted. */
  timeoutMinutes?: number;
  schedule: ScheduleSpec;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: ScheduleRunStatus;
  lastRunChatId: string | null;
  lastError?: string;
  runCount: number;
}

export interface ScheduledTaskInput {
  name: string;
  prompt: string;
  model?: ModelRef | null;
  projectId?: string | null;
  timeoutMinutes?: number | null;
  sourceChatId?: string | null;
  schedule: ScheduleSpec;
  enabled?: boolean;
}

export type ScheduleDraftFallbackReason = "privacy" | "no-model" | "error";

export interface ScheduleDraftResult {
  name: string;
  prompt: string;
  schedule: ScheduleSpec;
  model: ModelRef | null;
  projectId: string | null;
  timeoutMinutes: number;
  sourceChatId: string;
  generated: boolean;
  fallbackReason?: ScheduleDraftFallbackReason;
  privateContext: boolean;
  externalUntrustedRead: boolean;
}

/** Resolves a task's automatic-run timeout in minutes, falling back to the 30-minute default. */
export function resolveScheduleTimeoutMinutes(task?: Pick<ScheduledTask, "timeoutMinutes"> | null): number {
  const raw = task?.timeoutMinutes;
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= MIN_SCHEDULE_TIMEOUT_MINUTES &&
    raw <= MAX_SCHEDULE_TIMEOUT_MINUTES
  ) {
    return raw;
  }
  return DEFAULT_SCHEDULE_TIMEOUT_MINUTES;
}
