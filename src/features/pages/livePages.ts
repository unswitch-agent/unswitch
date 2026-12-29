// What Calendar, Inbox and Tasks show: the person's own accounts and to-do note, as the app reads them. Nothing else is put
// beside them, so every row can be opened, changed and deleted. Tasks typed while the note was away show until they are moved.
import type { TaskItem, TaskStatus } from "@unswitch/cards/tiles";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";
import { pageEvents, pageMessages, type PageTask, samePageAccount, type TaskChanged, type TaskPlace, type TasksPage } from "@shared/pages";
import type { SavedTile } from "@shared/tiles";
import { api } from "@/lib/api";
import { attempt, sameSession, useApp } from "@/lib/store";
import { useNotesLive } from "@/features/notes/notesLive";
import { useHeldEvents } from "./heldEvents";
import { useMovedEvents } from "./moveEvent";
import { pageAccounts } from "./pageAccounts";
import { pageApi } from "./pageApi";
import { useInbox } from "./underway";

const words = (title: string) => title.trim().toLowerCase();
/** Tasks that wait on the page itself, because the note couldn't be reached or an earlier version put them there. */
export function notInNote(items: readonly TaskItem[], own: readonly TaskItem[]): TaskItem[] {
  const known = new Set(own.map(item => words(item.title)));
  return items.filter(item => !known.has(words(item.title)));
}

export function useLiveTile(): (tile: SavedTile) => SavedTile {
  const sources = useMovedEvents(), mailboxes = useInbox();
  const connections = useApp(s => s.connections);
  const own = useApp(s => s.tasksPage?.items);
  const held = useHeldEvents();
  return tile => {
    const { id, content } = tile;
    if (id === "tile_calendar" && content.type === "calendar" && sources.length) {
      const names = pageAccounts("calendar", connections, sources);
      const events = pageEvents(sources, source => names.find(({ known }) => samePageAccount(known, source))?.name);
      return { ...tile, content: { ...content, events: held.size ? events.filter(event => !held.has(event.id)) : events } };
    }
    if (id === "tile_inbox" && content.type === "inbox" && mailboxes.length) {
      const names = pageAccounts("inbox", connections, mailboxes);
      return { ...tile, content: { ...content, messages: pageMessages(mailboxes, source => names.find(({ known }) => samePageAccount(known, source))?.name) } };
    }
    if (id === "tile_tasks" && content.type === "tasks" && own?.length) {
      return { ...tile, content: { ...content, items: [...own, ...notInNote(content.items, own)] } };
    }
    return tile;
  };
}

/** Runs now, again each time the person comes back to the window, and `every` so often while it is on screen. */
export function whileSeen(look: () => void, every?: number): () => void {
  const seen = () => { if (!document.hidden) look(); };
  seen();
  document.addEventListener("visibilitychange", seen);
  const turns = every && window.setInterval(seen, every);
  return () => { document.removeEventListener("visibilitychange", seen); window.clearInterval(turns); };
}
/** The same for as long as something is open. */
export function useWhileSeen(look: () => void, every?: number) {
  const now = useEffectEvent(look);
  useEffect(() => whileSeen(() => now(), every), [every]);
}
/** Goes up each time the accounts are looked at, for what is open beside them. */
export const useLookTurn = create(() => ({ turn: 0 }));
export function useEachLook(run: () => void) {
  const now = useEffectEvent(run);
  useEffect(() => useLookTurn.subscribe(() => now()), []);
}

let asked = 0;
async function readTasks() {
  const turn = ++asked, here = sameSession();
  const page = await api.tasksPage();
  if (turn === asked && here()) useApp.setState({ tasksPage: page });
}

export function useTasksCurrent(enabled: boolean) {
  useNotesLive(enabled);
  const version = useApp(s => s.notesVersion);
  useEffect(() => {
    if (!enabled) return;
    // The page keeps the tasks it has. The next change to a note, or coming back, reads them again.
    return whileSeen(() => void readTasks().catch(() => undefined));
  }, [enabled, version]);
}

/** Saves one change to the note. The answer is the note as it is now, so it replaces whatever was on its way. After a refusal the note is read again. */
export async function changeTasks<T extends TasksPage>(work: () => Promise<T>, before?: TasksPage | null): Promise<T | undefined> {
  const turn = ++asked, here = sameSession();
  const page = await attempt(work);
  if (page && turn === asked) useApp.setState({ tasksPage: page });
  if (!page && here()) void readTasks().catch(() => { if (before && here()) useApp.setState({ tasksPage: before }); });
  return page;
}

/** The note a task on the page is in, as it was read. Nothing when it isn't one of the note's. */
export function placeOf(id: string): TaskPlace | undefined {
  const { note, items } = useApp.getState().tasksPage ?? {};
  return note && items?.some(item => item.id === id) ? { id, note: { path: note.path, folder: note.folder, version: note.version } } : undefined;
}

/** Shows a change at once, and takes it back if the note could not be changed. The answer is where the task is now. */
async function changeInNote({ id, note }: TaskPlace, show: (item: PageTask) => PageTask, work: () => Promise<TaskChanged>): Promise<TaskPlace | undefined> {
  const before = useApp.getState().tasksPage;
  // The person may have chosen another note since, and a task there can have the same words.
  const here = before?.note && before.note.path === note.path && before.note.folder === note.folder;
  if (here) useApp.setState({ tasksPage: { ...before, items: before.items.map(item => item.id === id ? show(item) : item) } });
  return (await changeTasks(work, before))?.task;
}
export const tickInNote = (task: TaskPlace, status: TaskStatus) => changeInNote(task, item => ({ ...item, status }), () => api.setPageTask(task, status));
/** Gives a task another day, or none. */
export const dayInNote = (task: TaskPlace, due: string | null) => changeInNote(task, ({ due: _was, ...item }) => ({ ...item, ...(due ? { due } : {}) }), () => pageApi.editTask(task, { due }));
