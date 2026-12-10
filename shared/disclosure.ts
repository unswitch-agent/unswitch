export type Exposure = "low" | "medium" | "high" | "uncertain";
export type ReviewerStatus = "unavailable" | "missing" | "preparing" | "ready" | "error";

export interface DisclosureInput {
  operation: string;
  destination: string | string[];
  outgoing: unknown;
  recentPrivateResult?: string;
  sources: string[];
  intent: string;
}
