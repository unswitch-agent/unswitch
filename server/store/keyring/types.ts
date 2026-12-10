import type { KeyringBackend } from "../../../shared/types.ts";

export type { KeyringBackend };

export interface KeyringStatus {
  backend: KeyringBackend;
  detail: string;
}

export type KeyLoadResult =
  | { status: "ok"; key: string }
  | { status: "not-found" }
  | { status: "error"; detail: string };

export interface KeyringDriver {
  readonly backend: Exclude<KeyringBackend, "env" | "file-fallback">;
  readonly label: string;
  available(): boolean;
  loadKey(service: string, account: string, dataDir: string): KeyLoadResult;
  saveKey(service: string, account: string, keyHex: string, dataDir: string, options?: { overwrite?: boolean }): boolean;
  deleteKey(service: string, account: string, dataDir: string): void;
}
