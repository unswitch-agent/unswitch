import { translator } from "../../shared/messages.ts";
import { permissionRevision } from "../security/permission-revision.ts";
import { scheduledAccessSignal } from "../schedules/connectors.ts";
import { jsonDetails } from "../../shared/review-json.ts";
// Gondolin supplies virtual names and complete file contents. The controller resolves the
// folder grant on *every* operation, owns staging, and binds each commit to the
// reviewed filesystem identity. No host path or host error leaves this adapter. Code in the sandbox
// sees an error number; the chat model also gets the reason a change was refused (`refusedChanges`).
import { createHash } from "node:crypto";
import path from "node:path";
import { obj } from "@earendil-works/pi-schema";
import type { ToolSpec } from "../core/tools.ts";
import type { RunSession } from "../engine/session.ts";
import { canonicalFolderGrant, resolveShared, usableGrants } from "./grants.ts";
import { decideHostWrite, MAX_HOST_WRITE_BYTES, OFFICE_BINARY_TYPES } from "./rules.mjs";
import { sharedNotesRoot } from "./notes-roots.ts";
import { formatBytes } from "../../shared/format.ts";
import { fileRequest, sandboxAllowsFiles } from "./sandbox/index.ts";

const LIMIT = MAX_HOST_WRITE_BYTES;
const CARD_CHARS = 12_000;
const DEFAULT_MAX_VFS_READDIRS_PER_INVOCATION = 50;
const DEFAULT_MAX_VFS_OPS_PER_INVOCATION = 1_000;
const DEFAULT_MAX_VFS_EFFECTS_PER_INVOCATION = 2_500;
const DEFAULT_MAX_VFS_READDIRS_PER_TURN = 150;
const DEFAULT_MAX_VFS_OPS_PER_TURN = 3_000;
const DEFAULT_MAX_VFS_EFFECTS_PER_TURN = 7_500;

export interface RunMountBudget {
  maxReadDirsPerInvocation?: number;
  maxOpsPerInvocation?: number;
  maxEffectsPerInvocation?: number;
  maxReadDirsPerTurn?: number;
  maxOpsPerTurn?: number;
  maxEffectsPerTurn?: number;
}

type Change = "write" | "mkdir" | "rename" | "unlink" | "rmdir";
interface Stat { kind: "file" | "directory" | "missing"; stamp: string; empty?: boolean; size: number; mode: number; notesRoot?: string }
class FsError extends Error { constructor(readonly errno: number, readonly reason?: string) { super("Virtual file operation failed."); } }
interface RefusedChange { path: string; reason: string }
const MAX_REFUSED_CHANGES = 20;
const CHANGES = new Set(["writeFile", "mkdir", "rename", "unlink", "rmdir"]);
const UNAVAILABLE = "Shared folders cannot be used in this run.";
const ACCESS_CHANGED = "Access to this folder changed while the code was running.";
const NOT_SAVED = "The change could not be saved. The file may have changed. Read it again before retrying.";
function invalid(errno: number, reason?: string): never { throw new FsError(errno, reason); }

export class RunMount {
  // Gondolin can retry a failed close from release or teardown. Keep its decision
  // until a program writes new data. A release alone cannot authorize publication.
  private commits = new Map<string, { digest: string; stamp: string; failed?: boolean; result: Promise<Stat | undefined> }>();
  private readonly maxReadDirsPerInvocation: number;
  private readonly maxOpsPerInvocation: number;
  private readonly maxEffectsPerInvocation: number;
  private readonly maxReadDirsPerTurn: number;
  private readonly maxOpsPerTurn: number;
  private readonly maxEffectsPerTurn: number;
  private refused = new Map<string, string>();
  private readDirsInInvocation = 0;
  private opsInInvocation = 0;
  private effectsInInvocation = 0;
  private readDirsInTurn = 0;
  private opsInTurn = 0;
  private effectsInTurn = 0;

