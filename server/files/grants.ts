import { getBrokerClient } from "../broker/client.ts";
import { createAsyncQueue } from "../core/async-lock.ts";
import { commitPermission, commitWithHostApproval } from "../store/permission-commit.ts";
import { invalidatePendingSends, permissionRevision } from "../security/permission-revision.ts";
import type { ApprovalRequest } from "../core/tools.ts";
import { expand } from "./picker.ts";
import path from "node:path";
import type { FolderGrant, ScheduledFolderPolicy } from "../../shared/types.ts";
import { toWindowsPath } from "../../shared/windows-paths.ts";
import { listDirectSecrets } from "../connectors/direct/store.ts";
import { emit, newId, user, type UserState } from "../store/db.ts";
import { bestGrant, inGitFolder, inside, insideFolded, isAlwaysDenied, isSecretFile, realTarget, unshareable } from "./paths.ts";
import { resetFileHelper } from "./sandbox/index.ts";

export { realTarget, unshareable };

/** Shared location guardrails enforced before any path is sent to the confined file worker. */
export function assertAccessibleHostPath(target: string): void {
  if (isAlwaysDenied(target)) throw new Error("That location is never available to the assistant.");
  if (isSecretFile(target)) throw new Error("Environment and private key files are never opened by the assistant.");
  if (inGitFolder(target)) throw new Error("Files inside a .git folder are never opened or changed by the assistant.");
}

/** Returns an error message when iCloud Drive policy blocks access to `target`, or null if permitted. */
export function icloudPolicyError(state: UserState, target: string, need: "read" | "write"): string | null {
  const icloudConn = state.connections.find((c) => c.app === "icloud-drive" && !c.uninstalled);
  if (!icloudConn) return null;
  const icloudRoots = listDirectSecrets("icloud-drive")
    .map((s) => s.folderPath)
    .filter((p): p is string => Boolean(p))
    .map((p) => realTarget(p));
  if (!icloudRoots.some((root) => insideFolded(root, target))) return null;
  if (icloudConn.state === "disabled") {
    return "iCloud Drive is turned off in Connections, so files inside it cannot be accessed.";
  }
  if (need === "write" && icloudConn.access === "read") {
    return "iCloud Drive is set to read-only in Connections, so files inside it cannot be changed.";
  }
  return null;
}

export interface EffectiveFolderGrant extends FolderGrant {
  allowUntrustedUpdates?: boolean;
}

const FOLDER_OWNER = Symbol("folderGrantOwner");
const derivedScheduledViews = new WeakMap<FolderGrant, { sig: string; view: EffectiveFolderGrant }>();

function attachGrantOwner(copy: EffectiveFolderGrant, owner: FolderGrant): EffectiveFolderGrant {
  Object.defineProperty(copy, FOLDER_OWNER, { value: owner, enumerable: false, configurable: true });
  return copy;
}

/** Returns the canonical `FolderGrant` object stored in `state.folders` for revision tracking. */
export function canonicalFolderGrant<T extends { id?: string; path?: string }>(grant: T): T {
  return ((grant as unknown as { [FOLDER_OWNER]?: T })[FOLDER_OWNER]) ?? grant;
}

/** Resolves effective folder permissions for either attended chats or scheduled tasks. */
export function effectiveFolderGrant(grant: FolderGrant, scheduled = false): EffectiveFolderGrant | null {
  if (!scheduled || !grant.scheduledPolicy || grant.scheduledPolicy === "inherit") return grant;
  if (grant.scheduledPolicy === "off") return null;
  const effMode: FolderGrant["mode"] = grant.mode !== "write" || grant.scheduledPolicy === "read" ? "read" : "write";
  const effWritePolicy: FolderGrant["writePolicy"] = effMode === "write" && grant.scheduledPolicy === "never" ? "never" : "ask";
  const allowUntrustedUpdates = grant.mode === "write" && grant.scheduledPolicy === "never";
  const sig = `${grant.path}:${grant.mode}:${grant.writePolicy}:${grant.scheduledPolicy}:${grant.requiresReauthorization ? 1 : 0}`;
  const cached = derivedScheduledViews.get(grant);
  if (cached && cached.sig === sig) return cached.view;
  const view = attachGrantOwner(
    {
      ...grant,
      mode: effMode,
      writePolicy: effWritePolicy,
      ...(allowUntrustedUpdates ? { allowUntrustedUpdates: true } : {}),
    },
    grant,
  );
  derivedScheduledViews.set(grant, { sig, view });
  return view;
}

