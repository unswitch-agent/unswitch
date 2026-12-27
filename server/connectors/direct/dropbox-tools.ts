// What the reading and changing Dropbox tools share.
import { opt, str } from "@earendil-works/pi-schema";
import { getBrokerClient } from "../../broker/client.ts";
import type { Review, ToolContext } from "../../core/tools.ts";
import type { DropboxRequest } from "./dropbox-protocol.ts";
import { resolveDirectAccounts, type DirectAccountSecret } from "./store.ts";

export const app = "dropbox";
export const name = "Dropbox";
export const rpc = "direct.dropboxOp";
export type Args = Record<string, unknown>;
export const base = { app, live: true } as const;
export const accountParameter = opt(str({ description: "Dropbox account by ID, email or label. Required when several are connected." }));
export const account = (args: Args) => resolveDirectAccounts(app, name, args.account, { requireSingle: true })[0]!;
export const call = <T>(request: DropboxRequest, signal?: AbortSignal) => getBrokerClient().call<T>(rpc, request, { signal });
export const refuse = (err: unknown, retryable = false): Review =>
  ({ outcome: "refuse", reason: err instanceof Error ? err.message : "Check the Dropbox request.", ...(retryable ? { retryable } : {}) });

/** What Dropbox itself listed in a chat. Sending it back discloses nothing new, so it needs no text review. */
const listed = new Set<string>();
type Listed = "path" | "cursor" | "deleted-cursor";
const key = (selected: DirectAccountSecret, ctx: ToolContext, kind: Listed, value: string) =>
  JSON.stringify([ctx.chatId, selected.id, selected.connectedAt, kind, kind === "path" ? value.toLowerCase() : value]);
export function remember(...args: Parameters<typeof key>) {
  if (listed.size >= 20_000) listed.delete(listed.values().next().value!);
  listed.add(key(...args));
}
export const wasListed = (...args: Parameters<typeof key>) => listed.has(key(...args));
export function clearDropboxCaches() { listed.clear(); }