  constructor(private session: RunSession, budget: RunMountBudget = {}) {
    this.maxReadDirsPerInvocation = budget.maxReadDirsPerInvocation ?? DEFAULT_MAX_VFS_READDIRS_PER_INVOCATION;
    this.maxOpsPerInvocation = budget.maxOpsPerInvocation ?? DEFAULT_MAX_VFS_OPS_PER_INVOCATION;
    this.maxEffectsPerInvocation = budget.maxEffectsPerInvocation ?? DEFAULT_MAX_VFS_EFFECTS_PER_INVOCATION;
    this.maxReadDirsPerTurn = budget.maxReadDirsPerTurn ?? DEFAULT_MAX_VFS_READDIRS_PER_TURN;
    this.maxOpsPerTurn = budget.maxOpsPerTurn ?? DEFAULT_MAX_VFS_OPS_PER_TURN;
    this.maxEffectsPerTurn = budget.maxEffectsPerTurn ?? DEFAULT_MAX_VFS_EFFECTS_PER_TURN;
  }

  /** Changes refused since the script started, with the reason. The names come from the script. */
  refusedChanges(): RefusedChange[] {
    return [...this.refused].map(([name, reason]) => ({ path: `/shared${name}`.slice(0, 300), reason }));
  }

  private noteRefusal(frame: Record<string, unknown>, reason: string | undefined): void {
    const { method, name, writable } = frame;
    if (!reason || typeof name !== "string" || !(CHANGES.has(String(method)) || (method === "check" && writable === true))) return;
    if (this.refused.has(name) || this.refused.size < MAX_REFUSED_CHANGES) this.refused.set(name, reason);
  }

  beginInvocation(): void {
    this.refused.clear();
    this.readDirsInInvocation = 0;
    this.opsInInvocation = 0;
    this.effectsInInvocation = 0;
  }

  private consumeBudget(frame: Record<string, unknown>): string | null {
    const isOp = frame.method !== "check";
    const isReadDir = frame.method === "readDir";
    const nextEffectsInTurn = this.effectsInTurn + 1;
    const nextOpsInTurn = this.opsInTurn + (isOp ? 1 : 0);
    const nextReadDirsInTurn = this.readDirsInTurn + (isReadDir ? 1 : 0);
    if (
      nextReadDirsInTurn > this.maxReadDirsPerTurn ||
      nextOpsInTurn > this.maxOpsPerTurn ||
      nextEffectsInTurn > this.maxEffectsPerTurn
    ) {
      return `Shared folder access stopped: this turn exceeded the /shared operation limit in run_code (${this.maxReadDirsPerTurn} directory listings / ${this.maxOpsPerTurn} file operations). Use files_list, files_search, and files_read instead of scanning /shared. (The code workspace was reset; recreate any temporary files in /work if needed.)`;
    }
    const nextEffectsInInvocation = this.effectsInInvocation + 1;
    const nextOpsInInvocation = this.opsInInvocation + (isOp ? 1 : 0);
    const nextReadDirsInInvocation = this.readDirsInInvocation + (isReadDir ? 1 : 0);
    if (
      nextReadDirsInInvocation > this.maxReadDirsPerInvocation ||
      nextOpsInInvocation > this.maxOpsPerInvocation ||
      nextEffectsInInvocation > this.maxEffectsPerInvocation
    ) {
      return `Shared folder access stopped: this script exceeded the per-run /shared operation limit (${this.maxReadDirsPerInvocation} directory listings / ${this.maxOpsPerInvocation} file operations). Do not recursively walk, glob, or scan /shared from run_code. Use files_list or files_search to locate specific files first, then open only those target paths under /shared/<grant-id>. (The code workspace was reset; recreate any temporary files in /work if needed.)`;
    }
    this.effectsInInvocation = nextEffectsInInvocation;
    this.opsInInvocation = nextOpsInInvocation;
    this.readDirsInInvocation = nextReadDirsInInvocation;
    this.effectsInTurn = nextEffectsInTurn;
    this.opsInTurn = nextOpsInTurn;
    this.readDirsInTurn = nextReadDirsInTurn;
    return null;
  }

