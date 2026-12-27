import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import {
  OPENBUDGET_READS, openBudgetParameters, openBudgetPolicyKey, validateOpenBudgetRequest, type OpenBudgetRead,
} from "../../server/connectors/openbudget-operations.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { reviewPluginRead } from "../../server/connectors/plugin-consent.ts";
import type { Review, ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { commitSignedBrokerAction, signInOnHostOnly } from "../../server/security/gate.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { OPENBUDGET_MANIFEST } from "./manifest.ts";
import {
  cancelSignIn, currentConnection, disconnect, restoreConnection, setDisclosurePolicy, setPolicy, startSignIn, status, verifyConnection,
} from "./settings.ts";

const reads = {
  list_accounts: {
    label: "connector.openbudget.accounts",
    description: "List OpenBudget accounts, including bank, card and investment accounts, with institutions, account IDs and balances.",
  },
  search_transactions: {
    label: "connector.openbudget.transactions",
    description: "Search bank and card transactions by account and date range. For trades or dividends use openbudget_search_investment_transactions.",
  },
  search_investment_holdings: {
    label: "connector.openbudget.holdings",
    description: "Read synced and manual positions and values from OpenBudget Investor. Filter by accountId or ticker. Set includeClosed to include closed holdings.",
  },
  search_investment_transactions: {
    label: "connector.openbudget.investmentTransactions",
    description: "Search OpenBudget Investor activity including buys, sells, dividends, fees and contributions. Filter by accountId, ticker, startDate and endDate.",
  },
  list_available_investment_categories: {
    label: "connector.openbudget.investmentCategories",
    description: "List the available categories for holdings and investment activity in OpenBudget Investor.",
  },
} as const;

function reviewRead(name: OpenBudgetRead, raw: unknown, locale: string, ctx: ToolContext): Review {
  const t = translator(locale);
  const connection = status();
  if (!connection.connected) return { outcome: "refuse", reason: t("connector.openbudget.setup") };
  let args;
  try {
    args = validateOpenBudgetRequest(name, raw).args;
  } catch {
    return { outcome: "refuse", retryable: true, reason: t("connector.openbudget.invalid") };
  }
  const label = name === "search_investment_holdings" && args.includeClosed === true
    ? t("connector.openbudget.holdingsClosed") : t(reads[name].label);
  const ticker = typeof args.ticker === "string" ? [{
    label: t("connector.openbudget.ticker"), value: args.ticker, source: "argument" as const,
  }] : [];
  const period = args.startDate || args.endDate ? [{
    label: t("connector.openbudget.dates"), value: `${args.startDate ?? "…"} – ${args.endDate ?? "…"}`, source: "argument" as const,
  }] : [];
  return reviewPluginRead(ctx, "openbudget", {
    title: t("connector.read.allowOnce", { app: "OpenBudget" }),
    account: name === "list_available_investment_categories" ? undefined
      : typeof args.accountId === "string" ? args.accountId : t("connector.openbudget.all"),
    fields: [
      { label: t("connector.openbudget.requested"), value: label, source: "server" },
      ...ticker,
      ...period,
      { label: t("connector.read.permission"), value: t("connector.openbudget.disclosure"), source: "server" },
    ],
    ...jsonDetails({ operation: name, arguments: args }),
  }, openBudgetPolicyKey(name));
}

function readTool(name: OpenBudgetRead, locale: string): ToolSpec {
  const t = translator(locale);
  const label = t(reads[name].label);
  return {
    name: "openbudget_" + name, label, description: reads[name].description, app: "openbudget",
    parameters: openBudgetParameters[name], live: true, readsPrivateData: true, readsUntrustedExternal: true,
    running: () => label,
    review: (args, ctx) => reviewRead(name, args, locale, ctx),
    dispatchPolicyKey: () => JSON.stringify([currentConnection(), status()[openBudgetPolicyKey(name)]]),
    targetIdentity: async () => {
      const enrollment = await verifyConnection();
      if (!enrollment) throw new Error(t("connector.openbudget.setup"));
      return enrollment;
    },
    run: async (raw, ctx, signal) => {
      const enrollment = currentConnection();
      if (!enrollment || ctx.reviewedTarget !== enrollment) throw new Error(t("connector.openbudget.setup"));
      const request = validateOpenBudgetRequest(name, raw);
      const text = await getBrokerClient().call<string>("openbudget.callTool", { ...request, enrollment }, { signal });
      return { text: wrapUntrusted("openbudget", text, "OpenBudget"), summary: label };
    },
  };
}

export const openBudgetPlugin: BuiltInHarnessPlugin = {
  manifest: OPENBUDGET_MANIFEST,
  needsSetup: () => !currentConnection(),
  instructions: () => currentConnection() ? [
    "Use openbudget_list_accounts for accounts and balances, openbudget_search_transactions for bank and card activity. Never infer zero trades or missing holdings from banking results.",
    "OpenBudget Investor provides openbudget_search_investment_holdings for positions, openbudget_search_investment_transactions for trades, dividends and other activity, and openbudget_list_available_investment_categories for category names.",
    "Use only reported option details and prices. Give the valuation date or timestamp when available, flag missing timestamps and never describe synced prices as live quotes. Distinguish manual entries from synced records.",
    "Resolve account names using the account list. Ask if ambiguous. Use only returned account IDs and paging tokens. Keep all requested filters on every page. Never broaden a rejected query.",
    "Check all pages, dates and sync status for each requested account. Distinguish pending transactions, transfers, refunds and currencies when calculating totals. Report which accounts or periods were unavailable separately from empty results.",
    "If investment tools are missing, suggest checking Investor access and account sync in OpenBudget. Never assume a Plaid failure. If no accounts are linked, direct the user to link accounts in OpenBudget. This plugin is read-only. Never ask for credentials or tokens.",
  ].join("\n") : "To read bank or investment data, ask the user to open Skills & Plugins → OpenBudget, link accounts in OpenBudget and sign in on the computer running this app, not on a paired phone. Never request credentials in chat.",
  tools: ctx => OPENBUDGET_READS.map(name => readTool(name, ctx.locale)),
  onBrokerReady: restoreConnection,
  onToggle: async (_ctx, enabled) => { if (!enabled) await disconnect(); },
  onReset: disconnect,
  routes: () => {
    const router = new Hono();
    router.get("/status", async c => {
      await verifyConnection();
      return c.json(status());
    });
    router.post("/oauth/start", signInOnHostOnly("OpenBudget"), async c => {
      try {
        const authorizeUrl = await startSignIn((await optionalJsonObject(c))?.again === true);
        c.header("Cache-Control", "no-store");
        return c.json({ authorizeUrl });
      } catch {
        return c.json({ error: "OpenBudget sign-in could not start. Try again." }, 409);
      }
    });
    router.delete("/oauth/pending", c => {
      cancelSignIn();
      return c.json(status());
    });
    router.patch("/permissions", async c => {
      const body = await optionalJsonObject(c);
      const { readVersion, ...change } = body ?? {};
      const entries = Object.entries(change);
      const [key, policy] = entries[0] ?? [];
      if (entries.length === 1 && key === "disclosurePolicy" && (policy === "ask" || policy === "trust")) {
        if (!await setDisclosurePolicy(policy, readVersion)) return c.json({ error: "Refresh your OpenBudget connection and try again." }, 409);
        return c.json(status());
      }
      if (entries.length !== 1 || (key !== "readPolicy" && key !== "investmentReadPolicy") || (policy !== "each" && policy !== "allow")) {
        return c.json({ error: "Choose a valid OpenBudget read permission." }, 400);
      }
      if (!await setPolicy(policy, key, readVersion, () => commitSignedBrokerAction(c))) return c.json({ error: "Refresh your OpenBudget connection and try again." }, 409);
      return c.json(status());
    });
    router.delete("/connection", async c => {
      await disconnect();
      return c.json(status());
    });
    return router;
  },
};
