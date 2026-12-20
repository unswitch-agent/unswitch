import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

export type DrawerSaveState = "saved" | "saving" | "unsaved";

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function useNoteDrawer() {
  const t = useT();
  const path = useApp((s) => s.noteDrawerPath);
  const notesVersion = useApp((s) => s.notesVersion);
  const isNotion = useApp((s) => s.settings.notes?.provider === "notion");
  const close = useCallback(() => useApp.getState().closeNoteDrawer(), []);

  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saveState, setSaveState] = useState<DrawerSaveState>("saved");
  const [externalRevision, setExternalRevision] = useState(0);

  const loadSeqRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const contentRef = useRef("");
  const pathRef = useRef<string | null>(null);
  const lastSavedRef = useRef<{ path: string; body: string } | null>(null);

  contentRef.current = content;
  pathRef.current = path;

  const flushSave = useCallback(async (targetPath?: string | null, bodyOverride?: string) => {
    const target = targetPath ?? pathRef.current;
    const body = bodyOverride ?? contentRef.current;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!target || !dirtyRef.current) return;
    setSaveState("saving");
    const res = await attempt(() => api.writeNote(target, body), t("notes.saveError"));
    if (res) {
      lastSavedRef.current = { path: target, body: normalizeLineEndings(body) };
      if (pathRef.current === target && contentRef.current === body) {
        dirtyRef.current = false;
        setSaveState("saved");
      }
    } else if (pathRef.current === target) {
      setSaveState("unsaved");
    }
  }, [t]);

  const reload = useCallback(async (targetPath: string, background = false) => {
    const seq = ++loadSeqRef.current;
    if (!background) {
      setLoading(true);
      setError(false);
    }
    try {
      const doc = await api.readNote(targetPath);
      if (seq !== loadSeqRef.current) return;
      const diskNormalized = normalizeLineEndings(doc.content);
      const isSelfSave =
        lastSavedRef.current?.path === targetPath && lastSavedRef.current.body === diskNormalized;
      if (background && (dirtyRef.current || isSelfSave || diskNormalized === normalizeLineEndings(contentRef.current))) {
        return;
      }
      setContent(doc.content);
      contentRef.current = doc.content;
      setExternalRevision((r) => r + 1);
      dirtyRef.current = false;
      setSaveState("saved");
      setError(false);
    } catch {
      if (seq !== loadSeqRef.current || background) return;
      setError(true);
    } finally {
      if (seq === loadSeqRef.current && !background) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!path || isNotion) {
      setEditing(false);
      setError(false);
      setLoading(false);
      dirtyRef.current = false;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      return;
    }
    setEditing(false);
    dirtyRef.current = false;
    setSaveState("saved");
    void reload(path, false);
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [path, isNotion, reload]);

  useEffect(() => {
    if (!path || isNotion || notesVersion === 0) return;
    void reload(path, true);
  }, [notesVersion, path, isNotion, reload]);

  useEffect(() => {
    if (!path) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"]')) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [path, close]);

  const scheduleSave = useCallback((nextText: string) => {
    setContent(nextText);
    contentRef.current = nextText;
    dirtyRef.current = true;
    setSaveState("unsaved");
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    const target = pathRef.current;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave(target, nextText);
    }, 600);
  }, [flushSave]);

  const toggleEdit = useCallback(async () => {
    if (editing && dirtyRef.current) await flushSave();
    setEditing((v) => !v);
  }, [editing, flushSave]);

  const handleClose = useCallback(async () => {
    if (dirtyRef.current) await flushSave();
    close();
  }, [flushSave, close]);

  return {
    path,
    isNotion,
    content,
    loading,
    error,
    editing,
    saveState,
    externalRevision,
    reload: () => (path ? void reload(path, false) : undefined),
    scheduleSave,
    flushSave: () => void flushSave(),
    toggleEdit: () => void toggleEdit(),
    close: () => void handleClose(),
  };
}
