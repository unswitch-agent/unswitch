// Built-in hierarchical Markdown notes & to-do configuration HTTP routes.
// Built-in notes live under `<DATA_DIR>/notes`; Obsidian vault operations route through the confined file-worker.

import { Hono } from "hono";
import type { NotesProvider } from "../../shared/types.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import {
  configureNotesPreferenceAsync,
  createNoteAsync,
  createNoteFolderAsync,
  currentNotesConfig,
  deleteNoteEntryAsync,
  getNotesWorkspaceAsync,
  NoteChangedError,
  notesFingerprint,
  readNoteAsync,
  renameNoteEntryAsync,
  saveNoteAsync,
  sharedNotesWorkspace,
} from "../notes/store.ts";
import { checkNotesChangesAndReindex, clearNotesSearchCache, scheduleNotesIndexSync } from "../notes/search.ts";
import { scrubLearningForDeletedSource } from "../learning/store.ts";
import { pollTriggers } from "../triggers/evaluator.ts";
import { oneOf, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
const PROVIDERS: readonly NotesProvider[] = ["builtin", "obsidian"];

export const notesRoutes = new Hono();

notesRoutes.get("/notes", async (c) => {
  const workspace = await sharedNotesWorkspace(uid);
  if (!workspace.vaultIssue) {
    void checkNotesChangesAndReindex(uid, {
      prelistedTree: { provider: workspace.provider, root: workspace.rootPath, tree: workspace.tree },
    });
  }
  return c.json({ config: currentNotesConfig(uid), workspace, fingerprint: notesFingerprint(workspace) });
});

// A window with notes on it asks this every few seconds, to show what Obsidian or another program changed.
notesRoutes.get("/notes/fingerprint", async c => c.json({ fingerprint: notesFingerprint(await sharedNotesWorkspace(uid)) }));

notesRoutes.get("/notes/file", async (c) => {
  const rel = c.req.query("path") ?? "";
  try {
    return c.json(await readNoteAsync(uid, rel));
  } catch (err) {
    return c.json({ error: plainError(err) }, 404);
  }
});

notesRoutes.put("/notes/file", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const rel = typeof body.path === "string" ? body.path : "";
  const content = typeof body.content === "string" ? body.content : "";
  try {
    // An edit names the version it started from. Without one this is a new note, which never replaces another.
    const { version } = body, edit = typeof version === "string";
    const doc = edit ? await saveNoteAsync(uid, rel, content, version) : await createNoteAsync(uid, rel, content);
    emit(uid, { type: "notes.changed", path: doc.path });
    scheduleNotesIndexSync(uid, doc.path);
    void pollTriggers(uid);
    // An edit leaves the list as it was, and autosave comes often.
    return c.json(edit ? { note: doc } : { note: doc, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    if (err instanceof NoteChangedError) return c.json({ error: err.message, code: "note-changed", note: err.current }, 409);
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.post("/notes/folder", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const rel = typeof body.path === "string" ? body.path : "";
  try {
    const path = await createNoteFolderAsync(uid, rel);
    emit(uid, { type: "notes.changed" });
    return c.json({ path, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.post("/notes/rename", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : "";
  try {
    const path = await renameNoteEntryAsync(uid, from, to);
    emit(uid, { type: "notes.changed", path });
    scheduleNotesIndexSync(uid);
    return c.json({ path, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.delete("/notes/entry", async (c) => {
  const rel = c.req.query("path") ?? "";
  try {
    await deleteNoteEntryAsync(uid, rel);
    scrubLearningForDeletedSource(uid, { notePath: rel });
    emit(uid, { type: "notes.changed" });
    scheduleNotesIndexSync(uid);
    return c.json({ ok: true, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.put("/notes/config", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const provider = oneOf(body.provider, PROVIDERS);
  if (!provider) return c.json({ error: "Choose builtin or obsidian." }, 400);
  const path = typeof body.path === "string" ? body.path : undefined;
  try {
    const { config, workspace } = await configureNotesPreferenceAsync(uid, { provider, path });
    clearNotesSearchCache(uid);
    scheduleNotesIndexSync(uid);
    const state = user(uid);
    return c.json({
      config,
      workspace,
      settings: state.settings,
      folders: state.folders,
      memories: state.memories,
    });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});
