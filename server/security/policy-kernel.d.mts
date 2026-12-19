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

export type WasmActionKind = "send" | "share" | "delete" | "invite" | "write";

export function wasmClassifyActionName(input: {
  slug: string;
  known_app: boolean | null;
  prefix: number;
  args_mention_guests: boolean;
}): WasmActionKind | null;

export function wasmIsLastingAction(input: {
  slug: string;
  known_app: boolean | null;
  resolved_kind_is_read: boolean;
}): boolean;

export interface WasmAccountSpec {
  id: string;
  composio_id: string | null;
  status: string;
  connected_at: number | null;
}

export interface WasmStandingGrantSpec {
  kind: WasmActionKind;
  account_id: string;
  connected_at: number;
  sensitive_effect: string | null;
  sensitive_target: string | null;
}

export type WasmBuiltinVerdictOutcome =
  | "refuse-not-installed"
  | "refuse-disabled"
  | "refuse-disconnected"
  | "refuse-policy-deny"
  | "refuse-unknown-field"
  | "ask-unverified-unknown-content"
  | "refuse-read-only-unverified"
  | { "ask-unverified": { outbound: boolean } }
  | "ask-search-text-outbound"
  | "allow-inspect-read"
  | "allow"
  | "refuse-read-only"
  | "sensitive-allow"
  | { "sensitive-ask": { outbound: boolean } }
  | "ask-outbound"
  | "ask";

export interface WasmBuiltinConnectorInput {
  app: string;
  connector: string;
  conn_status: "not-installed" | "disabled" | "disconnected" | "ready";
  access: "read" | "ask" | "write";
  trusted_disclosure: boolean;
  review_actions: readonly WasmActionKind[];
  accounts: readonly WasmAccountSpec[];
  saved_standing: readonly WasmStandingGrantSpec[];
  account_selector: string | null;
  declared_known: boolean;
  declared_is_read: boolean;
  coverage: "verified" | "unknown-field" | "unknown-content" | "other";
  policy_hard_deny: boolean;
  policy_mention_warning: boolean;
  kind: WasmActionKind | null;
  reviews_search_text: boolean;
  has_any_seen: boolean;
  has_cross_source_seen: boolean;
  sensitive_scopes: readonly { effect: string; target: string | null }[] | null;
  lasting: boolean;
  has_alternate_account: boolean;
}

export interface WasmBuiltinConnectorOutput {
  outcome: WasmBuiltinVerdictOutcome;
  sensitive_allowed: boolean;
  sensitive_missing: WasmStandingGrantSpec[];
}

export function wasmEvaluateBuiltinConnector(input: WasmBuiltinConnectorInput): WasmBuiltinConnectorOutput;

export type WasmOtherAppVerdictOutcome =
  | "refuse-search-account-selector"
  | "refuse-web-deny"
  | "refuse-other-off"
  | "refuse-other-read-only"
  | { "ask-unknown-toolkit": { outbound: boolean } }
  | "refuse-other-apps-full"
  | "allow-other-chat"
  | { "ask-unverified-other": { outbound: boolean } }
  | "ask-search-outbound"
  | { "allow-search": { inspect_read: boolean } };

export interface WasmOtherAppInput {
  explicit_read: boolean;
  has_account_selector: boolean;
  web_hard_deny: boolean;
  web_mention_warning: boolean;
  restrictive_access: "none" | "off" | "read";
  has_toolkit: boolean;
  other_apps_full: boolean;
  saved_exists: boolean;
  saved_is_ask: boolean;
  saved_seen_positive: boolean;
  is_composio_search: boolean;
  lasting: boolean;
  kind: WasmActionKind | null;
  trusted_disclosure: boolean;
  unprompted_addr: boolean;
  cross_source: boolean;
  carries_private_data: boolean;
  live_delegation: boolean;
  has_chat_grant: boolean;
  reviews_search_text: boolean;
}

export function wasmEvaluateOtherApp(input: WasmOtherAppInput): WasmOtherAppVerdictOutcome;

export interface WasmFolderGrant {
  path: string;
  mode: "read" | "write";
  dev: string;
  ino: string;
  volume_uuid?: string;
  inactive?: boolean;
  source: "shared" | "icloud";
}

export interface WasmHostPermissionsValue {
  live_consent_version?: number;
  paused?: boolean;
  observer?: { prompt: boolean; typed: boolean; ghost: boolean; endpoint: string };
  folders: WasmFolderGrant[];
  desktop: boolean;
  read_only?: boolean;
  full_control?: boolean;
  commit_gate?: boolean;
  physical?: boolean;
  live_streaming?: boolean;
  blocked?: string[];
}

export function wasmIntersectHostPermissions(input: {
  previous: WasmHostPermissionsValue;
  next: WasmHostPermissionsValue;
  is_win32: boolean;
  case_insensitive_fs: boolean;
}): WasmHostPermissionsValue;

export type AuthorizationSnapshot = Readonly<{
  action: string;
  target: string;
  accounts: string;
  policy: string;
  disclosure: string;
  schedule: string;
  mode: "interactive" | "scheduled-manual" | "unattended";
}>;

export function wasmCurrentAuthorization(approved: AuthorizationSnapshot, live: AuthorizationSnapshot, now: number, expires: number): boolean;
