// Cross-platform OS sandbox orchestrator for the isolated file worker.
//
// Dispatches to the platform driver (macOS Seatbelt or Linux Bubblewrap),
// verifies kernel confinement via a startup self-test before enabling file operations.

import { envName } from "../../../shared/brand.ts";
import type { FolderGrant } from "../../../shared/types.ts";
import { getBrokerClient } from "../../broker/client.ts";
import { FileHelperConnection } from "./helper-connection.ts";
import { user } from "../../store/db.ts";
import { isSealed } from "../../store/sealed.ts";
import { sealedNoteRequest } from "../../notes/sealed.ts";
import { findObsidianRoot, sharedNotesRoot } from "../notes-roots.ts";
import { icloudRestrictedRoots, pendingRestrictedRoots, scheduledRestrictedRoots } from "../restricted-roots.ts";
import { alwaysDenied, deniedForBuiltinNotes, inside, realTarget } from "../paths.ts";
import { probeLocalFileSandbox, selectFileSandboxDriver } from "./local-probe.ts";
import { type GrantSpec, MAX_EXTRA_RESTRICTIONS, type SandboxDriver, type SandboxStatus } from "./types.ts";

export { alwaysDenied };
export type { SandboxDriver, SandboxStatus };

/** How long a freshly started helper may take to say it is ready before it is stopped. */
let readyTimeoutMs = 10_000;

/** Test-only switches are honoured only under NODE_ENV=test, never in a normal or production run. */
const testMode = (): boolean => process.env.NODE_ENV === "test";

class Helper {
  private conn: FileHelperConnection;
  /** Requests from the moment they are made, so one that still waits for the helper to start is in it. */
  private active = 0;

  get dead(): boolean {
    return this.conn.dead;
  }

  get idle(): boolean {
    return this.active === 0;
  }

  constructor(
    grants: GrantSpec[],
    notesRoot?: string,
    opts: { builtinNotes?: boolean; denied?: string[]; extraDenied?: string[]; readOnlyRoots?: string[] } = {},
  ) {
    const denied = opts.denied ?? [...alwaysDenied(), ...(opts.extraDenied ?? [])];
    const normalizedGrants = grants.map((g) => ({ path: realTarget(g.path), mode: g.mode }));
    const notesRoots = new Set<string>(notesRoot ? [notesRoot] : []);
    if (!opts.builtinNotes) {
      for (const grant of normalizedGrants) {
        const vault = findObsidianRoot(grant.path);
        if (vault) notesRoots.add(vault);
      }
    }
    const config = JSON.stringify({
      grants: normalizedGrants,
      denied,
      notesRoots: [...notesRoots],
      ...(opts.extraDenied?.length ? { extraDenied: opts.extraDenied } : {}),
      ...(opts.readOnlyRoots?.length ? { readOnlyRoots: opts.readOnlyRoots } : {}),
    });

    this.conn = new FileHelperConnection(readyTimeoutMs);
    // Spawn as a sibling outside the runtime's Seatbelt/bwrap sandbox via the outside broker supervisor.
    void getBrokerClient()
      .spawnSandboxed({
        kind: "file-worker",
        grants: normalizedGrants,
        configJson: config,
        ...(opts.builtinNotes ? { builtinNotes: true } : {}),
      })
      .then(
        (child) => this.conn.attach(child),
        (err) => this.conn.fail(`The file helper could not start: ${err instanceof Error ? err.message : String(err)}`),
      );
  }

  async request<T>(op: string, args: object, timeoutMs = 20_000, beforeSend?: () => void): Promise<T> {
    this.active++;
    try {
      return await this.conn.request<T>(op, args, timeoutMs, beforeSend);
    } finally {
      this.active--;
    }
  }

  stop(): void {
    this.conn.stop();
  }
}

const MAX_POOLED_HELPERS = 4;

let status: SandboxStatus = { level: "blocked", engine: "none", detail: "OS sandbox has not been verified yet." };
let activeDriver: SandboxDriver | null = null;
const interactiveHelpers = new Map<string, Helper>();
const scheduledHelpers = new Map<string, Helper>();
let notesHelper: Helper | null = null;
let notesHelperKey = "";

