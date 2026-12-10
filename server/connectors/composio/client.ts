import { LOCAL_USER, user } from "../../store/db.ts";
// Broker-backed MCP transport & cached tool catalog for Composio Connect.

import type { Tool } from "@earendil-works/pi-mcp";
import { getBrokerClient } from "../../broker/client.ts";
import { classifyFailure, ensureSignedIn, SignInError } from "../../engine/renewal.ts";
import { wrapUntrusted } from "../../security/untrusted-text.ts";
import { extractComposioError } from "./dispatch.ts";
import { onComposioAuthReset } from "./oauth.ts";

let toolCache: { at: number; tools: Tool[] } | null = null;
let refreshingTools: Promise<unknown> | null = null;

export async function dropClient(): Promise<void> {
  toolCache = null;
}

onComposioAuthReset(dropClient);

/** One plain sentence for a Composio failure. Sign-in problems follow the shared rules. */
export function plainComposioError(err: unknown): Error {
  if (err instanceof SignInError) {
    return new Error(
      err.problem === "expired"
        ? "Your Composio sign-in has expired. Sign in to Composio again under Connections."
        : "Composio could not be reached to renew your sign-in. Check your internet connection and try again.",
    );
  }
  const text = err instanceof Error ? err.message : String(err);
  if (classifyFailure(text) === "unreachable") return new Error("Composio could not be reached. Check your internet connection and try again.");
  const summary = extractComposioError(text, 400);
  if (!summary) return new Error("Composio reported a problem.");
  return new Error(wrapUntrusted("composio-error", summary, "Composio"));
}

async function fetchTools(): Promise<Tool[]> {
  const tools = await getBrokerClient().call<Tool[]>("composio.listTools");
  toolCache = { at: Date.now(), tools };
  return tools;
}

/**
 * Composio's meta-tool list rarely changes. Once loaded, chats use the cached copy immediately
 * and stale copies refresh in the background so replies are never delayed.
 */
export async function listComposioTools(): Promise<Tool[]> {
  if (!toolCache) return fetchTools();
  if (Date.now() - toolCache.at > 10 * 60_000 && !refreshingTools) {
    refreshingTools = fetchTools()
      .catch(() => undefined)
      .finally(() => {
        refreshingTools = null;
      });
  }
  return toolCache.tools;
}

export async function callComposioTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; structured: unknown }> {
  try {
    if (user(LOCAL_USER).composioSignOutPending) throw new Error("Finish signing out of Composio in Connections.");
    await ensureSignedIn("composio");
    return await getBrokerClient().call<{ text: string; structured: unknown }>(
      "composio.callTool",
      { name, args },
      { signal },
    );
  } catch (err) {
    throw plainComposioError(err);
  }
}
