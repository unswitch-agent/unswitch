import type { FolderGrant, SandboxEngine, SandboxLevel } from "../../../shared/types.ts";

export type GrantSpec = Pick<FolderGrant, "path" | "mode">;

/** How many closed and how many read-only folders the broker accepts for one file helper. */
export const MAX_EXTRA_RESTRICTIONS = 16;

export interface SandboxStatus {
  /** "os": kernel sandbox verified; "blocked": fail-closed (file tools disabled). */
  level: SandboxLevel;
  engine: SandboxEngine;
  /** Which profile the helper runs under when `level` is "os": "standard" is the looser fallback. `detail` says so in words. */
  profile?: "strict" | "standard";
  detail: string;
  remediation?: string;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}

export interface SandboxDriver {
  readonly engine: Exclude<SandboxEngine, "none">;
  readonly label: string;
  /** Checks whether the OS sandbox tool/capability is installed on this host. */
  available(): { ok: true } | { ok: false; reason: string; remediation: string };
  /** Builds command + args to spawn the file worker under OS confinement. */
  spawnSpec(grants: GrantSpec[], workerPath: string, configJson: string, options: { strict: boolean; denied: string[]; dataDir?: string }): SpawnSpec;
  /** Extra system path that strict mode should prove unreadable (e.g. /private/etc/hosts). */
  readonly strictDeniedSample?: string;
}
