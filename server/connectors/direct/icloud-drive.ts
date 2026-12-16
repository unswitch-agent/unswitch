// Direct local iCloud Drive connector using Apple's synced local folder
// (~/Library/Mobile Documents/com~apple~CloudDocs on macOS),
// confined by the exact same OS sandbox driver (Seatbelt / Bubblewrap)
// and secret/script guardrails as local shared folders.

import path from "node:path";
import { opt, str } from "@earendil-works/pi-schema";
import type { FolderGrant } from "../../../shared/types.ts";
import type { ToolSpec } from "../../core/tools.ts";
import { assertAccessibleHostPath, effectiveFolderGrant } from "../../files/grants.ts";
import { bestGrant, inside, realTarget } from "../../files/paths.ts";
import { probeICloudDrive } from "./icloud-drive-probe.ts";
export { probeICloudDrive };
import { sandboxAllowsFiles } from "../../files/sandbox/index.ts";
import { buildFolderTools } from "../../files/tools.ts";
import { user } from "../../store/db.ts";
import {
  type DirectAccountSecret,
  checkedDirectConnection,
  directAccountReads,
  directChangeReads,
  directSources,
  listDirectSecrets,
  resolveDirectAccounts,
  reviewDirectAction,
  secretDisplayLabel,
  touchDirectUsed,
} from "./store.ts";

function buildSandboxGrants(userId: string): FolderGrant[] {
  const state = user(userId);
  const conn = state.connections.find((c) => c.app === "icloud-drive");
  if (conn?.state !== "ready") return [...state.folders];
  const mode: FolderGrant["mode"] = (conn.access ?? "ask") === "read" ? "read" : "write";
  const byPath = new Map<string, FolderGrant>();
  for (const g of state.folders) {
    byPath.set(realTarget(g.path), g);
  }
  for (const s of listDirectSecrets("icloud-drive")) {
    if (!s.folderPath) continue;
    const resolved = realTarget(s.folderPath);
    const existing = byPath.get(resolved);
    if (existing) {
      // Never widen an existing read-only grant via a duplicate path.
      const stricterMode: FolderGrant["mode"] = existing.mode === "read" || mode === "read" ? "read" : "write";
      byPath.set(resolved, {
        ...existing,
        mode: stricterMode,
        writePolicy: existing.writePolicy === "never" && conn.access === "write" ? "never" : "ask",
      });
    } else {
      byPath.set(resolved, {
        id: `icloud:${s.id}`,
        path: resolved,
        name: secretDisplayLabel(s),
        mode: bestGrant(state.folders, resolved)?.mode === "read" ? "read" : mode,
        writePolicy: conn.access === "write" && bestGrant(state.folders, resolved)?.writePolicy !== "ask" ? "never" : "ask",
        addedAt: s.connectedAt,
      });
    }
  }
  return [...byPath.values()];
}

function resolveICloudTarget(userId: string, rawPath: unknown, accountRef: unknown, need: "read" | "write"): { acct: DirectAccountSecret; root: string; target: string } {
  const checked = checkedDirectConnection(userId, "icloud-drive", need === "write");
  if (checked.outcome === "refuse") throw new Error(checked.reason);
  const acct = resolveDirectAccounts("icloud-drive", "iCloud Drive", accountRef, { requireSingle: need === "write" })[0];
  if (!acct.folderPath) throw new Error("iCloud Drive folder path is missing.");
  const root = realTarget(acct.folderPath);
  const input = typeof rawPath === "string" ? rawPath.trim() : "";
  const candidate = !input || input === "/" || input === "."
    ? root
    : path.isAbsolute(input)
      ? input
      : path.join(root, input);
  const target = realTarget(candidate);
  if (!inside(root, target)) {
    throw new Error(`That path is outside your connected iCloud Drive folder (${root}).`);
  }
  assertAccessibleHostPath(target);
  if (need === "write" && bestGrant(user(userId).folders, target)?.mode === "read") throw new Error("That folder is shared for reading only.");
  return { acct, root, target };
}

