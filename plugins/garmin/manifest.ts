import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

export const GARMIN_MANIFEST: BuiltInPluginManifest = {
  id: "garmin",
  scheduledDefault: PLUGIN_CAPABILITY_META.garmin.defaultScheduled,
  modelDisclosureCategory: PLUGIN_CAPABILITY_META.garmin.modelDisclosureCategory,
  externalDestination: PLUGIN_CAPABILITY_META.garmin.externalDestination,
  name: "Garmin Connect",
  description: "Reads Garmin workouts, sleep, HRV, Body Battery, daily stats, VO2 max, and weight.",
  category: "Health & Fitness",
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  about:
    "Your connection to Garmin goes straight from this computer, with no intermediary service. Approved metrics are sent to your chosen AI model provider and saved in your local chat history.",
  does: [
    "Lists recent workouts with pace, distance, heart rate, and elevation.",
    "Fetches daily steps, resting heart rate, calories, stress, and hydration.",
    "Reads sleep stages, HRV status, and Body Battery recovery.",
    "Tracks VO2 max and weight trends up to 90 days.",
  ],
  examples: [
    "How were my runs this week on Garmin?",
    "Compare my sleep, HRV, and Body Battery over the last 7 days",
    "Plot my weekly training volume and VO2 max trend for the last 30 days",
  ],
  adds: "Adds six read-only Garmin Connect health tools.",
  locales: loadPluginLocales(import.meta.url),
};

const CONNECTED_INSTRUCTIONS = [
  "Garmin Connect (official Personal API — read-only). Use the garmin_* tools whenever the user asks about their workouts, runs, rides, training load, sleep, HRV, Body Battery, steps, stress, hydration, VO2 max, or weight tracked on Garmin.",
  "Available tools:",
  "- garmin_get_activities: search/list recent workouts (optional startDate, endDate, activityType, limit, start).",
  "- garmin_get_activity_details: inspect one workout's detailed metrics by activityId.",
  "- garmin_get_daily_summary: daily rollups (steps, resting HR, calories, stress, hydration) for a date or YYYY-MM-DD range.",
  "- garmin_get_sleep: detailed single-night sleep (date) or multi-day sleep summaries (startDate..endDate).",
  "- garmin_get_recovery: HRV and Body Battery daily reports for a date or range.",
  "- garmin_get_metrics: VO2 max / Max MET and weight / body composition trends over a date range.",
  "Formatting guidance: convert raw Garmin units into clear human units (meters → km or mi, seconds → h:mm or m:ss, pace in min/km or min/mi, grams → kg or lb). When comparing multi-day trends (sleep, HRV, Body Battery, weekly volume, VO2 max), prefer clean tables or charts (via show_visual when enabled). Never invent numbers that are absent from the returned data.",
].join("\n");

const SETUP_INSTRUCTIONS = [
  "Garmin Connect plugin is enabled, but no Garmin Personal API Key is saved yet.",
  "Whenever the user asks about their Garmin data or how to set up Garmin, walk them through these exact steps and do NOT pretend to fetch Garmin data until the key is added:",
  "1. Open Garmin's Personal API Key page directly at https://connect.garmin.com/app/settings/personalApiToken (or https://connect.garmin.cn/app/settings/personalApiToken for China accounts) and sign in.",
  "2. Click Create Key, accept the Terms and Conditions, choose an expiration window (30, 90, 180 days, or 1 year), and click Create.",
  "3. Copy the key right away (Garmin only displays it once).",
  "4. Open Skills & Plugins → Garmin Connect in this app, paste the key, and click Verify & connect.",
].join("\n");

export function garminInstructions(connected: boolean): string {
  return connected ? CONNECTED_INSTRUCTIONS : SETUP_INSTRUCTIONS;
}
