// What the rest of the app may know about an open Canvas dock. It is kept apart from the Canvas page, so sending
// a message never loads Canvas.
import type { DockFocus, NewDockPanel } from "@shared/docks";
import type { Chat } from "@shared/types";
import { create } from "zustand";

interface DockLink {
  chatId: string;
  focus: () => DockFocus;
  /** Finishes saving, so the assistant reads the values the person can see. */
  settle: () => Promise<void>;
}

let link: DockLink | null = null;

export function linkDock(next: DockLink): () => void {
  link = next;
  return () => { if (link === next) link = null; };
}

export async function dockFocus(chatId: string): Promise<DockFocus | undefined> {
  const open = link;
  if (open?.chatId !== chatId) return undefined;
  await open.settle();
  return open.focus();
}

interface DockHere {
  /** The file each file panel shows, by panel ID. */
  files: ReadonlyMap<string, string>;
  /** Puts something in the dock, in the panel it was made for if that is still open. Says no when it can't be there. */
  show: (panel: NewDockPanel, into?: string) => boolean;
}
/** The dock on this page. */
export const useDockHere = create<{ dock: DockHere | null }>(() => ({ dock: null }));

/** Scheduled, Today and messaging conversations stay out of docks. */
export const canHaveDock = (chat: Chat) => !chat.todayRunId && !chat.scheduledTaskId && !chat.externalOrigin;

/** Conversations this window sent a message in. A dock the assistant opens takes over only the window that asked. */
export const askedHere = new Set<string>();
