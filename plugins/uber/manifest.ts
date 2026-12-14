import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const capabilities = PLUGIN_CAPABILITY_META.uber;

export const UBER_MANIFEST = {
  id: "uber",
  name: "Uber",
  category: "Travel",
  description: "Compare fares, request a ride and track or cancel your Uber.",
  tags: ["Uber", "rides", "travel", "fares"],
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  scheduledDefault: capabilities.defaultScheduled,
  modelDisclosureCategory: capabilities.modelDisclosureCategory,
  externalDestination: capabilities.externalDestination,
  about: "Sign in to your personal Uber account. This unofficial integration uses Uber’s private services, which may change or block access.",
  does: [
    "Shows fares and pickup times for a ride between two places.",
    "Asks you to confirm the route, ride type, fare and payment method before requesting a ride.",
    "Checks your current ride. Cancelling requires separate approval and may incur a fee.",
  ],
  examples: [
    "Compare Uber fares from Seattle Center to Pike Place Market.",
    "Request an UberX from home to work.",
    "Has my Uber driver arrived?",
  ],
  adds: "On-demand rides only. Scheduled tasks, reservations, extra stops and business profiles are unavailable.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