/** Stops the helpers that have been idle the longest. A pool in which all are busy stays larger until one is done. */
function trimPool(pool: Map<string, Helper>, size: number): void {
  for (const [key, helper] of pool) {
    if (pool.size <= size) return;
    if (!helper.idle) continue;
    helper.stop();
    pool.delete(key);
  }
}

function acquirePooledHelper(
  pool: Map<string, Helper>,
  key: string,
  create: () => Helper,
): Helper {
  const existing = pool.get(key);
  if (existing && !existing.dead) {
    // Refresh LRU order.
    pool.delete(key);
    pool.set(key, existing);
    return existing;
  }
  if (existing) {
    existing.stop();
    pool.delete(key);
  }
  // Evict dead entries first, then the oldest idle ones if at capacity.
  for (const [k, h] of pool) {
    if (h.dead) {
      h.stop();
      pool.delete(k);
    }
  }
  trimPool(pool, MAX_POOLED_HELPERS - 1);
  const created = create();
  pool.set(key, created);
  return created;
}

export const sandboxStatus = (): SandboxStatus => status;

export function sandboxAllowsFiles(): boolean {
  return status.level === "os" && activeDriver !== null;
}

function forceNoOsSandbox(): boolean {
  return testMode() && process.env[envName("TEST_NO_OS_SANDBOX")] === "1";
}

function setUnavailable(reason: string, remediation?: string): SandboxStatus {
  activeDriver = null;
  status = {
    level: "blocked",
    engine: "none",
    detail: `Local folder access is paused because the OS sandbox could not be verified (${reason}).`,
    remediation,
  };
  return status;
}

/**
 * Verifies OS kernel sandboxing at startup before any local file tools are exposed.
 * Fails closed (`level: "blocked"`) if OS confinement cannot be proven, on the current system.
 */
export async function probeSandbox(testDriver?: SandboxDriver, opts?: { local?: boolean }): Promise<SandboxStatus> {
  activeDriver = null;

  if (forceNoOsSandbox()) {
    return setUnavailable("OS sandbox disabled by test flag");
  }

  if (opts?.local || (testDriver && testMode())) {
    const probed = await probeLocalFileSandbox(testDriver, readyTimeoutMs);
    activeDriver = probed.driver;
    status = probed.status;
    return status;
  }

  const driver = selectFileSandboxDriver();
  if (!driver) {
    return setUnavailable(
      `No OS sandbox driver is available for platform "${process.platform}".`,
      `Run on macOS or Linux (with bubblewrap).`,
    );
  }

  try {
    const verified = await getBrokerClient().call<SandboxStatus>("sandbox.fileStatus");
    if (verified.level === "os" && verified.engine === driver.engine) {
      activeDriver = driver;
      return (status = verified);
    }
    return setUnavailable(verified.detail, verified.remediation);
  } catch (err) {
    return setUnavailable(err instanceof Error ? err.message : "Broker verification failed");
  }
}

/** The broker verifies every requested root. Only ask for trees touched by this operation. */
function grantsForOperation(grants: FolderGrant[], op: string, args: object): FolderGrant[] {
  const { path, root, from, to, dest } = args as Record<string, unknown>;
  if (op === "search" && !root) return grants;
  const targets = op === "search" ? [root] : op === "rename" ? [from, to] : op === "workspaceCommit" ? [path, dest] : [path];
  const owners = grants.filter(g => targets.some(target => typeof target === "string" && inside(g.path, target)));
  // Keep each enclosing tree intact. Even writable nested shares protect roots
  // from moves and deletions, and read-only shares restrict writable parents.
  return grants.filter(g => owners.some(owner => inside(owner.path, g.path)));
}

