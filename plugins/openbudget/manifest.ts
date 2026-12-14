import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const capabilities = PLUGIN_CAPABILITY_META.openbudget;

export const OPENBUDGET_MANIFEST = {
  id: "openbudget",
  name: "OpenBudget",
  category: "Finance",
  description: "Review balances, bank transactions and investments.",
  tags: ["banking", "transactions", "accounts", "spending", "balances", "budget", "investments", "brokerage", "holdings"],
  version: "1.1.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  scheduledDefault: capabilities.defaultScheduled,
  modelDisclosureCategory: capabilities.modelDisclosureCategory,
  externalDestination: capabilities.externalDestination,
  about: "Link your accounts in OpenBudget and sign in here. OpenBudget supports US institutions and requires a subscription after its trial.",
  does: [
    "Lists accounts and balances across your linked banks and cards.",
    "Reads transactions for one account or across accounts. You can ask about a specific date range.",
    "With Investor, reads holdings, activity and categories for linked investments and assets you added manually.",
    "Asks before each read by default. You can allow account and investment reads separately.",
  ],
  examples: [
    "Which bank accounts do I have linked?",
    "Show my checking account transactions for last week.",
    "Which positions do I hold in my brokerage accounts?",
    "Show my trades and dividends for last month.",
  ],
  adds: "Read-only access. This plugin cannot change records, place trades or move money.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
