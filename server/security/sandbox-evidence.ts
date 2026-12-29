// Check the precise OS effect expected from each probe. In particular, absence is evidence only
// for paths that Bubblewrap deliberately hides, never for a regular file or an executable.
import type { SandboxEngine } from "../../shared/types.ts";

type Driver = Exclude<SandboxEngine, "none">;
export type ProbeVerdict = "allowed" | "denied" | "inconclusive";
type LinuxEffect = "hidden" | "read-only" | "sentinel" | "seccomp";
const linuxErrors = { hidden: "ENOENT", "read-only": "EROFS", sentinel: "EACCES", seccomp: "EPERM" };

export function accessVerdict(engine: Driver, allowed: unknown, code: unknown, linux?: LinuxEffect): ProbeVerdict {
  if (allowed === true && code === undefined) return "allowed";
  if (allowed !== false) return "inconclusive";
  const confirmed = engine === "macos-seatbelt"
    ? code === "EPERM" || code === "EACCES"
    : linux !== undefined && code === linuxErrors[linux];
  return confirmed ? "denied" : "inconclusive";
}

export function networkNamespaceVerdict(host: string, child: unknown): ProbeVerdict {
  const valid = /^net:\[[1-9]\d*\]$/;
  if (!valid.test(host) || typeof child !== "string" || !valid.test(child)) return "inconclusive";
  return host === child ? "allowed" : "denied";
}

/** A probe that ended early, with what it printed about that (one line, shortened). */
export class ProbeFailure extends Error {
  readonly printed: string;
  constructor(stderr = "") {
    const printed = stderr.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 400);
    super("The sandbox verification process did not complete." + (printed && ` It printed: ${printed}`));
    this.printed = printed;
  }
}

/** A probe reports its witnessed result on stdout and exits cleanly, even on expected denials. */
export function probeOutput(child: { status: number | null; signal: string | null; error?: Error; stdout: string; stderr?: string }): string {
  if (child.error || child.signal !== null || child.status !== 0 || !child.stdout) throw new ProbeFailure(child.stderr);
  return child.stdout;
}
