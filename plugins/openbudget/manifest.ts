import { BRAND } from "../../shared/brand.ts";
import { PLUGIN_CAPABILITY_META } from "../../shared/capabilities.ts";
import { loadPluginLocales } from "../../server/core/plugin-locales.ts";
import type { BuiltInPluginManifest } from "../../server/core/plugins.ts";

const capabilities = PLUGIN_CAPABILITY_META.openbudget;

export const OPENBUDGET_MANIFEST = {
  id: "openbudget",
  name: "OpenBudget",
  category: "Finance",
  description: "Check balances and review transactions across your linked bank accounts with one OpenBudget sign-in.",
  tags: ["banking", "transactions", "accounts", "spending", "balances", "budget"],
  version: "1.0.0",
  publisher: BRAND.id,
  requires: [],
  defaultEnabled: false,
  hasSettings: true,
  scheduledDefault: capabilities.defaultScheduled,
  modelDisclosureCategory: capabilities.modelDisclosureCategory,
  externalDestination: capabilities.externalDestination,
  about: "Link your banks in OpenBudget and sign in here. OpenBudget supports US institutions and requires a subscription after its trial.",
  does: [
    "Lists accounts and balances across your linked banks and cards.",
    "Reads transactions for one account or across accounts. You can ask about a specific date range.",
    "Asks before each read unless you choose Always allow. This covers all accounts linked to your OpenBudget profile.",
  ],
  examples: [
    "Which bank accounts do I have linked?",
    "Show my checking account transactions for last week.",
    "How much did I spend on groceries across my cards last month?",
  ],
  adds: "Read-only access. This plugin cannot edit transactions, change accounts or move money.",
  locales: loadPluginLocales(import.meta.url),
} satisfies BuiltInPluginManifest;