export function buildICloudDriveTools(): ToolSpec[] {
  const app = "icloud-drive" as const;
  return buildFolderTools({
    prefix: "icloud_drive",
    app,
    accountParam: opt(str({ description: "Optional iCloud Drive folder label when multiple iCloud Drive folders are connected." })),
    labels: {
      list: "Browse iCloud Drive",
      search: "Search iCloud Drive",
      read: "Read iCloud Drive file",
      edit: "Update iCloud Drive file",
      write: "Save iCloud Drive file",
    },
    descriptions: {
      list: "List files and folders inside the user's connected iCloud Drive folder. Pass a relative path inside iCloud Drive (or omit for the root).",
      search: "Search files in the user's connected iCloud Drive by filename and text content.",
      read: "Read text, PDF, DOCX, XLSX, PPTX or JPEG/PNG from the connected iCloud Drive folder. For missing OCR details, use online_ocr=true to request a visual check. Supports start_page and end_page for PDFs.",
      edit: "Apply targeted search-and-replace edits to an existing text file in iCloud Drive. Prefer this over icloud_drive_write for existing files.",
      write: "Create a new text file, or replace a small text file, in the user's connected iCloud Drive folder.",
    },
    paramDesc: {
      listPath: "Relative path inside iCloud Drive (or absolute path inside it). Omit for the root.",
      searchFolder: "Optional subfolder inside iCloud Drive to narrow the search.",
      readPath: "Relative path inside iCloud Drive or absolute path inside it.",
      editPath: "Relative path inside iCloud Drive or absolute path inside it.",
      editOld: "Exact existing text to replace.",
      editNew: "Replacement text.",
      editsList: "Ordered list of targeted edits.",
      writePath: "Relative path inside iCloud Drive or absolute path inside it.",
      writeContent: "Complete text content to write.",
    },
    running: {
      list: (a) => `Looking in iCloud Drive${a.path ? ` (${path.basename(String(a.path))})` : ""}`,
      search: (a) => `Searching iCloud Drive for “${String(a.query ?? "").trim()}”`,
      read: (a) => `Reading ${path.basename(String(a.path ?? "")) || "file"} from iCloud Drive`,
      edit: (a) => `Updating ${path.basename(String(a.path ?? "")) || "file"} in iCloud Drive`,
      write: (a) => `Saving ${path.basename(String(a.path ?? "")) || "file"} to iCloud Drive`,
    },
    cardTitles: {
      edit: "Update this iCloud Drive file?",
      replace: "Replace this iCloud Drive file?",
      create: "Save this new iCloud Drive file?",
    },
    listSummarySuffix: " in iCloud Drive",
    emptySearchText: "Nothing matched in iCloud Drive.",
    showTruncatedInSummary: false,
    missingEditReason: "That file does not exist yet. Use icloud_drive_write to create it.",
    resolveRead: (userId, rawPath, args, _kind, opts) => {
      const target = resolveICloudTarget(userId, rawPath, args.account, "read").target;
      if (opts?.scheduled) {
        const folder = bestGrant(user(userId).folders, target);
        if (folder && !effectiveFolderGrant(folder, true)) {
          throw new Error(`${folder.name} is turned off for scheduled tasks.`);
        }
      }
      return { path: target, grants: buildSandboxGrants(userId) };
    },
    resolveWrite: (userId, rawPath, args, opts) => {
      const resolved = resolveICloudTarget(userId, rawPath, args.account, "write");
      const rawFolder = bestGrant(user(userId).folders, resolved.target);
      const effectiveFolder = rawFolder ? effectiveFolderGrant(rawFolder, opts?.scheduled === true) : undefined;
      if (rawFolder && !effectiveFolder) {
        throw new Error(`${rawFolder.name} is turned off for scheduled tasks.`);
      }
      return {
        path: resolved.target,
        grants: buildSandboxGrants(userId),
        grant: effectiveFolder
          ? { path: effectiveFolder.path, mode: effectiveFolder.mode, writePolicy: effectiveFolder.writePolicy, allowUntrustedUpdates: effectiveFolder.allowUntrustedUpdates }
          : { path: resolved.root, mode: "write", writePolicy: "never" },
        accountId: resolved.acct.id,
        accountLabel: secretDisplayLabel(resolved.acct),
      };
    },
    canInspectWrite: (userId) => checkedDirectConnection(userId, app, true).outcome !== "refuse",
    sources: (args) => directSources(app, args.account, "first"),
    readAccountReads: (actionLabel) => (args) => directAccountReads(app, actionLabel, args, "first"),
    writeAccountReads: (toolName) => (args, ctx) => directChangeReads(ctx.userId, app, toolName, args),
    reviewRead: (_args, ctx) => reviewDirectAction(ctx.userId, app, null),
    reviewWrite: (ctx, resolved, decision, buildCard) => {
      const forceAsk = decision.outcome === "ask";
      return reviewDirectAction(ctx.userId, app, "write", () => buildCard(forceAsk), {
        ...ctx,
        forceAsk,
        sendsContent: true,
        accountId: resolved.accountId,
      });
    },
    afterRun: (userId) => touchDirectUsed(userId, app),
  });
}

export function readyICloudDriveTools(userId: string): ToolSpec[] {
  if (!sandboxAllowsFiles()) return [];
  const conn = user(userId).connections.find((c) => c.app === "icloud-drive");
  return conn?.state === "ready" ? buildICloudDriveTools() : [];
}
