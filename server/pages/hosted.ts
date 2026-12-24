// The Calendar and Inbox pages through the Composio connection the person already has. Only fixed operations: the vault checks
// each read against the page's own permission, and each change against the click that asked for it.
import { providerAccountSelector } from "../connectors/composio/account-routing.ts";
import { batchResults, record } from "../connectors/composio/batch-result.ts";
import { callComposioTool, listComposioTools } from "../connectors/composio/client.ts";
import { cleanRequest } from "../connectors/composio/index.ts";

const BATCH = "COMPOSIO_MULTI_EXECUTE_TOOL";
export type Row = Record<string, unknown>;
type Call = { slug: string; args: Row };
export type HostedRead = (calls: Call[]) => Promise<Row[]>;

async function steps(userId: string, account: string, calls: Call[], signal?: AbortSignal, call = callComposioTool, list = listComposioTools) {
  const selector = providerAccountSelector((await list()).find(tool => tool.name === BATCH)?.inputSchema);
  if (!selector) throw new Error("Composio does not say which account a request uses.");
  const planned = calls.map(({ slug, args }) => ({ slug, args, account }));
  const { structured } = await call(BATCH, cleanRequest(userId, planned, selector), signal);
  return batchResults(planned, structured);
}

/** Runs reads for one account. A step that failed, or whose answer can't be matched to it, fails the whole look. */
export function hostedReader(userId: string, account: string, signal?: AbortSignal, call = callComposioTool, list = listComposioTools): HostedRead {
  return async calls => (await steps(userId, account, calls, signal, call, list)).map(({ status, data }) => {
    if (status !== "confirmed" || !data) throw new Error("The account did not answer completely.");
    return data;
  });
}

/** Runs what the person just clicked, exactly as the vault expects it. */
export async function hostedChange(userId: string, account: string, calls: Call[], signal?: AbortSignal) {
  const done = await steps(userId, account, calls, signal);
  if (done.some(({ status }) => status === "failed")) throw new Error("The account refused this.");
  if (done.some(({ status }) => status !== "confirmed")) throw new Error("The account did not confirm this.");
}

export const text = (value: unknown) => typeof value === "string" ? value : "";
export const list = (data: Row, ...names: string[]): Row[] | undefined => {
  const found: unknown = names.map(name => data[name]).find(Array.isArray);
  return Array.isArray(found) ? found.flatMap((row: unknown): Row[] => { const item = record(row); return item ? [item] : []; }) : undefined;
};
