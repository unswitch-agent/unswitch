import assert from "node:assert/strict";
import { it } from "node:test";
import type { Tool } from "@earendil-works/pi-mcp";
import {
  OPENBUDGET_READS,
  openBudgetPolicyKey,
  openBudgetResult,
  validateOpenBudgetRequest,
  validateOpenBudgetTool,
} from "../server/connectors/openbudget-operations.ts";

// Synthetic authenticated MCP tool lists, independent of the plugin's local parameter schemas.
const accounts: Tool = { name: "list_accounts", inputSchema: { type: "object", properties: {} } };
const transactions: Tool = {
  name: "search_transactions",
  annotations: { readOnlyHint: true, destructiveHint: false },
  inputSchema: {
    type: "object",
    properties: {
      accountId: { type: "string" },
      startDate: { type: "string", format: "date" },
      endDate: { type: "string", format: "date" },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      offset: { type: "integer", minimum: 0 },
      query: { type: "string" },
    },
  },
};
const range = { startDate: "2024-02-01", endDate: "2024-02-29" };
const request = (args: unknown) => validateOpenBudgetRequest("search_transactions", args);
const holdings = "search_investment_holdings";
const activity = "search_investment_transactions";
const categories = "list_available_investment_categories";
const investmentReads = [holdings, activity, categories] as const;

it("OpenBudget restricts review and delivery to separate banking and investment reads", () => {
  assert.deepEqual(OPENBUDGET_READS.filter(name => openBudgetPolicyKey(name) === "readPolicy"), ["list_accounts", "search_transactions"]);
  assert.deepEqual(OPENBUDGET_READS.filter(name => openBudgetPolicyKey(name) === "investmentReadPolicy"), investmentReads);
  assert.deepEqual(validateOpenBudgetTool(validateOpenBudgetRequest("list_accounts", {}), [accounts, transactions]), {});
  assert.deepEqual(validateOpenBudgetTool(request({}), [transactions]), {});
  for (const name of ["create_transaction", "delete_transaction", "update_transaction", "upsert_budget", "get_transactions",
    "create_investment_holding", "update_investment_holding", "delete_investment_holding",
    "create_investment_transaction", "update_investment_transaction", "delete_investment_transaction",
    "list_accounts ", "SEARCH_TRANSACTIONS", "constructor", null]) assert.throws(() => validateOpenBudgetRequest(name, {}));
  assert.throws(() => validateOpenBudgetRequest("list_accounts", { accountId: "fixture_checking" }));
  for (const args of [
    null, [], "text", { accountId: ["fixture_checking"] }, { accountId: "" }, { accountId: "person@example.test" },
    { accountId: "x".repeat(161) }, { query: "shopping" }, { cursor: "https://example.test" }, { cursor: "next", offset: 0 },
    { startDate: "2025-02-29" }, { ...range, startDate: "2024-03-01" }, { endDate: "2024-02-29T12:00:00Z" },
    { offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 101 }, { limit: "10" },
    { access_token: "fixture" }, { tool: "delete_transaction" }, { filters: { user: "fixture" } }, { limit: undefined },
    JSON.parse('{"__proto__":{"accountId":"fixture"}}'),
  ]) assert.throws(() => request(args));
});

it("OpenBudget only accepts filters relevant to each investment read", () => {
  for (const name of investmentReads) {
    assert.deepEqual(validateOpenBudgetRequest(name, {}), { name, args: {} });
    assert.throws(() => validateOpenBudgetRequest(name, { tool: "update_investment_transaction" }));
    assert.throws(() => validateOpenBudgetRequest(name, { accountId: "" }));
    assert.throws(() => validateOpenBudgetRequest(name, { ticker: "FIX\nTURE" }));
    assert.throws(() => validateOpenBudgetRequest(name, { offset: 0, cursor: "next" }));
  }
  assert.throws(() => validateOpenBudgetRequest(categories, { accountId: "fixture_brokerage" }));
  assert.throws(() => validateOpenBudgetRequest(holdings, range));
  assert.throws(() => validateOpenBudgetRequest(holdings, { includeClosed: "true" }));
  assert.throws(() => validateOpenBudgetRequest(activity, { includeClosed: false }));
  assert.throws(() => validateOpenBudgetRequest(activity, { startDate: "2025-02-29" }));
  assert.throws(() => validateOpenBudgetRequest(activity, { ...range, endDate: "2024-01-01" }));
  assert.throws(() => request({ ticker: "EXMP" }));
});

