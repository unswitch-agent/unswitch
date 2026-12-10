// Pure broker-safe local OS sandbox probe for the confined file worker.
// Zero runtime `store/db` or `broker/client` imports (`F157`/`F273`).
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { envName } from "../../../shared/brand.ts";
import { alwaysDenied, realTarget } from "../paths.ts";
import { FileHelperConnection } from "./helper-connection.ts";
import { selfTest } from "./self-test.ts";
import { linuxSandboxDriver } from "./linux.ts";
import { macosSandboxDriver } from "./macos.ts";
import type { GrantSpec, SandboxDriver, SandboxStatus } from "./types.ts";

const WORKER = fileURLToPath(new URL("../worker.mjs", import.meta.url));
const testMode = (): boolean => process.env.NODE_ENV === "test";

export function selectFileSandboxDriver(platform = process.platform): SandboxDriver | null {
  if (platform === "darwin") return macosSandboxDriver;
  if (platform === "linux") return linuxSandboxDriver;
  return null;
}

class LocalProbeHelper {
  private conn: FileHelperConnection;

  get dead(): boolean {
    return this.conn.dead;
  }

  constructor(grants: GrantSpec[], driver: SandboxDriver, strict: boolean, readyTimeoutMs: number) {
    const denied = alwaysDenied();
    const normalizedGrants = grants.map((g) => ({ path: realTarget(g.path), mode: g.mode }));
    const config = JSON.stringify({ grants: normalizedGrants, denied, probe: true, notesRoots: [] });
    this.conn = new FileHelperConnection(readyTimeoutMs);
    const { command, args, cwd, env } = driver.spawnSpec(normalizedGrants, WORKER, config, { strict, denied });
    this.conn.attach(spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] }));
  }

  request<T>(op: string, args: object, timeoutMs = 8000): Promise<T> {
    return this.conn.request(op, args, timeoutMs);
  }

  stop(): void {
    this.conn.stop();
  }
}

export async function probeLocalFileSandbox(testDriver?: SandboxDriver, readyTimeoutMs = 10_000): Promise<{ status: SandboxStatus; driver: SandboxDriver | null }> {
  const unavailable = (reason: string, remediation?: string): { status: SandboxStatus; driver: null } => ({
    driver: null,
    status: {
      level: "blocked",
      engine: "none",
      detail: `Local folder access is paused because the OS sandbox could not be verified (${reason}).`,
      remediation,
    },
  });

  if (testMode() && process.env[envName("TEST_NO_OS_SANDBOX")] === "1") {
    return unavailable("OS sandbox disabled by test flag");
  }
  const driver = testDriver && testMode() ? testDriver : selectFileSandboxDriver();
  if (!driver) {
    return unavailable(`No OS sandbox driver is available for platform "${process.platform}".`, "Run on macOS or Linux (with bubblewrap).");
  }
  let avail: ReturnType<SandboxDriver["available"]>;
  try {
    avail = driver.available();
  } catch (err) {
    return unavailable(err instanceof Error ? err.message : "the sandbox driver could not be checked");
  }
  if (!avail.ok) return unavailable(avail.reason, avail.remediation);

  const runSelfTest = (strict: boolean) => selfTest(driver, strict, grants => new LocalProbeHelper(grants, driver, strict, readyTimeoutMs)).catch((err) => (err instanceof Error ? err.message : "unknown reason"));
  const strictProblem = await runSelfTest(true);
  if (!strictProblem) {
    return {
      driver,
      status: {
        level: "os",
        engine: driver.engine,
        profile: "strict",
        detail: `${driver.label} confines the file helper with its strict profile: it can open only the folders you share, change only the ones you allow, and has no network access.`,
      },
    };
  }
  const basicProblem = await runSelfTest(false);
  if (!basicProblem) {
    console.warn(`[sandbox] strict ${driver.label} profile could not be used (${strictProblem}); using standard profile.`);
    return {
      driver,
      status: {
        level: "os",
        engine: driver.engine,
        profile: "standard",
        detail: `${driver.label} confines the file helper with its standard profile, because the strict profile could not be used on this computer (${strictProblem}). The helper can change only the folders you allow and has no network access, but besides the folders you share it can also read some system folders.`,
      },
    };
  }
  const remediation =
    driver.engine === "linux-bwrap"
      ? "Ensure bubblewrap is installed and unprivileged user namespaces are enabled (check kernel.apparmor_restrict_unprivileged_userns)."
      : "Check that macOS sandbox-exec is permitted in this environment.";
  return unavailable(`strict: ${strictProblem}; standard: ${basicProblem}`, remediation);
}
