// Built-in hierarchical Markdown notes & to-do configuration HTTP routes.
// Built-in notes live under `<DATA_DIR>/notes`; Obsidian vault operations route through the confined file-worker.

import { Hono } from "hono";
import type { NotesProvider } from "../../shared/types.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import {
  configureNotesPreferenceAsync,
  createNoteFolderAsync,
  currentNotesConfig,
  deleteNoteEntryAsync,
  getNotesWorkspaceAsync,
  readNoteAsync,
  renameNoteEntryAsync,
  writeNoteAsync,
} from "../notes/store.ts";
import { oneOf, parseJsonObject, plainError } from "./validation.ts";

const uid = LOCAL_USER;
const PROVIDERS: readonly NotesProvider[] = ["builtin", "obsidian", "notion"];

export const notesRoutes = new Hono();

notesRoutes.get("/notes", async (c) => {
  const workspace = await getNotesWorkspaceAsync(uid);
  return c.json({ config: currentNotesConfig(uid), workspace });
});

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
    const doc = await writeNoteAsync(uid, rel, content);
    emit(uid, { type: "notes.changed", path: doc.path });
    return c.json({ note: doc, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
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
    return c.json({ path, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.delete("/notes/entry", async (c) => {
  const rel = c.req.query("path") ?? "";
  try {
    await deleteNoteEntryAsync(uid, rel);
    emit(uid, { type: "notes.changed" });
    return c.json({ ok: true, workspace: await getNotesWorkspaceAsync(uid) });
  } catch (err) {
    return c.json({ error: plainError(err) }, 400);
  }
});

notesRoutes.put("/notes/config", async (c) => {
  const body = await parseJsonObject(c);
  if (!body) return c.json({ error: "Expected a JSON object body." }, 400);
  const provider = oneOf(body.provider, PROVIDERS);
  if (!provider) return c.json({ error: "Choose builtin, obsidian, or notion." }, 400);
  const path = typeof body.path === "string" ? body.path : undefined;
  try {
    const { config, workspace } = await configureNotesPreferenceAsync(uid, { provider, path });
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
