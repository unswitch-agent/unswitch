import type { AppId } from "../../../shared/types.ts";
import { user } from "../../store/db.ts";
import { appForSlug, type PlannedCall } from "../access.ts";
import { humanise } from "../review-card.ts";
import { resolveAccountLabel } from "./account-review.ts";
import { plannedCalls } from "./dispatch.ts";

/** What each Composio tool is called in a chat, and what the chat says while it runs. */
export const TOOL_LABELS: Record<string, string> = {
  COMPOSIO_SEARCH_TOOLS: "Find the right tools",
  COMPOSIO_GET_TOOL_SCHEMAS: "Check how to use them",
  COMPOSIO_MULTI_EXECUTE_TOOL: "Work in your apps",
  COMPOSIO_MANAGE_CONNECTIONS: "Check your connected apps",
  COMPOSIO_WAIT_FOR_CONNECTIONS: "Wait for the connection",
};

export function runningLabel(userId: string, name: string, args: Record<string, unknown>, appNames: Map<AppId, string>): string {
  if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
    let calls: PlannedCall[] = [];
    try {
      calls = plannedCalls(args);
    } catch {
      // Only a label; malformed calls are refused by reviewFor.
    }
    if (!calls.length) return "Working in your apps";
    const first = calls[0];
    const app = appForSlug(first.slug, user(userId).knownComposioToolkits);
    const where = app ? appNames.get(app) : undefined;
    const acct = resolveAccountLabel(userId, app, first.account);
    const action = humanise(where ? first.slug.split("_").slice(first.slug.toUpperCase().startsWith("ONE_DRIVE") ? 2 : 1).join("_") : first.slug);
    const prefix = where ? `${where}${acct ? ` (${acct})` : ""}: ` : "";
    return `${prefix}${action}${calls.length > 1 ? ` and ${calls.length - 1} more` : ""}`;
  }
  if (name === "COMPOSIO_SEARCH_TOOLS") return "Finding the right tools";
  if (name === "COMPOSIO_GET_TOOL_SCHEMAS") return "Checking how to use them";
  if (name === "COMPOSIO_MANAGE_CONNECTIONS") return "Checking your connected apps";
  return "Waiting for you to finish connecting";
}