it("investment reads preserve explicit filters, provider defaults and paging without substituting bank tools", () => {
  const tools: Tool[] = [
    accounts, transactions,
    { name: holdings, annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {
      accountId: { type: "string" }, ticker: { type: "string" }, includeClosed: { type: "boolean", default: false },
      offset: { type: "integer", minimum: 0 }, limit: { type: "integer", maximum: 25, default: 10 },
    } } },
    { name: activity, inputSchema: { type: "object", properties: {
      account_ids: { type: "array", items: { type: "string" } }, ticker_symbol: { type: ["string", "null"] },
      start_date: { type: "string" }, end_date: { type: "string" }, cursor: { type: "string" },
    } } },
    { name: categories, inputSchema: { type: "object", properties: {} } },
    { name: "create_investment_holding", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
  ];
  for (const name of investmentReads) {
    const read = validateOpenBudgetRequest(name, {});
    assert.deepEqual(validateOpenBudgetTool(read, tools), {});
    assert.throws(() => validateOpenBudgetTool(read, [accounts, transactions]), /Investor/);
    const tool = tools.find(tool => tool.name === name)!;
    assert.throws(() => validateOpenBudgetTool(read, [...tools, tool]), /read-only/);
    assert.throws(() => validateOpenBudgetTool(read, [{ ...tool, annotations: { destructiveHint: true } }]), /read-only/);
  }
  const filters = { accountId: "fixture_brokerage", ticker: "EXMP" };
  const positions = { ...filters, includeClosed: true, limit: 25, offset: 25 };
  assert.deepEqual(validateOpenBudgetTool(validateOpenBudgetRequest(holdings, positions), tools), positions);
  assert.throws(() => validateOpenBudgetTool(validateOpenBudgetRequest(holdings, { ...positions, limit: 26 }), tools), /limit/);
  assert.throws(() => validateOpenBudgetTool(validateOpenBudgetRequest(activity, { ...filters, limit: 10 }), tools), /limit/);
  assert.deepEqual(validateOpenBudgetTool(validateOpenBudgetRequest(activity, { ...filters, ...range, cursor: "next_" }), tools), {
    account_ids: [filters.accountId], ticker_symbol: filters.ticker, start_date: range.startDate, end_date: range.endDate, cursor: "next_",
  });
});

it("investment results retain option details, valuation dates, mixed sources and trade paging", () => {
  const positions = {
    holdings: [
      { accountId: "fixture_brokerage", source: "plaid", quantity: 2, price: 5.5, priceAsOf: "2024-02-01",
        security: { ticker: "EXMP", option_contract: { contract_type: "call", expiration_date: "2024-02-16",
          strike_price: 60, underlying_security_ticker: "EXMP" } } },
      { name: "Example property", source: "custom", value: 1100 },
    ],
    hasMore: false,
  };
  assert.deepEqual(JSON.parse(openBudgetResult(holdings, {
    content: [], structuredContent: { ...positions, _meta: { debug: true } },
  })), positions);
  const trades = { transactions: [{ type: "buy", ticker: "EXMP", quantity: 2, price: 5.5 }], nextCursor: "next_" };
  assert.deepEqual(JSON.parse(openBudgetResult(activity, { content: [{ type: "text", text: JSON.stringify(trades) }] })), trades);
  assert.equal(openBudgetResult(activity, { content: [], structuredContent: { transactions: [] } }), '{"transactions":[]}');
  for (const name of investmentReads) {
    for (const result of [
      { content: [], structuredContent: { error: { code: "subscription_required" }, message: "private_fixture" } },
      { isError: true, content: [{ type: "text", text: '{"code":"subscription_required","message":"private_fixture"}' }] },
    ]) assert.throws(() => openBudgetResult(name, result), (e: Error) => /Investor/.test(e.message) && !e.message.includes("private_fixture"));
    assert.throws(() => openBudgetResult(name, { content: [], structuredContent: { partial: true, transactions: [] } }), /could not/);
  }
  assert.throws(() => openBudgetResult(holdings, { content: [], structuredContent: ["x".repeat(100_000)] }), /smaller limit/);
});

