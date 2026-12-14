import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const meta = PLUGIN_CAPABILITY_META.telegram;
export const TELEGRAM_MANIFEST = {
  id: "telegram", name: "Telegram", category: "Messaging",
  description: "Pair a private Telegram bot for text chat. Optionally read new messages delivered to the bot.",
  tags: ["messages", "bot", "groups", "channels", "secretary"],
  version: "1.0.0", publisher: BRAND.id, requires: [], defaultEnabled: false, hasSettings: true,
  scheduledDefault: meta.defaultScheduled, modelDisclosureCategory: meta.modelDisclosureCategory,
  externalDestination: meta.externalDestination,
  about: "Use a dedicated BotFather token. Only the paired private chat can start a request. Approvals stay in the app.",
  does: ["Replies to text messages from the paired account while this computer is running.",
    "With collection on, asks by default before reading recent group, channel or Secretary Mode messages."],
  examples: ["Which Telegram chats have new messages?", "Summarize the latest posts in my project channel."],
  adds: "No personal inbox history. Your bot can only see messages Telegram delivers to it.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