  private location(name: string, access: "read" | "write") {
    const parts = name.slice(1).split("/");
    if (!name.startsWith("/") || name.length > 4096 || parts.some(p => !p || p === "." || p === ".." || p.includes("\\") || p.includes("\0"))) return invalid(22);
    const root = this.session.state.folders.find(f => f.id === parts[0]);
    if (!root) return invalid(2);
    const absolute = path.join(root.path, ...parts.slice(1));
    let result: ReturnType<typeof resolveShared>;
    try { result = resolveShared(this.session.state, absolute, access, { scheduled: this.session.ctx.scheduled }); }
    catch (err) { return invalid(13, err instanceof Error ? err.message : undefined); }
    if (result.path !== absolute) return invalid(13, "Shared files cannot be changed through links or under another spelling of their name.");
    return result;
  }

  private async stat(name: string) {
    const file = this.location(name, "read");
    const sched = { scheduled: this.session.ctx.scheduled };
    return fileRequest<Stat>(usableGrants(this.session.state, "read", sched), "workspaceStat", { path: file.path }, undefined, undefined, sched);
  }

  private async commit(op: Change, name: string, original: Stat, signal: AbortSignal, checkGrants: () => void, dest?: string, bytes?: Buffer) {
    const file = this.location(name, "write");
    const target = dest ? this.location(dest, "write") : undefined;
    if (file.path === file.grant.path || (target && target.path === target.grant.path)) return invalid(13, "The shared folder itself cannot be changed.");
    const destination = dest ? await this.stat(dest) : undefined;
    if (destination && destination.kind !== "missing") return invalid(17);
    const base64 = bytes?.toString("base64");
    const preview = bytes?.toString("utf8");
    const printable = bytes !== undefined && preview !== undefined && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(preview) && Buffer.from(preview).equals(bytes);
    // Encoded bytes tell the reviewer nothing. The card shows the size, and its details keep the whole file.
    const office = bytes !== undefined && OFFICE_BINARY_TYPES.has(path.extname(file.path).slice(1).toLowerCase());
    const t = translator(this.session.state.settings.locale);
    const title = t(`files.${op}`);
    const snapshot = async () => {
      checkGrants();
      if ((await this.stat(name)).stamp !== original.stamp || (dest && (await this.stat(dest)).stamp !== destination?.stamp)) return invalid(116);
      checkGrants();
      return JSON.stringify([name, original.stamp, dest, destination?.stamp]);
    };
    let updated: Stat | undefined;
    const adapter: ToolSpec = {
      name: "files_commit", label: title, app: "local-files", live: true, parameters: obj({}), description: title, running: () => title,
      targetIdentity: snapshot,
      review: (_a, ctx) => {
        const current = this.location(name, "write");
        const destinations = [current, ...(dest ? [this.location(dest, "write")] : [])];
        const decisions = destinations.map((location, idx) => decideHostWrite({
          ...location, existingMode: original.mode,
          notesRoot: (idx === 0 ? original.notesRoot : destination?.notesRoot) ?? sharedNotesRoot(this.session.state),
          content: bytes,
          inspectOffice: true,
          operation: op === "unlink" || op === "rmdir" ? "delete" : op,
          directory: op === "mkdir" || original.kind === "directory", empty: original.empty,
          ...(op === "rename" && idx === 1 ? { sourcePath: current.path } : {}),
          externalUntrustedRead: ctx.externalUntrustedRead,
          existingTarget: original.kind !== "missing",
        }));
        for (const decision of decisions) if (decision.outcome === "refuse") return decision;
        if (decisions.every(d => d.outcome === "allow")) return { outcome: "allow" };
        const rawBody = printable ? preview : base64;
        const cut = !office && Boolean(rawBody && rawBody.length > CARD_CHARS);
        const body = rawBody && cut ? `${rawBody.slice(0, CARD_CHARS)}\n… (${t("files.remaining", { count: rawBody.length - CARD_CHARS })})` : rawBody;
        return { outcome: "ask", request: {
          kind: op === "unlink" || op === "rmdir" ? "delete" : "write", app: "local-files", noAlways: true, oneTimeReason: "guest-host-write", title,
          fields: [{ label: t("files.path"), value: file.path }, ...(target ? [{ label: t("label.destination"), value: target.path }] : []),
            ...(office ? [{ label: t("files.size"), value: formatBytes(bytes.length) }] : []),
            ...(bytes ? [{ label: "SHA-256", value: createHash("sha256").update(bytes).digest("hex") }] : [])],
          body: office ? undefined : body,
          partial: cut || undefined,
          ...jsonDetails({ operation: op, path: file.path, destination: target?.path,
            ...(bytes ? { encoding: printable ? "utf8" : "base64", content: rawBody } : {}) }),
        } };
      },
      run: async () => {
        await snapshot();
        signal.throwIfAborted();
        if (!this.session.allowsScheduledConnector("local-files")) return invalid(13);
        const sched = { scheduled: this.session.ctx.scheduled };
        updated = await fileRequest<Stat | undefined>(
          usableGrants(this.session.state, "read", sched),
          "workspaceCommit",
          { op, path: file.path, dest: target?.path, stamp: original.stamp, destStamp: destination?.stamp, base64 },
          undefined,
          checkGrants,
          sched,
        );
        return { text: title, summary: title };
      },
    };
    const result = await this.session.callAdapter(adapter, {}, signal);
    // Only the review's own words are passed on. An error while saving can name places on the computer.
    if (result.isError) return invalid(13, result.localRefusal ? result.text : NOT_SAVED);
    return updated;
  }

