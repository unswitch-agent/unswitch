import type { AppId, HealthProvider } from "./types/connections.ts";

/** Internal receipt for synchronizing the matching policy after a signed broker decision. */
export type ReadReceipt = { app: AppId; fingerprint: string; connectedAt?: number; providerScope?: string }
  | { app: HealthProvider };

/** Only displayable scope data crosses the broker boundary. Never send enrollment hashes or request bodies. */
export interface DispatchPermission {
  id: string;
  provider: string;
  purpose: string;
  category: string;
  model?: string;
  account?: string;
  /** The durable option covers account reads, even when the current operation is listed. */
  accountReads?: true;
  task?: string;
  /** Presentation only. Never persisted or used to authorize access. */
  chatId?: string;
}
export type DispatchChoice = "once" | "always" | "deny";
export interface DispatchPermissions {
  pending: DispatchPermission | null;
  saved: DispatchPermission[];
}
