import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

export const NEXT_CLICKS_MANIFEST: BuiltInPluginManifest = {
  id: "next-clicks",
  scheduledDefault: PLUGIN_CAPABILITY_META["next-clicks"].defaultScheduled,
  modelDisclosureCategory: PLUGIN_CAPABILITY_META["next-clicks"].modelDisclosureCategory,
  externalDestination: PLUGIN_CAPABILITY_META["next-clicks"].externalDestination,
  name: "Next-click hints",
  description: "Numbers the controls you will probably click next, on a Mac. Press one with right Option and its number.",
  category: "Desktop",
  version: "0.1.0",
  publisher: BRAND.id,
  requires: [],
  experimental: true,
  defaultEnabled: false,
  hasSettings: true,
  locales: loadPluginLocales(import.meta.url),
};
