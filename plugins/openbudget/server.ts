import { Hono } from "hono";
import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import {
  OPENBUDGET_READS, openBudgetParameters, validateOpenBudgetRequest, type OpenBudgetRead,
} from "../../server/connectors/openbudget-operations.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import type { Review, ToolSpec } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { OPENBUDGET_MANIFEST } from "./manifest.ts";
import {
  cancelSignIn, currentConnection, disconnect, restoreConnection, setPolicy, startSignIn, status, verifyConnection,
} from "./settings.ts";

const descriptions = {
  list_accounts: "List linked OpenBudget bank accounts and cards with institution, account IDs and balances.",
  search_transactions: "Read transactions from OpenBudget. Use an accountId from the account list for a specific account, or omit for all accounts. Filter with startDate, endDate and page controls.",
};

function reviewRead(name: OpenBudgetRead, raw: unknown, locale: string): Review {
  const t = translator(locale);
  const { connected, readPolicy } = status();
  if (!connected) return { outcome: "refuse", reason: t("connector.openbudget.setup") };
  let args;
  try {
    args = validateOpenBudgetRequest(name, raw).args;
  } catch {
    return { outcome: "refuse", retryable: true, reason: t("connector.openbudget.invalid") };
  }
  if (readPolicy === "allow") return { outcome: "allow", readOnly: true };
  const label = t(name === "list_accounts" ? "connector.openbudget.accounts" : "connector.openbudget.transactions");
  const period = args.startDate || args.endDate ? [{
    label: t("connector.openbudget.dates"), value: `${args.startDate ?? "…"} – ${args.endDate ?? "…"}`, source: "argument" as const,
  }] : [];
  return {
    outcome: "ask",
    request: {
      app: "openbudget", kind: "read", readDuration: "once", noAlways: true, oneTimeReason: "account-read-policy",
      title: t("connector.read.allowOnce", { app: "OpenBudget" }),
      account: typeof args.accountId === "string" ? args.accountId : t("connector.openbudget.all"),
      fields: [
        { label: t("connector.openbudget.requested"), value: label, source: "server" },
        ...period,
        { label: t("connector.read.permission"), value: t("connector.openbudget.disclosure"), source: "server" },
      ],
      ...jsonDetails({ operation: name, arguments: args }),
    },
  };
}

function readTool(name: OpenBudgetRead, locale: string): ToolSpec {
  const t = translator(locale);
  const label = t(name === "list_accounts" ? "connector.openbudget.accounts" : "connector.openbudget.transactions");
  return {
    name: "openbudget_" + name, label, description: descriptions[name], app: "openbudget",
    parameters: openBudgetParameters[name], live: true, readsPrivateData: true, readsUntrustedExternal: true,
    running: () => label,
    review: args => reviewRead(name, args, locale),
    dispatchPolicyKey: () => JSON.stringify([currentConnection(), status().readPolicy]),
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
    "Use openbudget_list_accounts for linked banks, cards and balances. Use openbudget_search_transactions for spending and transaction history.",
    "Resolve account names using the account list. Ask if ambiguous. Use only returned account IDs and paging tokens. Keep the requested account and date filters on every page. Never broaden a rejected query.",
    "Use the requested period, check pagination and sync status, and distinguish pending transactions, transfers, refunds and currencies when calculating totals. Report incomplete coverage.",
    "If no accounts are linked, direct the user to link banks in OpenBudget. This plugin is read-only. Never ask for bank credentials or tokens.",
  ].join("\n") : "To read bank transactions, ask the user to open Skills & Plugins → OpenBudget, link banks in OpenBudget and sign in. Never request credentials in chat.",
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
    router.post("/oauth/start", async c => {
      try {
        const authorizeUrl = await startSignIn();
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
      if (!body || Object.keys(body).length !== 1 || (body.readPolicy !== "each" && body.readPolicy !== "allow")) {
        return c.json({ error: "Choose a valid OpenBudget read permission." }, 400);
      }
      if (!await setPolicy(body.readPolicy)) return c.json({ error: "Connect OpenBudget first." }, 409);
      return c.json(status());
    });
    router.delete("/connection", async c => {
      await disconnect();
      return c.json(status());
    });
    return router;
  },
};
