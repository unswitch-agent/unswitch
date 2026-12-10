// The same registry drives Connections and the trusted scheduled-run gate.
import {
  ALL_SCHEDULE_DEFAULT_IDS,
  isScheduledCapabilityLocked,
  SCHEDULED_CAPABILITY_META,
  type ScheduledCapabilityId,
} from "./capabilities.ts";
import { APP_IDS } from "./types/policy-primitives.ts";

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

export { ALL_SCHEDULE_DEFAULT_IDS };

export function scheduledConnectorEnabled(settings: Record<string, boolean> | undefined, id: string): boolean {
  if (isScheduledCapabilityLocked(id)) return false;
  if (settings && Object.hasOwn(settings, id)) return settings[id] === true;
  return Object.hasOwn(SCHEDULE_DEFAULTS, id) && SCHEDULE_DEFAULTS[id] === true;
}
