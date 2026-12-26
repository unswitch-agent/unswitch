// What two tiles on Start need that the app doesn't keep: the newest notes, and the saved canvases.
import { useEffect, useState } from "react";
import { readableMarkdown } from "@shared/cards";
import type { DockSummary } from "@shared/docks";
import type { NoteTreeNode } from "@shared/types/notes";
import { useNotesLive } from "@/features/notes/notesLive";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";

export interface RecentNote { path: string; name: string; at: number }
/** The newest notes, and the first words of the latest one. */
export interface RecentNotes { notes: RecentNote[]; text: string; away: boolean }

const files = (nodes: readonly NoteTreeNode[]): RecentNote[] => nodes.flatMap(node => node.kind === "folder" ? files(node.children ?? []) : { path: node.path, name: node.name.replace(/\.md$/i, ""), at: node.updatedAt ?? 0 });

async function readNotes(): Promise<RecentNotes> {
  const { workspace } = await api.getNotes();
  const notes = files(workspace.tree).sort((a, b) => b.at - a.at);
  // A note without words, or one that went away a moment ago, still has its name.
  const words = notes[0] && await api.readNote(notes[0].path).then(({ content }) => readableMarkdown(content).text, () => "");
  return { notes, text: words ?? "", away: !!workspace.vaultIssue };
}

/** Undefined while they are read, and null when they could not be. */
export function useRecentNotes(enabled: boolean): RecentNotes | null | undefined {
  useNotesLive(enabled);
  const version = useApp(s => s.notesVersion);
  const [found, setFound] = useState<RecentNotes | null>();
  useEffect(() => {
    if (!enabled) return;
    let left = false;
    void readNotes().catch(() => null).then(notes => { if (!left) setFound(notes); });
    return () => { left = true; };
  }, [enabled, version]);
  return found;
}

export function useDocks(enabled: boolean): DockSummary[] | null | undefined {
  const changed = useApp(s => s.dockRevisions);
  const [docks, setDocks] = useState<DockSummary[] | null>();
  useEffect(() => {
    if (!enabled) return;
    let left = false;
    void api.listDocks().then(({ docks: all }) => all.toSorted((a, b) => b.updatedAt - a.updatedAt), () => null).then(all => { if (!left) setDocks(all); });
    return () => { left = true; };
  }, [enabled, changed]);
  return docks;
}
