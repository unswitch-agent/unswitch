import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const capabilities = PLUGIN_CAPABILITY_META.signal;

export const SIGNAL_MANIFEST = {
  id: "signal",
  name: "Signal",
  category: "Communication",
  description: "Find chats and read recent text messages from one Signal account linked to signal-cli on this computer.",
  tags: ["Signal", "messages", "chats", "inbox", "signal-cli"],
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  scheduledDefault: capabilities.defaultScheduled,
  modelDisclosureCategory: capabilities.modelDisclosureCategory,
  externalDestination: capabilities.externalDestination,
  about: "Install the unofficial signal-cli client and Java in Unswitch. Scan a QR code with your phone to link this computer.",
  does: [
    "Lists recent conversations and reads text from the account you select.",
    "Skips disappearing and view-once messages. The service cannot retrieve your full history.",
    "Asks before each read by default. Results may go to your selected model and be saved in this chat.",
  ],
  examples: [
    "Which Signal chats have recent messages?",
    "Look for lunch plans in my recent Signal messages.",
  ],
  adds: "Read-only access in regular chats. Unswitch cannot send Signal messages or read them on a schedule.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
