import type { ReadPolicy } from "../../shared/types.ts";

export interface SignalAccount {
  id: string;
  label: string;
}

export interface SignalStatus {
  connected: boolean;
  readPolicy: ReadPolicy;
  readVersion?: string;
  accounts: SignalAccount[];
  managed?: boolean;
  installed?: boolean;
  unsupported?: boolean;
  problem?: boolean;
  setup?: SignalSetup;
}

export type SignalSetup =
  | { phase: "installing"; percent: number }
  | { phase: "pairing"; uri?: string }
  | { phase: "error" };
