// One note open in an editor: loading, autosave, live updates and what happens when it changed somewhere else.
// The Notes page, the side drawer and Canvas all use this, so an edit is protected the same way everywhere.
import type { NoteDocument } from "@shared/types";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerLogoutCleanup, useApp } from "@/lib/store";
import { useNotesLive } from "./notesLive";

const AUTOSAVE_MS = 600;

export type NoteSaveState = "saved" | "saving" | "unsaved" | "conflict";

interface OpenNote {
  path: string;
  body: string;
  /** What the runtime last said this note was. A save is refused if the note has moved on from it. */
  version?: string;
  dirty: boolean;
  /** Set when a save was refused. `current` is the note as it is now, or null when it is gone. */
  conflict?: { current: NoteDocument | null };
  saving?: Promise<void>;
  timer?: number;
  /** Counts edits and saves, so a slow read never replaces newer text. */
  step: number;
  /** Counts reads. Only the newest may say what the note is. */
  reads: number;
  /** Set once there is text to show. */
  loaded: boolean;
}

interface View { status: "loading" | "ready" | "failed"; content: string; revision: number; save: NoteSaveState; gone: boolean }

/** Edits that could not be saved. They wait here, so leaving a note never loses them. */
const unsaved = new Map<string, OpenNote>();
registerLogoutCleanup(() => unsaved.clear());

/** What waits for a note, or for the notes in a folder, follows a rename. When the note is deleted (`to` is null) it goes too. */
export function moveUnsaved(from: string, to: string | null) {
  // Picked out first, because the new path may lie inside the old one.
  const moving = [...unsaved.values()].filter(({ path }) => path === from || path.startsWith(`${from}/`));
  for (const note of moving) {
    unsaved.delete(note.path);
    if (to === null) continue;
    note.path = to + note.path.slice(from.length);
    unsaved.set(note.path, note);
  }
}

const sameText = (a: string, b: string) => a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");
const saveState = (note: OpenNote): NoteSaveState => note.conflict ? "conflict" : note.saving ? "saving" : note.dirty ? "unsaved" : "saved";

export function useNote(path: string | null) {
  const t = useT();
  const changes = useApp(s => s.notesVersion);
  useNotesLive(!!path);
  const open = useRef<OpenNote | null>(null);
  const [view, setView] = useState<View>({ status: "loading", content: "", revision: 0, save: "saved", gone: false });

  const show = useCallback((note: OpenNote, replaced = false) => {
    if (open.current !== note) return;
    setView(before => ({ status: "ready", content: note.body, revision: before.revision + (replaced ? 1 : 0), save: saveState(note), gone: note.conflict?.current === null }));
  }, []);

  const load = useCallback(async (note: OpenNote) => {
    if (note.dirty) return;
    const { step } = note, read = ++note.reads;
    const late = () => open.current !== note || note.dirty || note.step !== step || note.reads !== read;
    try {
      const doc = await api.readNote(note.path);
      if (late()) return;
      note.version = doc.version;
      if (note.loaded && sameText(doc.content, note.body)) return show(note);
      note.body = doc.content;
      note.loaded = true;
      show(note, true);
    } catch (err) {
      if (late()) return;
      if (!note.loaded || (err instanceof ApiError && err.status === 404)) setView(before => ({ ...before, status: "failed" }));
    }
  }, [show]);

  /** Resolves to true once nothing is left to save. */
  const save = useCallback(async (note: OpenNote): Promise<boolean> => {
    window.clearTimeout(note.timer);
    // One save at a time. Each needs the version the last one returned.
    while (note.saving) await note.saving;
    if (!note.dirty || note.conflict) return !note.dirty;
    const { body } = note;
    note.step++;
    note.saving = api.writeNote(note.path, body, note.version).then(({ note: saved }) => {
      note.version = saved.version;
      if (note.body === body) note.dirty = false;
    }, (err: unknown) => {
      if (err instanceof ApiError && err.code === "note-changed") note.conflict = { current: (err.data?.note ?? null) as NoteDocument | null };
      else useApp.getState().toast(err instanceof Error ? err.message : t("notes.saveError"), "bad");
    }).finally(() => { note.saving = undefined; });
    show(note);
    await note.saving;
    show(note);
    if (open.current !== note) {
      if (note.dirty) unsaved.set(note.path, note);
      else if (unsaved.get(note.path) === note) unsaved.delete(note.path);
    }
    return !note.dirty;
  }, [show, t]);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    if (!path) return;
    const kept = unsaved.get(path);
    const note: OpenNote = kept ?? { path, body: "", dirty: false, step: 0, reads: 0, loaded: false };
    unsaved.delete(path);
    open.current = note;
    if (kept) show(note, true);
    else {
      setView(before => ({ ...before, status: "loading", content: "", save: "saved", gone: false }));
      void load(note);
    }
    const flush = () => { void saveRef.current(note); };
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", hidden);
      open.current = null;
      if (note.conflict) unsaved.set(note.path, note);
      else flush();
    };
  }, [path, load, show]);

  const seen = useRef(changes);
  useEffect(() => {
    if (seen.current === changes) return;
    seen.current = changes;
    if (open.current) void load(open.current);
  }, [changes, load]);

  const edit = useCallback((body: string) => {
    const note = open.current;
    if (!note) return;
    note.body = body;
    note.dirty = true;
    note.step++;
    window.clearTimeout(note.timer);
    if (!note.conflict) note.timer = window.setTimeout(() => void saveRef.current(note), AUTOSAVE_MS);
    show(note);
  }, [show]);

  const saveNow = useCallback(async () => open.current ? saveRef.current(open.current) : true, []);

  /** Settles a conflict. Keeping an edit still checks the note again, in case it changed or was made again. */
  const resolve = useCallback((keep: "mine" | "theirs") => {
    const note = open.current;
    if (!note?.conflict) return;
    const { current } = note.conflict;
    note.conflict = undefined;
    note.version = current?.version;
    if (keep === "mine") return void saveRef.current(note);
    note.dirty = false;
    note.step++;
    if (!current) return setView(before => ({ ...before, status: "failed", save: "saved" }));
    note.body = current.content;
    show(note, true);
  }, [show]);

  /** Forgets an edit, for a note that is about to be deleted. */
  const discard = useCallback(() => {
    const note = open.current;
    if (!note) return;
    window.clearTimeout(note.timer);
    note.dirty = false;
    note.conflict = undefined;
  }, []);

  const reload = useCallback(() => {
    if (!open.current) return;
    setView(before => ({ ...before, status: "loading" }));
    open.current.loaded = false;
    void load(open.current);
  }, [load]);

  return { ...view, edit, save: view.save, saveNow, resolve, discard, reload };
}