/**
 * Active shared-folder grants honoring `requiresReauthorization`, scheduled overrides, and iCloud Drive state.
 * Used centrally by `files_search`, `files_list`, and Obsidian Notes helpers.
 */
export function usableGrants(state: UserState, need: "read" | "write" = "read", opts?: { scheduled?: boolean }): EffectiveFolderGrant[] {
  const out: EffectiveFolderGrant[] = [];
  const scheduled = opts?.scheduled === true;
  for (const raw of state.folders) {
    if (raw.requiresReauthorization) continue;
    const grant = effectiveFolderGrant(raw, scheduled);
    if (!grant) continue;
    const resolved = realTarget(grant.path);
    if (icloudPolicyError(state, resolved, need)) continue;
    if (need === "write" && grant.mode !== "write") continue;
    if (need === "read" && grant.mode === "write" && icloudPolicyError(state, resolved, "write")) {
      out.push(attachGrantOwner({ ...grant, mode: "read", writePolicy: "ask", allowUntrustedUpdates: false }, canonicalFolderGrant(raw)));
      continue;
    }
    out.push(grant);
  }
  return out;
}

/**
 * The runtime's own check, made before anything is passed to the file helper: the location must be
 * inside a shared folder, and for changes that folder must be shared for writing. The operating
 * system then enforces the same limits on the helper process.
 */
export function resolveShared(
  state: UserState,
  input: unknown,
  need: "read" | "write",
  opts?: { scheduled?: boolean },
): { grant: EffectiveFolderGrant; path: string } {
  if (typeof input !== "string" || !input.trim()) throw new Error("A file or folder path is needed.");
  let target = realTarget(expand(input));
  const scheduled = opts?.scheduled === true;
  // The most specific folder decides: a folder shared for reading or disabled for schedules inside one shared for changes stays restricted.
  const raw = bestGrant(state.folders, target);
  if (raw?.requiresReauthorization) throw new Error("Remove this folder and add it again in Settings to authorize access.");
  if (!raw) {
    const shared = state.folders.map((g) => g.path).join(", ") || "none";
    throw new Error(`That location is outside the folders shared with you. Shared folders: ${shared}.`);
  }
  const grant = effectiveFolderGrant(raw, scheduled);
  if (!grant) {
    throw new Error(`${raw.name} is turned off for scheduled tasks.`);
  }
  if (toWindowsPath(target)) {
    // Windows ignores case, but the helper sees the shared folder only under the exact name it was shared with.
    target = path.join(raw.path, ...target.split("/").slice(raw.path.split("/").length));
  }
  assertAccessibleHostPath(target);
  const icloudErr = icloudPolicyError(state, target, need);
  if (icloudErr) throw new Error(icloudErr);
  if (need === "write" && grant.mode !== "write") {
    throw new Error(
      scheduled && raw.mode === "write"
        ? `${grant.name} is set to read-only for scheduled tasks, so nothing can be changed there.`
        : `${grant.name} is shared for reading only, so nothing can be changed there.`,
    );
  }
  return { grant, path: target };
}

function notifyFolders(userId: string, reset = true) {
  const state = user(userId);
  if (reset) resetFileHelper();
  emit(userId, { type: "folders", folders: state.folders });
  return state.folders;
}

/** Settings and Obsidian share one queue so their host confirmations and rollbacks cannot interleave. */
export const withFolderLock = createAsyncQueue();

/** Revoke excess authority without upgrading a mode, repinning any folder or prompting on startup. */
export async function restrictHostFolders(userId: string) {
  const folders = user(userId).folders.filter(g => !g.requiresReauthorization).map(({ path, mode }) => ({ path, mode }));
  return getBrokerClient().call<Pick<FolderGrant, "path" | "mode">[]>("permissions.restrictSharedFolders", { folders });
}

