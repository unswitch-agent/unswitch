import { BRAND, brandCopy } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";
import { OURA_DEVELOPER_PORTAL_URL } from "./api.ts";

export const OURA_MANIFEST: BuiltInPluginManifest = {
  id: "oura",
  scheduledDefault: PLUGIN_CAPABILITY_META.oura.defaultScheduled,
  modelDisclosureCategory: PLUGIN_CAPABILITY_META.oura.modelDisclosureCategory,
  externalDestination: PLUGIN_CAPABILITY_META.oura.externalDestination,
  name: "Oura Ring",
  description: "Reads Oura Readiness, sleep stages, activity, heart rate, stress, resilience, SpO2, and VO2 max.",
  category: "Health & Fitness",
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  about:
    "Your connection to Oura goes straight from this computer, with no intermediary service. Approved data is sent to your chosen AI model provider and saved in your local chat history.",
  does: [
    "Fetches daily Readiness, Sleep, and Activity scores.",
    "Reads nightly sleep stages, efficiency, heart rate, and HRV.",
    "Lists workouts, sessions, and daytime heart rate summaries.",
    "Tracks daytime stress, resilience, SpO2, VO2 max, and tags.",
  ],
  examples: [
    "How were my Oura Readiness and Sleep scores over the last 7 days?",
    "Compare my deep sleep, REM, and HRV this week vs last week",
    "Plot my Readiness, daytime stress, and resilience trends for the last 30 days",
  ],
  adds: "Adds six read-only Oura Ring health tools.",
  locales: loadPluginLocales(import.meta.url),
};

const CONNECTED_INSTRUCTIONS = [
  "Oura Ring (official Cloud API v2 — read-only). Use the oura_* tools whenever the user asks about their Oura Readiness, sleep scores/stages, HRV, resting heart rate, activity, workouts, daytime stress, resilience, SpO2, cardiovascular age, VO2 max, or tags.",
  "Available tools:",
  "- oura_get_daily_summary: daily Readiness, Sleep, and Activity scores + contributors for a date or YYYY-MM-DD range.",
  "- oura_get_sleep_periods: detailed nightly sleep periods (deep/light/REM durations, efficiency, latency, lowest HR, average HRV, bedtime).",
  "- oura_get_workouts: workouts and optional guided/unguided sessions over a date range.",
  "- oura_get_heart_rate: time-series heart rate summarized by source (awake, rest, sleep, workout) over up to 7 days.",
  "- oura_get_stress_and_resilience: daytime stress, resilience, nightly SpO2, cardiovascular age, and VO2 max.",
  "- oura_get_profile_and_tags: personal info (age, weight, height, email) and recent user-entered enhanced tags.",
  "Formatting guidance: convert Oura durations in seconds into clear h:mm / min values, temperatures as deviations (+0.2°C), and distances into km or mi. Pair multi-day trends with charts via show_visual when enabled. Never invent numbers absent from the tool output.",
].join("\n");

export function ouraInstructions(connected: boolean, redirectUri: string): string {
  if (connected) return CONNECTED_INSTRUCTIONS;
  return [
    "Oura Ring plugin is enabled, but no Oura account is connected yet.",
    "Note: Oura retired legacy Personal Access Tokens in December 2025, so connecting uses Oura's free self-serve OAuth 2.0 application.",
    "Whenever the user asks about their Oura data or how to set up Oura, walk them through these exact steps and do NOT pretend to fetch Oura data until connected:",
    `1. Open the Oura Developer Portal at ${OURA_DEVELOPER_PORTAL_URL}, sign in, and click New Application.`,
    `2. Name it (e.g. ${brandCopy().name}) and set the Redirect URI to exactly: ${redirectUri}`,
    "3. Save the application, then copy the Client ID and Client Secret.",
    `4. On the computer running ${brandCopy().name}, not on a paired phone, open Skills & Plugins → Oura Ring, paste the Client ID and Client Secret, and click Save & sign in with Oura.`,
  ].join("\n");
}
