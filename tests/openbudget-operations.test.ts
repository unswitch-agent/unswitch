import assert from "node:assert/strict";
import { it } from "node:test";
import type { Tool } from "@earendil-works/pi-mcp";
import {
  OPENBUDGET_READS,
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

it("OpenBudget restricts both review and delivery to two closed reads", () => {
  assert.deepEqual(OPENBUDGET_READS, ["list_accounts", "search_transactions"]);
  assert.deepEqual(validateOpenBudgetTool(validateOpenBudgetRequest("list_accounts", {}), [accounts, transactions]), {});
  assert.deepEqual(validateOpenBudgetTool(request({}), [transactions]), {});
  for (const name of ["create_transaction", "delete_transaction", "update_transaction", "upsert_budget", "get_transactions",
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
