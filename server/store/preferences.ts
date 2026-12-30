// How Unswitch looks and answers, in the one form that both kinds of backup keep.
// Permissions, models and connections never belong here, because a restored copy asks for those again.
// Choices that only hold something back do: memory off, local models only and a daily limit must not come back undone.
import { isDeepStrictEqual } from "node:util";
import { START_THEMES, THEME_COLORS, type Personality, type Settings } from "../../shared/types.ts";
import { cleanProfileName, oneOf, personalityFields, PRESETS, record } from "../routes/validation.ts";
import { defaultPersonality, defaultSettings } from "./seed.ts";

type Preferences = Partial<Pick<Settings, "profileName" | "theme" | "themeColor" | "startTheme" | "textSize" | "canvas" | "skillsInFileMenus" | "alerts" | "alertReplies" | "start" | "tilesTurn"
  | "showTechnicalDetails" | "memoryEnabled" | "routing" | "automationBudget">>;

const FLAGS = ["canvas", "skillsInFileMenus", "alerts", "alertReplies", "start", "tilesTurn", "showTechnicalDetails"] as const;
const whole = (value: unknown, max = Number.MAX_SAFE_INTEGER) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;

function readBudget(raw: unknown): Settings["automationBudget"] {
  const { maxCostMicros, maxRunsPerDay, resetHour, timezone } = record(raw);
  const cost = whole(maxCostMicros), runs = whole(maxRunsPerDay);
  if (cost === undefined && runs === undefined) return undefined;
  return {
    ...(cost === undefined ? {} : { maxCostMicros: cost }), ...(runs === undefined ? {} : { maxRunsPerDay: runs }),
    resetHour: whole(resetHour, 23) ?? 0,
    timezone: typeof timezone === "string" && timezone.trim() ? timezone.trim().slice(0, 64) : Intl.DateTimeFormat().resolvedOptions().timeZone,
    usedTodayCostMicros: 0, usedTodayRuns: 0, dayKey: new Date().toISOString().slice(0, 10),
  };
}

/** Takes only what is listed here, from this profile's own settings or from an archive. */
export function readPreferences(raw: unknown): Preferences {
  const from = record(raw);
  const theme = oneOf(from.theme, ["system", "light", "dark"] as const);
  const themeColor = oneOf(from.themeColor, THEME_COLORS);
  const startTheme = oneOf(from.startTheme, START_THEMES);
  const textSize = oneOf(from.textSize, ["small", "default", "large"] as const);
  const automationBudget = readBudget(from.automationBudget);
  const next: Preferences = {
    ...(typeof from.profileName === "string" ? { profileName: cleanProfileName(from.profileName) } : {}),
    ...(theme ? { theme } : {}), ...(themeColor ? { themeColor } : {}), ...(startTheme ? { startTheme } : {}), ...(textSize ? { textSize } : {}),
    ...(from.memoryEnabled === false ? { memoryEnabled: false } : {}),
    ...(record(from.routing).localOnlyScope === true ? { routing: { autoRoutingEnabled: false, preference: "private", localOnlyScope: true } } : {}),
    ...(automationBudget ? { automationBudget } : {}),
  };
  for (const flag of FLAGS) {
    const value = from[flag];
    if (typeof value === "boolean") next[flag] = value;
  }
  return next;
}

/** Leaves out whatever the person has already chosen on this computer. */
export function unsetPreferences(current: Settings, saved: Preferences): Preferences {
  const defaults = defaultSettings();
  const next = { ...saved };
  for (const key of Object.keys(saved) as (keyof Preferences)[]) if (!isDeepStrictEqual(current[key], defaults[key])) delete next[key];
  return next;
}

export function readPersonality(raw: unknown): Personality {
  const { preset, instructions } = record(raw);
  const base = defaultPersonality();
  return { ...base, ...personalityFields(raw), preset: oneOf(preset, PRESETS) ?? base.preset, instructions: typeof instructions === "string" ? instructions.slice(0, 4000) : "" };
}
