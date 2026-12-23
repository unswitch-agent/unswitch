import { useCallback, useEffect, useState } from "react";
import { useApp } from "@/lib/store";
import { useNote } from "./useNote";

export function useNoteDrawer() {
  const path = useApp((s) => s.noteDrawerPath);
  const isNotion = useApp((s) => s.settings.notes?.provider === "notion");
  const note = useNote(isNotion ? null : path);
  const { saveNow } = note;
  const [editing, setEditing] = useState(false);
  const close = useCallback(() => useApp.getState().closeNoteDrawer(), []);

  useEffect(() => setEditing(false), [path, isNotion]);

  useEffect(() => {
    if (!path) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"]')) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [path, close]);

  const toggleEdit = useCallback(async () => {
    if (editing) await saveNow();
    setEditing((v) => !v);
  }, [editing, saveNow]);

  return { ...note, path, isNotion, editing: editing || note.save === "conflict", toggleEdit: () => void toggleEdit(), close };
}
