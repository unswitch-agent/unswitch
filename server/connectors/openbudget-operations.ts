// Shared by the plugin and the vault broker. Only these reads from
// https://github.com/markets-ai/openbudget-mcp are available, even with write scopes.
import type { Tool } from "@earendil-works/pi-mcp";
import { bool, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { asRecord, isRecord } from "../../shared/record.ts";

export const OPENBUDGET_READS = [
  "list_accounts", "search_transactions",
  "search_investment_holdings", "search_investment_transactions", "list_available_investment_categories",
] as const;
export type OpenBudgetRead = (typeof OPENBUDGET_READS)[number];

export function openBudgetPolicyKey(name: OpenBudgetRead) {
  return name === "list_accounts" || name === "search_transactions" ? "readPolicy" : "investmentReadPolicy";
}

const search = {
  accountId: opt(str({ pattern: "^[A-Za-z0-9_-][A-Za-z0-9._:-]*$", maxLength: 160,
    description: "One ID from list_accounts. Omit to search across accounts." })),
  limit: opt(int({ minimum: 1, maximum: 100, description: "Maximum records to fetch in one page." })),
  offset: opt(int({ minimum: 0, maximum: 1_000_000, description: "Number of records to skip for offset-based pages." })),
  cursor: opt(str({ pattern: "^[A-Za-z0-9_+.=/~-]+$", maxLength: 1024,
    description: "Next cursor from the previous response with the same filters. Omit offset when using a cursor." })),
};
const dates = {
  startDate: opt(str({ format: "date", description: "Start of the requested date range (YYYY-MM-DD)." })),
  endDate: opt(str({ format: "date", description: "End of the requested date range (YYYY-MM-DD)." })),
};
const investments = {
  ...search,
  ticker: opt(str({ pattern: "^[A-Za-z0-9^][A-Za-z0-9.^:/_ -]*$", maxLength: 64,
    description: "One ticker symbol. Omit to include positions without a ticker." })),
};
const holdings = {
  ...investments,
  includeClosed: opt(bool({ description: "Include closed positions when requested. Omit for the provider default." })),
};

export const openBudgetParameters = {
  list_accounts: obj({}),
  search_transactions: obj({ ...search, ...dates }),
  search_investment_holdings: obj(holdings),
  search_investment_transactions: obj({ ...investments, ...dates }),
  list_available_investment_categories: obj({}),
};
const checks = {
  list_accounts: compile(openBudgetParameters.list_accounts),
  search_transactions: compile(openBudgetParameters.search_transactions, { formats }),
  search_investment_holdings: compile(openBudgetParameters.search_investment_holdings),
  search_investment_transactions: compile(openBudgetParameters.search_investment_transactions, { formats }),
  list_available_investment_categories: compile(openBudgetParameters.list_available_investment_categories),
};

export function validateOpenBudgetRequest(name: unknown, args: unknown): { name: OpenBudgetRead; args: Record<string, unknown> } {
  const read = OPENBUDGET_READS.find(id => id === name);
  if (!read) throw new Error("Unsupported OpenBudget operation.");
  if (!isRecord(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Object.values(args).includes(undefined) || !checks[read].check(args)) {
    throw new Error("Check the OpenBudget read parameters and use YYYY-MM-DD for dates.");
  }
  if ("startDate" in args && "endDate" in args &&
      typeof args.startDate === "string" && typeof args.endDate === "string" && args.startDate > args.endDate) {
    throw new Error("The OpenBudget start date must be on or before the end date.");
  }
  if (args.cursor !== undefined && args.offset !== undefined) throw new Error("Use either an OpenBudget cursor or an offset.");
  return { name: read, args: { ...args } };
}

// OpenBudget publishes the exact schema through authenticated tools/list.
// Only map known equivalents. Dropping a filter could return a different account's data.
const providerFields: Record<keyof typeof holdings | keyof typeof dates, string[]> = {
  accountId: ["accountId", "account_id", "accountIds", "account_ids"],
  ticker: ["ticker", "tickerSymbol", "ticker_symbol", "tickers"],
  includeClosed: ["includeClosed", "include_closed", "includeClosedPositions", "include_closed_positions"],
  startDate: ["startDate", "start_date", "dateFrom", "date_from", "fromDate", "from_date", "from"],
  endDate: ["endDate", "end_date", "dateTo", "date_to", "toDate", "to_date", "to"],
  limit: ["limit", "pageSize", "page_size"],
  offset: ["offset", "skip"],
  cursor: ["cursor", "pageToken", "page_token"],
};

// Never compile remote schemas or patterns in the broker. Inspect only the
// selected fields, including common nullable unions and single-ID lists.
function acceptsField(schema: unknown, value: unknown, depth = 0): boolean {
  const field = asRecord(schema);
  if (!field || depth > 3) return false;
  const choices = field.anyOf ?? field.oneOf;
  if (Array.isArray(choices)) return choices.length <= 4 && choices.some(c => acceptsField(c, value, depth + 1));
  const types = Array.isArray(field.type) ? field.type : [field.type];
  if (types.length > 4) return false;
  if (typeof value === "boolean") return types.includes("boolean");
  if (typeof value === "number") {
    return (types.includes("integer") || types.includes("number")) &&
      (typeof field.minimum !== "number" || value >= field.minimum) &&
      (typeof field.maximum !== "number" || value <= field.maximum);
  }
  if (Array.isArray(value)) return types.includes("array") && acceptsField(field.items, value[0], depth + 1);
  return typeof value === "string" && types.includes("string") &&
    (typeof field.minLength !== "number" || value.length >= field.minLength) &&
    (typeof field.maxLength !== "number" || value.length <= field.maxLength);
}

export function validateOpenBudgetTool(request: ReturnType<typeof validateOpenBudgetRequest>, tools: readonly Tool[]): Record<string, unknown> {
  const matches = tools.filter(tool => tool.name === request.name);
  const tool = matches[0];
  if (!tool && openBudgetPolicyKey(request.name) === "investmentReadPolicy") {
    throw new Error("OpenBudget did not offer this investment read. Check Investor access for the connected profile.");
  }
  if (!tool || matches.length !== 1 || tool.annotations?.readOnlyHint === false || tool.annotations?.destructiveHint === true ||
      tool.inputSchema?.type !== "object") {
    throw new Error("OpenBudget did not offer the requested read-only tool.");
  }
  const properties = asRecord(tool.inputSchema.properties) ?? {};
  const { required } = tool.inputSchema;
  const wire: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(request.args)) {
    const key = providerFields[field as keyof typeof providerFields].find(k => Object.hasOwn(properties, k));
    if (!key) throw new Error(`OpenBudget does not support the requested ${field} filter. No data was requested.`);
    wire[key] = key === "accountIds" || key === "account_ids" || key === "tickers" ? [value] : value;
    if (!acceptsField(properties[key], wire[key])) throw new Error(`The ${field} filter does not match OpenBudget’s current format or limits.`);
  }
  if (required !== undefined && (!Array.isArray(required) || required.length > Object.keys(wire).length ||
      !required.every(k => typeof k === "string" && Object.hasOwn(wire, k)))) {
    throw new Error("OpenBudget requires additional filters for this read.");
  }
  return wire;
}

function subscriptionRequired(payload: unknown) {
  const details = asRecord(payload);
  return payload === "subscription_required" || details?.code === "subscription_required" ||
    details?.error === "subscription_required" || asRecord(details?.error)?.code === "subscription_required";
}

function readFailure(name: OpenBudgetRead, payload: unknown) {
  if (subscriptionRequired(payload)) {
    return new Error(openBudgetPolicyKey(name) === "investmentReadPolicy"
      ? "Check the OpenBudget Investor subscription for the connected profile before trying again."
      : "Check your subscription in OpenBudget before trying again.");
  }
  return new Error("OpenBudget could not complete this read. Check the connection and retry.");
}

function parsePayload(data: unknown): unknown {
  if (typeof data === "string" && /^\s*(?:\[|\{)/.test(data)) {
    try {
      return JSON.parse(data);
    } catch {
      throw new Error("OpenBudget returned incomplete data.");
    }
  }
  return data;
}

function checkedPayload(name: OpenBudgetRead, payload: unknown): string {
  const data = parsePayload(payload);
  const envelope = asRecord(data);
  if (subscriptionRequired(data) ||
      envelope?.error || envelope?.success === false || envelope?.isError || envelope?.partial ||
      (Array.isArray(envelope?.errors) && envelope.errors.length)) {
    throw readFailure(name, data);
  }
  if (typeof data === "string") return data;
  if (!envelope && !Array.isArray(data)) throw new Error("OpenBudget returned an unexpected response.");
  return JSON.stringify(data, (key, value) =>
    /^(?:_meta|authorization|access_?token|refresh_?token|client_?secret)$/i.test(key) ? undefined : value);
}

/** Return only the data. Never forward raw provider errors, auth challenges or remote resources. */
export function openBudgetResult(name: OpenBudgetRead, result: unknown): string {
  const response = asRecord(result);
  if (!response || response.isError || response.error || !Array.isArray(response.content)) {
    // Some MCP peers put only a JSON error in the first text block.
    const first = Array.isArray(response?.content) ? response.content[0] : undefined;
    const error = response?.structuredContent ?? (first?.type === "text" ? first.text : response);
    throw readFailure(name, parsePayload(error));
  }
  const text = response.structuredContent != null
    ? checkedPayload(name, response.structuredContent)
    : response.content.map(block => {
      if (block?.type !== "text" || typeof block.text !== "string") throw new Error("OpenBudget returned unsupported content.");
      return checkedPayload(name, block.text);
    }).join("\n");
  if (!text.trim()) throw new Error("OpenBudget returned no data.");
  if (text.length > 100_000) {
    if (name === "search_investment_holdings") {
      throw new Error("OpenBudget returned too many holdings. Retry with a smaller limit.");
    }
    throw new Error(name === "search_transactions" || name === "search_investment_transactions"
      ? "OpenBudget returned too many transactions. Retry with a smaller limit or a narrower date range."
      : "OpenBudget returned too much account data to display safely.");
  }
  return text;
}
