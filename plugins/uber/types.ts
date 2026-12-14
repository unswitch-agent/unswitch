import type { ReadPolicy } from "../../shared/types.ts";

export interface UberStatus {
  connected: boolean;
  profile?: string;
  label?: string;
  external?: boolean;
  readPolicy: ReadPolicy;
  readVersion?: string;
  setup?: {
    phase: "installing" | "ready" | "waiting" | "error";
    percent?: number;
    code?: "unavailable" | "unsupported" | "auth" | "failed";
  };
}
