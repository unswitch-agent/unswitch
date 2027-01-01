import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const META = PLUGIN_CAPABILITY_META["hosted-apps"];
export const HOSTED_APPS_MANIFEST: BuiltInPluginManifest = {
  id: "hosted-apps",
  experimental: true,
  scheduledDefault: META.defaultScheduled,
  modelDisclosureCategory: META.modelDisclosureCategory,
  externalDestination: META.externalDestination,
  name: "Apps",
  description: "Describe a small app, such as a habit tracker or a calculator, and Unswitch builds it for you.",
  category: "Experiments",
  version: "0.1.0",
  publisher: BRAND.id,
  requires: [],
  about: "Each app runs in a small offline Linux VM. It uses what you enter, and can read your connections if you allow it.",
  adds: "Lets the assistant build and change small apps for you.",
  locales: loadPluginLocales(import.meta.url),
};