  private async operation(frame: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.session.allowsScheduledConnector("local-files") || !sandboxAllowsFiles()) return invalid(13, UNAVAILABLE);
    const { method, name, dest } = frame;
    if (typeof name !== "string" || typeof method !== "string") return invalid(22);
    if (method === "check" && name === "/") return;
    const sched = { scheduled: this.session.ctx.scheduled };
    if (name === "/") {
      if (method === "stat") return { kind: "dir", size: 0, mode: 0o555 };
      if (method === "readDir") return usableGrants(this.session.state, "read", sched).map(f => ({ name: f.id, kind: "dir" }));
      return invalid(13, "Changes belong inside one of the shared folders.");
    }
    // Any probe or operation targeting a shared folder leaks existence/permissions via errno or response,
    // so taint the turn before any check or error return can expose filesystem state.
    this.session.recordPromptSource("local-files", method === "readFile" || method === "readDir", undefined, method === "readFile");
    const file = this.location(name, "read");
    if (method === "check") {
      if (frame.writable) this.location(name, "write");
      if (frame.mutation && this.commits.has(name)) {
        this.commits.delete(name);
      }
      return;
    }
    if (method === "readDir") {
      const { entries, truncated } = await fileRequest<{ entries: { name: string; kind: string }[]; truncated: boolean }>(
        usableGrants(this.session.state, "read", sched),
        "list",
        { path: file.path },
        undefined,
        undefined,
        sched,
      );
      this.location(name, "read");
      if (truncated) return invalid(75);
      return entries.filter(f => f.kind === "file" || f.kind === "folder").map(f => ({ name: f.name, kind: f.kind === "folder" ? "dir" : "file" }));
    }
    // Bind the operation before its first asynchronous stat, including the other side of a move.
    const mutating = CHANGES.has(method);
    const bindings = (mutating ? [name, ...(method === "rename" && typeof dest === "string" ? [dest] : [])] : []).map(key => {
      const { path, grant } = this.location(key, "write");
      const canonical = canonicalFolderGrant(grant);
      return { key, path, grant: canonical, revision: permissionRevision(canonical) };
    });
    const checkGrants = () => {
      signal.throwIfAborted();
      if (!this.session.allowsScheduledConnector("local-files")) return invalid(13);
      for (const bound of bindings) {
        const current = this.location(bound.key, "write");
        const canonical = canonicalFolderGrant(current.grant);
        if (current.path !== bound.path || canonical !== bound.grant || permissionRevision(canonical) !== bound.revision) return invalid(13, ACCESS_CHANGED);
      }
    };
    const original = await this.stat(name);
    checkGrants();
    if (method === "stat") {
      if (original.kind === "missing") return invalid(2);
      return { kind: original.kind === "directory" ? "dir" : "file", size: original.size,
        uid: 1000, gid: 1000, mode: (original.kind === "directory" ? 0o500 : 0o400) | (file.grant.mode === "write" ? 0o200 : 0) };
    }
    if (method === "readFile") {
      if (original.kind !== "file") return invalid(original.kind === "missing" ? 2 : 21);
      if (original.size > LIMIT) return invalid(27);
      const { offset = 0, length = LIMIT } = frame;
      if (typeof offset !== "number" || typeof length !== "number" || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || Math.min(offset, length) < 0) return invalid(22);
      const data = await fileRequest<string>(
        usableGrants(this.session.state, "read", sched),
        "workspaceRead",
        { path: file.path, stamp: original.stamp, offset, length: Math.min(length, LIMIT) },
        undefined,
        undefined,
        sched,
      );
      this.location(name, "read");
      return data;
    }
    this.location(name, "write");
    if (method === "writeFile") {
      if (typeof frame.data !== "string" || frame.data.length > 4 * Math.ceil(LIMIT / 3)) return invalid(27);
      const bytes = Buffer.from(frame.data, "base64");
      if (bytes.length > LIMIT || bytes.toString("base64") !== frame.data) return invalid(22);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const last = this.commits.get(name);
      if (last?.digest === digest && (last.failed || last.stamp === original.stamp)) { await last.result; return; }
      if (this.commits.size >= 4096 && !last) return invalid(28);
      const result = this.commit("write", name, original, signal, checkGrants, undefined, bytes);
      const record = { digest, stamp: original.stamp, failed: false, result };
      this.commits.set(name, record);
      const published = await result.catch(error => { record.failed = true; throw error; });
      if (published?.stamp) record.stamp = published.stamp;
      return;
    }
    if (method !== "mkdir" && method !== "rename" && method !== "unlink" && method !== "rmdir") return invalid(95);
    if (method === "rename" && typeof dest !== "string") return invalid(22);
    if (method === "mkdir" ? original.kind !== "missing" : original.kind === "missing") return invalid(method === "mkdir" ? 17 : 2);
    await this.commit(method, name, original, signal, checkGrants, typeof dest === "string" ? dest : undefined);
    this.commits.delete(name);
    if (typeof dest === "string") this.commits.delete(dest);
  }

  async reply(frame: Record<string, unknown>, signal: AbortSignal): Promise<{ value: unknown } | { errno: number; budgetExceeded?: string }> {
    try {
      if (this.session.scheduled) signal = scheduledAccessSignal(this.session.state, { app: "local-files" }, undefined, signal);
      signal.throwIfAborted();
      if (!this.session.allowsScheduledConnector("local-files") || !sandboxAllowsFiles()) return invalid(13, UNAVAILABLE);
      const budgetError = this.consumeBudget(frame);
      if (budgetError) return { errno: 13, budgetExceeded: budgetError };
      const value = await this.operation(frame, signal);
      signal.throwIfAborted();
      if (typeof frame.name === "string" && CHANGES.has(String(frame.method))) this.refused.delete(frame.name);
      if (["stat", "readDir", "readFile"].includes(String(frame.method))) {
        this.session.recordPromptSource("local-files", true, undefined, frame.method === "readFile");
      }
      return { value };
    } catch (err) {
      const known = err instanceof FsError;
      if (!signal.aborted) this.noteRefusal(frame, known ? err.reason : NOT_SAVED);
      return { errno: known ? err.errno : 13 };
    }
  }
}
