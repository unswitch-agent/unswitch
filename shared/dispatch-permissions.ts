import type { AppId, HealthProvider } from "./types/connections.ts";

/** Internal receipt for synchronizing the matching policy after a signed broker decision. */
export type ReadReceipt = { app: AppId; fingerprint: string; connectedAt?: number; providerScope?: string }
  | { app: HealthProvider };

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
  /** A one-use broker action. Category contains the complete, inspected preview. */
  onceOnly?: true;
  task?: string;
  /** Presentation only. Never persisted or used to authorize access. */
  chatId?: string;
}
export type DispatchChoice = "once" | "always" | "deny";
export interface DispatchPermissions {
  pending: DispatchPermission | null;
  saved: DispatchPermission[];
}
