import fs from "node:fs";
import path from "node:path";
import { realTarget, unsafeNotesRoot } from "./paths.ts";
import { findObsidianRoot } from "./rules.mjs";

export { findObsidianRoot };

export function sharedNotesRoot(state: { settings: { notes?: { provider?: string; path?: string } } }): string | undefined {
  const notes = state.settings.notes;
  return notes?.provider === "obsidian" && notes.path ? realTarget(notes.path) : undefined;
}

/**
 * Returns configured Obsidian vault roots outside the app's data directory so the broker passes
 * them to the confined file worker for active-note content validation. Read before the worker
 * starts, and only accepted if each path is a non-symlink directory eligible to be shared.
 */
export function notesFolderOutsideData(dataDir: string): string[] {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")) as {
      users?: Record<string, { settings?: { notes?: { provider?: unknown; path?: unknown } } }>;
    };
    const out: string[] = [];
    for (const u of Object.values(state.users ?? {})) {
      if (out.length >= 4) break;
      const notes = u?.settings?.notes;
      if (notes?.provider !== "obsidian" || typeof notes.path !== "string" || !path.isAbsolute(notes.path)) continue;
      let st: fs.Stats;
      try {
        // Reject symlinks directly so a compromised runtime cannot swap a link into state.json.
        st = fs.lstatSync(notes.path);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const resolved = realTarget(notes.path);
      if (resolved !== path.resolve(notes.path)) continue;
      if (!unsafeNotesRoot(resolved, dataDir)) out.push(resolved);
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}
