export const CASE_INSENSITIVE_FS: boolean;
export const INVISIBLE_OR_BIDI_RE: RegExp;
export const SAFE_ENV_TEMPLATE_SUFFIXES: readonly string[];
export const SAFE_ENV_TEMPLATES: Set<string>;
export const SECRET_DIRS: Set<string>;
export const SECRET_BASENAMES: Set<string>;
export const SECRET_BACKUP_EXTENSIONS: readonly string[];
export const SECRET_KEY_SUFFIX_EXTENSIONS: readonly string[];
export const SECRET_EXTENSIONS: readonly string[];
export const SECRET_PREFIX_BASENAMES: readonly string[];
export const SECRET_GIT_BASENAMES: readonly string[];
export const PRIVATE_KEY_ALGORITHMS: readonly string[];
export const SECRET_NESTED_DIRS: readonly (readonly string[])[];
export const SECRET_NESTED_FILES: readonly { parents: readonly string[]; file: string }[];
export const SECRET_JSON_EXACT_SUFFIXES: readonly string[];
export const SECRET_JSON_RULES: readonly (
  | { kind: "prefix-sep"; first: string; second: string }
  | { kind: "contains"; word: string }
  | { kind: "prefix"; word: string }
  | { kind: "contains-sep"; first: string; second: string }
)[];
export const AUTO_RUN_DIRS: Set<string>;
export const AUTO_RUN_NESTED_PATHS: readonly (readonly string[])[];
export const AUTO_RUN_BASENAMES: readonly string[];
export const GIT_HOOKS: readonly string[];
export const SCRIPT_EXTENSIONS: readonly string[];
export const AGENT_NOTE_PREFIXES: readonly string[];
export const TOOL_CONFIG_NAMES: readonly string[];
export const WINDOWS_RESERVED_STEMS: readonly string[];
export const BUNDLE_EXTENSIONS: readonly string[];
export const TEXT_MARKUP_TYPES: readonly string[];
export const BUNDLE_DIR: RegExp;

export function hasUnsafePathChars(p: string): boolean;
export function slashes(p: string): string;
export function norm(p: string, caseInsensitive?: boolean): string;
export function foldName(name: string): string;
export function foldedSegments(p: string): string[];
export function inside(root: string, target: string, caseInsensitive?: boolean): boolean;
export function insideFolded(root: string, target: string): boolean;
/** The path of `target` below `root`, also when `root` is written with other case or accents. Null when it is not inside. */
export function relativeInside(root: string, target: string): string | null;
export function isPathWithin(paths: { parent: string; child: string }): boolean;
export function realTarget(target: string): string;
export function looksLikeGitStorage(dir: string): boolean;
export function insideGitStorage(target: string): boolean;
export function inGitFolder(target: string, caseInsensitive?: boolean): boolean;
export function isSecretFile(target: string): boolean;
export function folderRefusal(dir: string, grantPaths: string[], denied: string[]): string | null;
export function folderDestinationRefusal(dst: string, grantPaths: string[], denied: string[]): string | null;
export function bestGrant<T extends { path: string }>(grants: T[], target: string, caseInsensitive?: boolean): T | undefined;
export function isAutoRunOrScript(target: string): boolean;
export const HOST_WRITE_TYPES: ReadonlySet<string>;
export const NOTE_FILE_TYPES: ReadonlySet<string>;
export const OFFICE_BINARY_TYPES: ReadonlySet<string>;
export const MAX_HOST_WRITE_BYTES: number;
export function artifactWriteLimit(ext: string): number;
export function assertNoteMovePermissions(mode: number, sameVault: boolean): void;
export interface HostWriteOptions {
  path: string;
  grant: { path: string; mode: "read" | "write"; writePolicy?: "ask" | "never"; allowUntrustedUpdates?: boolean };
  operation?: "mkdir" | "rename" | "delete" | "write";
  directory?: boolean;
  empty?: boolean;
  existingMode?: number;
  notesRoot?: string;
  /** The caller already verified the file, as `files_save_artifact` does. */
  allowOfficeBinary?: boolean;
  /** Accept a Word, Excel or PowerPoint file only if inspecting `content` finds nothing wrong. */
  inspectOffice?: boolean;
  content?: string | Buffer;
  sourcePath?: string;
  externalUntrustedRead?: boolean;
  existingTarget?: boolean;
}
export type HostWriteDecision = { outcome: "refuse"; reason: string; retryable?: boolean } | { outcome: "allow" } | { outcome: "ask" };
export function decideHostWrite(options: HostWriteOptions): HostWriteDecision;
export function findObsidianRoot(startDir: string): string | null;
