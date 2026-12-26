// The same registry drives Connections and the trusted scheduled-run gate.
import {
  isScheduledCapabilityLocked,
  SCHEDULED_CAPABILITY_META,
  type ScheduledCapabilityId,
} from "./capabilities.ts";
import { APP_IDS, type AppId } from "./types/policy-primitives.ts";

/** How a connector's chat permission applies to scheduled tasks. Every row in Scheduled task access shows its kind.
 * - reads, lookups: Same as chat, Ask first or Always allow. An app's routine edits follow chat too, except under Ask first.
 * - saved: permissions saved in chat apply as they are.
 * - review: every call needs a person, so automatic runs stop.
 * - changes: looking things up runs alone, and every change needs a person.
 * - folders: each folder has its own rule. */
export type ScheduledPermission = "reads" | "lookups" | "saved" | "review" | "changes" | "folders" | "none" | "locked";
const appReads = Object.fromEntries(APP_IDS.map(app => [app, "reads"])) as Record<AppId, "reads">;
export const SCHEDULED_PERMISSIONS = {
  ...appReads,
  garmin: "reads", oura: "reads", openbudget: "reads",
  composio: "lookups",
  web_search: "saved", web_fetch: "saved", podcast: "saved", standup: "saved", music: "saved", shop: "saved",
  web_request: "review", schedules: "changes",
  "local-files": "folders",
  notes: "none", documents: "none", skills: "none", memory: "none", run_code: "none", visuals: "none",
  telegram: "locked", "slack-channel": "locked", telebee: "locked", desktop: "locked", browser: "locked",
} as const satisfies Record<AppId | ScheduledCapabilityId, ScheduledPermission>;

/** Other apps and custom MCP servers are not in the registry. Their calls are unverified. */
export function scheduledPermission(id: string): ScheduledPermission {
  return Object.hasOwn(SCHEDULED_PERMISSIONS, id) ? SCHEDULED_PERMISSIONS[id as keyof typeof SCHEDULED_PERMISSIONS] : "review";
}
export const SCHEDULED_READ_CHOICES = ["inherit", "ask", "allow"] as const;
export type ScheduledReadChoice = (typeof SCHEDULED_READ_CHOICES)[number];

const appDefaults = Object.fromEntries(APP_IDS.map((app) => [app, true]));
const capabilityDefaults = Object.fromEntries(
  (Object.keys(SCHEDULED_CAPABILITY_META) as ScheduledCapabilityId[]).map((id) => [
    id,
    SCHEDULED_CAPABILITY_META[id].defaultEnabled,
  ]),
);

export const SCHEDULE_DEFAULTS: Readonly<Record<string, boolean>> = Object.freeze({
  ...appDefaults,
  ...capabilityDefaults,
});


export function scheduledConnectorEnabled(settings: Record<string, boolean> | undefined, id: string): boolean {
  if (isScheduledCapabilityLocked(id)) return false;
  if (settings && Object.hasOwn(settings, id)) return settings[id] === true;
  return Object.hasOwn(SCHEDULE_DEFAULTS, id) && SCHEDULE_DEFAULTS[id] === true;
}
