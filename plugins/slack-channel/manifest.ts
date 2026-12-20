import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const meta = PLUGIN_CAPABILITY_META["slack-channel"];

export const SLACK_CHANNEL_MANIFEST = {
  id: "slack-channel",
  name: "Slack DM",
  category: "Messaging",
  description: "Connect a dedicated owner-only Slack DM via Socket Mode. Reviews stay in Unswitch.",
  tags: ["messages", "slack", "dm", "socket-mode"],
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  scheduledDefault: meta.defaultScheduled,
  modelDisclosureCategory: meta.modelDisclosureCategory,
  externalDestination: meta.externalDestination,
  about:
    "Separate from the Slack connector. Uses broker-held bot and app tokens with outbound Socket Mode. Only the bound owner DM can start a fresh restricted chat.",
  does: [
    "Receives fresh original DMs from the explicitly enrolled Slack owner user ID.",
    "Sends generic review notices and disclosure-checked replies with link previews disabled.",
  ],
  examples: ["Start a private Slack DM task while this computer is awake."],
  adds: "No ambient permissions, workspace browsing, or approval grants via Slack.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