/** The prior host policy must be known before any host confirmation. Rollback can only narrow it. */
export async function enrollSharedFolder<T>(
  userId: string, verified: string, mode: FolderGrant["mode"], commit: (resolved: string) => T,
): Promise<T> {
  const before = await restrictHostFolders(userId);
  let resolved = verified;
  return commitWithHostApproval({
    isIncrease: true,
    applyBroker: async () => {
      resolved = await getBrokerClient().call<string>("permissions.folder", { path: verified, mode });
    },
    rollbackBroker: async () => {
      await getBrokerClient().call("permissions.restrictSharedFolders", { folders: before });
    },
    commitRuntime: () => commit(resolved),
  });
}

/** Only explicit host enrollment may clear a previous reauthorization requirement. */
export function reconcileFoldersWithBroker(userId: string, approved: ReadonlyArray<{ path: string; mode: string }>): FolderGrant[] {
  for (const grant of user(userId).folders) {
    if (grant.requiresReauthorization || approved.some(g => g.path === grant.path && g.mode === grant.mode)) continue;
    invalidatePendingSends(grant);
    commitPermission(grant, { requiresReauthorization: true }, { requiresReauthorization: true });
  }
  return notifyFolders(userId);
}

/**
 * Removes folders shared under earlier, looser rules that may no longer be shared (the home folder
 * itself, for example). Returns the paths that were removed. Called once when the runtime starts.
 */
export function dropUnsafeGrants(userId: string): string[] {
  const state = user(userId);
  const removed = state.folders.filter((g) => unshareable(realTarget(g.path)) !== null);
  if (!removed.length) return [];
  for (const grant of removed) invalidatePendingSends(grant);
  const kept = state.folders.filter((g) => !removed.includes(g));
  commitPermission(state, { folders: kept }, { folders: kept });
  resetFileHelper();
  notifyFolders(userId, false);
  return removed.map((g) => g.path);
}

export function addVerifiedFolder(userId: string, resolved: string, mode: FolderGrant["mode"], writePolicy: FolderGrant["writePolicy"] = "ask"): FolderGrant[] {
  const state = user(userId);
  if (state.folders.some((g) => inside(g.path, resolved) && inside(resolved, g.path))) throw new Error("That folder is already shared.");
  const grant: FolderGrant = {
    id: newId("fld"),
    path: resolved,
    name: path.basename(resolved) || resolved,
    mode: mode === "write" ? "write" : "read",
    writePolicy: mode === "write" && writePolicy === "never" ? "never" : "ask",
    addedAt: Date.now(),
  };
  commitPermission(state, { folders: [...state.folders, grant] });
  return notifyFolders(userId);
}

/** Called after the host confirms the same folder and access mode during Obsidian setup. */
export function restoreVerifiedFolder(userId: string, id: string, verifiedPath: string, mode: FolderGrant["mode"]): void {
  const grant = user(userId).folders.find(g => g.id === id && g.mode === mode && inside(g.path, verifiedPath) && inside(verifiedPath, g.path));
  if (!grant) throw new Error("The shared folder changed. Choose the vault again.");
  invalidatePendingSends(grant);
  commitPermission(grant, { path: verifiedPath, requiresReauthorization: false, writePolicy: "ask", scheduledPolicy: undefined }, { writePolicy: "ask", scheduledPolicy: undefined });
  notifyFolders(userId);
}

function scheduledPolicyRank(mode: FolderGrant["mode"], writePolicy: FolderGrant["writePolicy"], scheduledPolicy?: ScheduledFolderPolicy): number {
  if (scheduledPolicy === "off") return 0;
  if (scheduledPolicy === "read" || mode === "read") return 1;
  if (scheduledPolicy === "ask") return 2;
  if (!scheduledPolicy || scheduledPolicy === "inherit") return writePolicy === "never" ? 3 : 2;
  return 4;
}