/** Runs one file operation in the confined helper. Throws when OS sandboxing is required and unavailable. */
export async function fileRequest<T>(
  grants: FolderGrant[],
  op: string,
  args: object,
  timeoutMs?: number,
  beforeSend?: () => void,
  opts?: { scheduled?: boolean; userId?: string },
): Promise<T> {
  if (!activeDriver || !sandboxAllowsFiles()) {
    throw new Error(status.detail);
  }
  const currentUser = user(opts?.userId);
  const notesRoot = sharedNotesRoot(currentUser);
  const icloud = icloudRestrictedRoots(currentUser);
  const scheduled = opts?.scheduled === true;
  grants = grantsForOperation(grants.filter(g => !g.requiresReauthorization), op, args);
  const sched = scheduled ? scheduledRestrictedRoots(currentUser, grants) : { disabled: [], readOnly: [] };
  const extraDenied = [...new Set([...icloud.disabled, ...sched.disabled, ...pendingRestrictedRoots(currentUser, grants, scheduled)])];
  if (extraDenied.length > MAX_EXTRA_RESTRICTIONS) {
    throw new Error("Too many shared folders are closed right now. Remove the ones you do not need in Settings.");
  }
  const readOnlyRoots = [...icloud.readOnly, ...sched.readOnly];
  const key = JSON.stringify([grants.map((g) => [g.path, g.mode]), notesRoot, extraDenied, readOnlyRoots]);
  const pool = scheduled ? scheduledHelpers : interactiveHelpers;
  const pooled = acquirePooledHelper(pool, key, () => new Helper(grants, notesRoot, { extraDenied, readOnlyRoots }));
  try {
    return await pooled.request<T>(op, args, timeoutMs, beforeSend);
  } finally {
    trimPool(pool, MAX_POOLED_HELPERS);
  }
}

/** Runs one built-in Notes operation in a dedicated confined file-worker scoped strictly to `notesDir`. */
export async function notesFileRequest<T>(notesDir: string, op: string, args: object, timeoutMs?: number): Promise<T> {
  if (!activeDriver || !sandboxAllowsFiles()) {
    throw new Error(status.detail);
  }
  const root = realTarget(notesDir);
  if (!notesHelper || notesHelper.dead || root !== notesHelperKey) {
    notesHelper?.stop();
    notesHelper = new Helper(
      [{ path: root, mode: "write" }],
      root,
      { builtinNotes: true, denied: deniedForBuiltinNotes(undefined, root) },
    );
    notesHelperKey = root;
  }
  const helper = notesHelper;
  if (isSealed()) {
    return sealedNoteRequest(root, (action, payload) => helper.request(action, payload, timeoutMs), op, args) as Promise<T>;
  }
  return helper.request<T>(op, args, timeoutMs);
}

export function resetFileHelper(): void {
  for (const h of interactiveHelpers.values()) h.stop();
  interactiveHelpers.clear();
  for (const h of scheduledHelpers.values()) h.stop();
  scheduledHelpers.clear();
  notesHelper?.stop();
  notesHelper = null;
  notesHelperKey = "";
}

const TEST_STUB_DRIVER: SandboxDriver = {
  engine: "macos-seatbelt",
  label: "Test stub sandbox",
  available: () => ({ ok: false, reason: "No OS sandbox driver available for file worker.", remediation: "" }),
  spawnSpec: () => {
    throw new Error("No OS sandbox driver available for file worker.");
  },
};

/** Test-only helper to inspect fail-closed gating across sandbox levels. Refuses outside NODE_ENV=test. @internal */
export function _setSandboxStatusForTest(next: SandboxStatus): void {
  if (!testMode()) throw new Error("_setSandboxStatusForTest is available only when NODE_ENV is test.");
  status = next;
  activeDriver = next.level === "os" ? (selectFileSandboxDriver() ?? TEST_STUB_DRIVER) : null;
}

/** Test-only: shortens the wait for a helper to report ready. Refuses outside NODE_ENV=test. @internal */
export function _setHelperReadyTimeoutForTest(ms: number): void {
  if (!testMode()) throw new Error("_setHelperReadyTimeoutForTest is available only when NODE_ENV is test.");
  readyTimeoutMs = ms;
}

process.on("exit", () => {
  resetFileHelper();
});
