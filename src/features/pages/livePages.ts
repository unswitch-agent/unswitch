// Calendar, Inbox and Tasks show two things together: what the app reads from the person's own accounts and note, and what the
// assistant put on the tile. They are joined here, on screen, and nowhere else.
import { useEffect } from "react";
import { type AccountPage, isFreeToRead, pageEvents, pageMessages, type PageSource, samePageAccount, type TasksPage } from "@shared/pages";
import type { SavedTile } from "@shared/tiles";
import { api } from "@/lib/api";
import { attempt, useApp } from "@/lib/store";
import { pageAccounts, setPage } from "./pageAccounts";

const words = (title: string) => title.trim().toLowerCase();

export function useLiveTile(): (tile: SavedTile) => SavedTile {
  const { sources } = useApp(s => s.pages.calendar);
  const { sources: mailboxes } = useApp(s => s.pages.inbox);
  const connections = useApp(s => s.connections);
  const own = useApp(s => s.tasksPage?.items);
  return tile => {
    const { id, content } = tile;
    if (id === "tile_calendar" && content.type === "calendar" && sources.length) {
      const names = pageAccounts("calendar", connections, sources);
      return { ...tile, content: { ...content, events: pageEvents(sources, content.events, source => names.find(({ known }) => samePageAccount(known, source))?.name) } };
    }
    if (id === "tile_inbox" && content.type === "inbox" && mailboxes.length) {
      const names = pageAccounts("inbox", connections, mailboxes);
      return { ...tile, content: { ...content, messages: pageMessages(mailboxes, content.messages, source => names.find(({ known }) => samePageAccount(known, source))?.name) } };
    }
    if (id === "tile_tasks" && content.type === "tasks" && own?.length) {
      const known = new Set(own.map(item => words(item.title)));
      return { ...tile, content: { ...content, items: [...own, ...content.items.filter(item => !known.has(words(item.title)))] } };
    }
    return tile;
  };
}

/** Runs now, and again each time the person comes back to the window. */
function whileSeen(look: () => void): () => void {
  const seen = () => { if (!document.hidden) look(); };
  seen();
  document.addEventListener("visibilitychange", seen);
  return () => document.removeEventListener("visibilitychange", seen);
}

export const lookAtPage = async (page: AccountPage, options: { force?: boolean; free?: boolean }) => setPage(page, await api.refreshPage(page, options));

/** Reads the accounts on this page again. Start leaves out the ones that count against a limit, so `free` is for Start. */
export function usePageCurrent(page: AccountPage, enabled: boolean, free: boolean) {
  const any = useApp(s => s.pages[page].sources.some((source: PageSource) => !free || isFreeToRead(source.app) || !source.checkedAt));
  useEffect(() => {
    if (!enabled || !any) return;
    // Each account on the page says when it was last read, so a look that failed needs no message of its own.
    return whileSeen(() => void lookAtPage(page, { free }).catch(() => undefined));
  }, [page, enabled, any, free]);
}

let asked = 0;
async function readTasks() {
  const turn = ++asked;
  const page = await api.tasksPage();
  if (turn === asked) useApp.setState({ tasksPage: page });
}

export function useTasksCurrent(enabled: boolean) {
  const version = useApp(s => s.notesVersion);
  useEffect(() => {
    if (!enabled) return;
    // The page keeps the tasks it has. The next change to a note, or coming back, reads them again.
    return whileSeen(() => void readTasks().catch(() => undefined));
  }, [enabled, version]);
}

/** Saves one change to the note. The answer is the note as it is now, so it replaces whatever was on its way. */
export async function changeTasks(work: () => Promise<TasksPage>): Promise<boolean> {
  const turn = ++asked;
  const page = await attempt(work);
  if (page && turn === asked) useApp.setState({ tasksPage: page });
  return !!page;
}

/** Ticks a task in the note at once, and takes it back if the note could not be changed. False when it isn't one of the note's. */
export function tickInNote(id: string, status: "todo" | "doing" | "done"): boolean {
  const before = useApp.getState().tasksPage;
  if (!before?.items.some(item => item.id === id)) return false;
  useApp.setState({ tasksPage: { ...before, items: before.items.map(item => item.id === id ? { ...item, status } : item) } });
  void changeTasks(() => api.setPageTask(id, status)).then(done => { if (!done) void readTasks().catch(() => useApp.setState({ tasksPage: before })); });
  return true;
}