export function patchFolder(
  userId: string,
  id: string,
  patch: Partial<Pick<FolderGrant, "mode" | "writePolicy">> & { scheduledPolicy?: ScheduledFolderPolicy | null },
): FolderGrant[] {
  const grant = user(userId).folders.find((g) => g.id === id);
  if (!grant) throw new Error("That folder is no longer shared.");
  const prevMode = grant.mode;
  const prevWritePolicy = grant.writePolicy;
  const prevScheduledPolicy = grant.scheduledPolicy;

  const mode = patch.mode === "write" || patch.mode === "read" ? patch.mode : prevMode;
  const rawWrite = patch.writePolicy === "ask" || patch.writePolicy === "never" ? patch.writePolicy : prevWritePolicy;
  const writePolicy = mode === "read" ? "ask" : rawWrite;

  let scheduledPolicy: ScheduledFolderPolicy | undefined = prevScheduledPolicy;
  if ("scheduledPolicy" in patch) {
    const req = patch.scheduledPolicy;
    if (req === null || req === "inherit") scheduledPolicy = undefined;
    else if (req === "off" || req === "read") scheduledPolicy = req;
    else if (req === "ask" || req === "never") scheduledPolicy = mode === "write" ? req : undefined;
  } else if (mode === "read" && (scheduledPolicy === "ask" || scheduledPolicy === "never")) {
    scheduledPolicy = undefined;
  }

  if (mode !== prevMode || writePolicy !== prevWritePolicy || scheduledPolicy !== prevScheduledPolicy) {
    invalidatePendingSends(grant);
  }
  resetFileHelper();

  const prevRank = scheduledPolicyRank(prevMode, prevWritePolicy, prevScheduledPolicy);
  const nextRank = scheduledPolicyRank(mode, writePolicy, scheduledPolicy);
  const fallbackScheduled =
    nextRank < prevRank
      ? scheduledPolicy
      : mode === "read" && (prevScheduledPolicy === "ask" || prevScheduledPolicy === "never")
        ? undefined
        : prevScheduledPolicy;

  commitPermission(grant, { mode, writePolicy, scheduledPolicy }, {
    mode: mode === "read" ? mode : prevMode,
    writePolicy: writePolicy === "ask" ? writePolicy : prevWritePolicy,
    scheduledPolicy: fallbackScheduled,
  });
  return notifyFolders(userId, false);
}

export function removeFolder(userId: string, id: string): FolderGrant[] {
  const state = user(userId);
  const removed = state.folders.find((g) => g.id === id);
  if (removed) invalidatePendingSends(removed);
  const kept = state.folders.filter((g) => g.id !== id);
  commitPermission(state, { folders: kept }, { folders: kept });
  resetFileHelper();
  return notifyFolders(userId, false);
}

/** Captured alongside the review so later enrollment at the same path cannot inherit the choice. */
export function folderWriteOffer(grant: { id?: string; path?: string } | null, ...targets: string[]) {
  if (!grant?.id || !grant.path || !targets.length) {
    return { noAlways: true, oneTimeReason: "unverified-scope" } as const;
  }
  return { folderScope: grant.path, folderPermission: { id: grant.id, path: grant.path, revision: permissionRevision(canonicalFolderGrant(grant)), targets } };
}

export function reviewedFolder(userId: string, offer: NonNullable<ApprovalRequest["folderPermission"]>, scheduled = false) {
  const state = user(userId);
  const grant = state.folders.find(g => g.id === offer.id);
  if (!grant || grant.path !== offer.path || permissionRevision(grant) !== offer.revision || !offer.targets.length ||
      !offer.targets.every(target => canonicalFolderGrant(resolveShared(state, target, "write", { scheduled }).grant) === grant)) {
    throw new Error("The shared folder changed. Review the action again.");
  }
  return grant;
}

export function rememberFolderWrite(userId: string, offer: NonNullable<ApprovalRequest["folderPermission"]>, scheduled = false) {
  const grant = reviewedFolder(userId, offer, scheduled);
  patchFolder(userId, grant.id, scheduled ? { scheduledPolicy: "never" } : { writePolicy: "never" });
  return { ...offer, revision: permissionRevision(grant) };
}

/** The same resolved grant the file tools consult before asking. */
export function folderWriteAllowed(userId: string, offer: NonNullable<ApprovalRequest["folderPermission"]>, scheduled = false): boolean {
  const state = user(userId);
  return offer.targets.length > 0 && offer.targets.every(target => {
    try {
      const { grant } = resolveShared(state, target, "write", { scheduled });
      return canonicalFolderGrant(grant).id === offer.id && grant.writePolicy === "never";
    } catch {
      return false; // An unshared or unavailable target is not covered.
    }
  });
}
