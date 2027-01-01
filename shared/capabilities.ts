import { type BuiltInConnectorId, type ModelDisclosureCategory } from "./types/settings.ts";

/** Canonical registry of built-in code-backed plugin IDs. */
export const PLUGIN_IDS = ["podcast", "standup", "music", "visuals", "fastforward", "browser", "garmin", "oura", "openbudget", "telegram", "slack-channel", "telebee", "shop", "next-clicks", "hosted-apps"] as const;
export type PluginId = (typeof PLUGIN_IDS)[number];

/** Ordered built-in capability toggles shown under Scheduled access (after `BUILT_IN_CONNECTOR_IDS`). */
export const BUILT_IN_SCHEDULE_IDS = [
  "web_request",
  "local-files",
  "notes",
  "documents",
  "skills",
  "memory",
  "run_code",
  "composio",
  "garmin",
  "oura",
  "openbudget",
  "telegram",
  "slack-channel",
  "telebee",
  "shop",
  "podcast",
  "standup",
  "music",
  "visuals",
  "schedules",
  "desktop",
  "browser",
] as const;
export type BuiltInScheduleId = (typeof BUILT_IN_SCHEDULE_IDS)[number];
export type ScheduledCapabilityId = BuiltInConnectorId | BuiltInScheduleId;

export interface PluginCapabilityMeta {
  /** Its row under Scheduled task access, or null for a plugin that never works in a scheduled task and has none. */
  scheduledId: BuiltInScheduleId | null;
  defaultScheduled: boolean;
  lockedOffScheduled: boolean;
  modelDisclosureCategory: ModelDisclosureCategory | null;
  externalDestination: boolean;
  desktopModelGrant?: boolean;
}

export const PLUGIN_CAPABILITY_META = {
  podcast: {
    scheduledId: "podcast",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
  standup: {
    scheduledId: "standup",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
  music: {
    scheduledId: "music",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
  visuals: {
    scheduledId: "visuals",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
  fastforward: {
    scheduledId: "desktop",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: "tools",
    externalDestination: false,
    desktopModelGrant: true,
  },
  "next-clicks": {
    scheduledId: "desktop",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
  browser: {
    scheduledId: "browser",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  garmin: {
    scheduledId: "garmin",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  oura: {
    scheduledId: "oura",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  openbudget: {
    scheduledId: "openbudget",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  telegram: {
    scheduledId: "telegram",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  "slack-channel": {
    scheduledId: "slack-channel",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  telebee: {
    scheduledId: "telebee",
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  shop: {
    scheduledId: "shop",
    defaultScheduled: false,
    lockedOffScheduled: false,
    modelDisclosureCategory: "tools",
    externalDestination: true,
  },
  "hosted-apps": {
    scheduledId: null,
    defaultScheduled: false,
    lockedOffScheduled: true,
    modelDisclosureCategory: null,
    externalDestination: false,
  },
} as const satisfies Record<PluginId, PluginCapabilityMeta>;

export interface ScheduledCapabilityMeta {
  defaultEnabled: boolean;
  lockedOff: boolean;
}

export const SCHEDULED_CAPABILITY_META = {
  web_search: { defaultEnabled: true, lockedOff: false },
  web_fetch: { defaultEnabled: true, lockedOff: false },
  web_request: { defaultEnabled: false, lockedOff: false },
  "local-files": { defaultEnabled: true, lockedOff: false },
  notes: { defaultEnabled: true, lockedOff: false },
  documents: { defaultEnabled: true, lockedOff: false },
  skills: { defaultEnabled: true, lockedOff: false },
  memory: { defaultEnabled: true, lockedOff: false },
  run_code: { defaultEnabled: true, lockedOff: false },
  composio: { defaultEnabled: true, lockedOff: false },
  garmin: {
    defaultEnabled: PLUGIN_CAPABILITY_META.garmin.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.garmin.lockedOffScheduled,
  },
  oura: {
    defaultEnabled: PLUGIN_CAPABILITY_META.oura.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.oura.lockedOffScheduled,
  },
  openbudget: {
    defaultEnabled: PLUGIN_CAPABILITY_META.openbudget.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.openbudget.lockedOffScheduled,
  },
  telegram: {
    defaultEnabled: PLUGIN_CAPABILITY_META.telegram.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.telegram.lockedOffScheduled,
  },
  "slack-channel": {
    defaultEnabled: PLUGIN_CAPABILITY_META["slack-channel"].defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META["slack-channel"].lockedOffScheduled,
  },
  telebee: {
    defaultEnabled: PLUGIN_CAPABILITY_META.telebee.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.telebee.lockedOffScheduled,
  },
  shop: {
    defaultEnabled: PLUGIN_CAPABILITY_META.shop.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.shop.lockedOffScheduled,
  },
  podcast: {
    defaultEnabled: PLUGIN_CAPABILITY_META.podcast.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.podcast.lockedOffScheduled,
  },
  standup: {
    defaultEnabled: PLUGIN_CAPABILITY_META.standup.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.standup.lockedOffScheduled,
  },
  music: {
    defaultEnabled: PLUGIN_CAPABILITY_META.music.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.music.lockedOffScheduled,
  },
  visuals: {
    defaultEnabled: PLUGIN_CAPABILITY_META.visuals.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.visuals.lockedOffScheduled,
  },
  schedules: { defaultEnabled: false, lockedOff: false },
  desktop: {
    defaultEnabled: PLUGIN_CAPABILITY_META.fastforward.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.fastforward.lockedOffScheduled,
  },
  browser: {
    defaultEnabled: PLUGIN_CAPABILITY_META.browser.defaultScheduled,
    lockedOff: PLUGIN_CAPABILITY_META.browser.lockedOffScheduled,
  },
} as const satisfies Record<ScheduledCapabilityId, ScheduledCapabilityMeta>;

export function isScheduledCapabilityLocked(id: string): boolean {
  if (id === "fastforward") return PLUGIN_CAPABILITY_META.fastforward.lockedOffScheduled;
  return Object.hasOwn(SCHEDULED_CAPABILITY_META, id)
    ? SCHEDULED_CAPABILITY_META[id as ScheduledCapabilityId].lockedOff
    : false;
}
