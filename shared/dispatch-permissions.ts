import type { AccountChange, AccountChanges } from "./account-changes.ts";
import type { EventReview } from "./event-review.ts";
import type { AppId, HealthProvider } from "./types/connections.ts";

/** Internal receipt for synchronizing the matching policy after a signed broker decision. */
export type ReadReceipt = { app: AppId; fingerprint: string; connectedAt?: number; providerScope?: string }
  | AccountChanges
  | { app: HealthProvider }
  | { app: "browser"; origin: string; permission: import("./browser-navigation.ts").BrowserSiteUse }
  | { app: "openbudget"; enrollment: string; policyKey: "readPolicy" | "investmentReadPolicy" };

/** Only displayable review data crosses the broker boundary. One-time previews never enter saved permissions. */
export interface DispatchPermission {
  id: string;
  provider: string;
  purpose: string;
  category: string;
  model?: string;
  account?: string;
  /** The durable option covers account reads, even when the current operation is listed. */
  accountReads?: true;
  /** Where the saved choice applies. A row without it covers chats only, or the one task it names. */
  reach?: "everywhere" | "schedules" | "pages";
  /** A one-use broker action. Category contains the complete, inspected preview. */
  onceOnly?: true;
  /** What a one-use calendar change does, as the broker worked it out. Category still has the exact request. */
  event?: EventReview;
  /** The account changes that Always allow saves, on a review that offers it, or that a saved row covers. */
  changes?: { app: AppId; list: AccountChange[] };
  /** The action waiting for this answer. Shown on the card only, never saved with a site permission. */
  detail?: string;
  task?: string;
  /** The app this saved row belongs to. Presentation only. */
  app?: AppId | HealthProvider | "browser" | "openbudget";
  /** The connected account behind the shortened ID in `account`. Presentation only. */
  accountName?: string;
  /** Presentation only. Never persisted or used to authorize access. */
  chatId?: string;
  /** Only a click on the computer running Unswitch approves this. Any paired device may decline it. */
  computer?: true;
  /** Stands in for a review that only the tab which started Live Desktop can see and answer. */
  hidden?: true;
}
/** A signed answer repeats the whole card. One about an event has the event's file, so it can be long. */
export const isPermissionAnswer = (method: string, pathname: string) => method.toUpperCase() === "POST" && pathname === "/api/permissions/dispatch";
export const MAX_PERMISSION_ANSWER_BYTES = 256 * 1024;
/** Sent next to the stand-in, for the one tab it belongs to. */
export interface LivePermission { browserId: string; owner: string; sessionId: string; permission: DispatchPermission }
export type DispatchChoice = "once" | "always" | "deny";
export interface DispatchPermissions {
  pending: DispatchPermission | null;
  saved: DispatchPermission[];
  /** Connectors whose settings allow a read, or a routine edit under `edits`, that no saved row covers yet, so a card would still appear. */
  unconfirmed?: { chats: string[]; schedules: string[]; edits: string[] };
}
