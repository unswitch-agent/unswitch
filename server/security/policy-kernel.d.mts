export function isPolicyKernelLoaded(): boolean;

export function wasmIsPrivateOrReservedIp(rawIp: string): boolean;

export interface WasmWebEvalInput {
  origin: string;
  href: string;
  hostname: string;
  pathname: string;
  method: string;
  rules: readonly { target: string; scope: "site" | "url"; access: "read" | "write"; decision: "allow" | "deny" }[];
  services: readonly { app: string; target: string; name: string }[];
  removed: readonly string[];
}

export type WasmWebEvalDecision =
  | { decision: "allow" | "review" }
  | { decision: "deny"; reason: string; source: "connector" | "user-rule" };

export function wasmEvaluateWebRules(input: WasmWebEvalInput): WasmWebEvalDecision;

export interface WasmCommitKeySpec {
  had_initial: boolean;
  has_next: boolean;
  has_restriction: boolean;
}

export type WasmKeyDisposition = "keep-initial" | "keep-absent" | "delete" | "apply-next" | "apply-restriction";

export function wasmPlanPermissionCommit(input: {
  keys: readonly WasmCommitKeySpec[];
  persist_ok: boolean;
}): { committed: boolean; dispositions: WasmKeyDisposition[] };

export function wasmIsSecretFile(target: string, isWin32: boolean, insideGitStorage: boolean): boolean;

export function wasmIsAutoRunOrScript(target: string, isWin32: boolean): boolean;

export interface WasmHostWriteInput {
  target: string;
  relative_name: string;
  is_win32: boolean;
  grant_mode: string;
  write_policy: string | null;
  allow_untrusted_updates: boolean;
  operation: string;
  directory: boolean;
  empty: boolean;
  existing_mode: number;
  notes: boolean;
  allow_office_binary: boolean;
  source_path: string | null;
  external_untrusted_read: boolean;
  existing_target: boolean;
  inside_git_storage: boolean;
  has_content: boolean;
  note_content_safe: boolean;
  has_active_or_remote_markup: boolean;
}

export type WasmHostWriteDecision =
  | { outcome: "allow" | "ask" }
  | { outcome: "refuse"; reason: string };

export function wasmDecideHostWrite(input: WasmHostWriteInput): WasmHostWriteDecision;