it("OpenBudget maps filters per advertised schema and preserves account, range and page on the wire", () => {
  const standard = { ...range, accountId: "fixture_checking", limit: 20, offset: 0 };
  assert.deepEqual(validateOpenBudgetTool(request(standard), [accounts, transactions]), standard);
  const alternate: Tool = {
    name: "search_transactions",
    inputSchema: { type: "object", required: ["account_ids"], properties: {
      account_ids: { type: "array", items: { type: "string" } },
      start_date: { type: ["string", "null"] }, end_date: { type: "string" },
      page_size: { type: "number" }, page_token: { anyOf: [{ type: "null" }, { type: "string" }] },
    } },
  };
  const cursor = "next_page==";
  const next = request({ ...range, accountId: "fixture_savings", limit: 10, cursor });
  assert.deepEqual(validateOpenBudgetTool(next, [alternate]), {
    account_ids: ["fixture_savings"], start_date: range.startDate, end_date: range.endDate, page_size: 10, page_token: cursor,
  });
  assert.throws(() => validateOpenBudgetTool(request(range), [alternate]), /additional filters/);
  assert.throws(() => validateOpenBudgetTool(next, [transactions]), /cursor/);
  assert.throws(() => validateOpenBudgetTool(request({ limit: 51 }), [transactions]), /limit/);
});

it("OpenBudget never drops a requested filter or executes schema changes as instructions", () => {
  const read = request({ accountId: "fixture_checking" });
  const schema = (properties: Record<string, unknown>): Tool => ({ ...transactions, inputSchema: { type: "object", properties } });
  for (const tools of [
    [accounts], [transactions, transactions], [schema({})], [schema({ accountId: { type: "integer" } })],
    [schema({ accountId: { anyOf: Array(50).fill({ type: "string" }) } })],
    [{ ...transactions, annotations: { readOnlyHint: false } }],
    [{ ...transactions, annotations: { destructiveHint: true } }],
    [{ ...transactions, inputSchema: { ...transactions.inputSchema, required: ["apiKey"] } }],
  ]) assert.throws(() => validateOpenBudgetTool(read, tools));
  // The broker does not compile provider-supplied patterns.
  assert.deepEqual(validateOpenBudgetTool(read, [schema({ accountId: { type: "string", pattern: "[" } })]), read.args);
});

it("OpenBudget preserves distinct linked accounts and transaction pagination without exposing MCP metadata", () => {
  const rows = [
    { id: "fixture_checking", name: "Checking", balance: 50 },
    { id: "fixture_savings", name: "Savings", balance: 100 },
  ];
  const accountsResult = openBudgetResult("list_accounts", {
    content: [{ type: "text", text: "duplicate" }], structuredContent: { accounts: rows, _meta: { debug: true } },
  });
  assert.deepEqual(JSON.parse(accountsResult), { accounts: rows });
  const page = { transactions: [{ accountId: rows[0].id, amount: 12, pendingTransactionId: "pending_fixture" }],
    hasMore: true, nextCursor: "next_page==" };
  assert.deepEqual(JSON.parse(openBudgetResult("search_transactions", {
    content: [{ type: "text", text: JSON.stringify({ ...page, access_token: "fixture" }) }],
  })), page);
  assert.equal(openBudgetResult("search_transactions", { structuredContent: [], content: [] }), "[]");
  assert.equal(openBudgetResult("list_accounts", { content: [{ type: "text", text: "No linked accounts" }] }), "No linked accounts");
});

it("OpenBudget reports unavailable, partial and oversized reads as failures without echoing provider errors", () => {
  for (const result of [
    { content: [] }, { isError: true, content: [{ type: "text", text: "private_fixture" }] },
    { content: [{ type: "text", text: '{"success":false,"message":"private_fixture"}' }] },
    { content: [{ type: "text", text: '{"transactions":[' }] },
    { content: [{ type: "resource_link", uri: "https://example.test/private_fixture" }] },
    { content: [], structuredContent: { transactions: [], partial: true, errors: ["private_fixture"] } },
    { content: [], structuredContent: { transactions: ["x".repeat(100_000)] } },
  ]) assert.throws(() => openBudgetResult("search_transactions", result),
    (error: Error) => /OpenBudget/.test(error.message) && !error.message.includes("private_fixture"));
  assert.throws(() => openBudgetResult("list_accounts", {
    isError: true, content: [], structuredContent: { error: "subscription_required" },
  }), /subscription/);
});
