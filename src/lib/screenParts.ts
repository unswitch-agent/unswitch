// What voice can do on the page that is open. Each page says it here itself, so anything it doesn't name can't be done by
// voice, and an approval, a permission or a password never is one of them. See shared/screen.ts and src/features/screen.
import { useEffect, useRef } from "react";
import type { ChatAbout } from "@shared/chat-about";
import type { DraftWords, ScreenAct, ScreenAnswer, ScreenDraft, ScreenPlace, ScreenView } from "@shared/screen";
import type { SourceId } from "@shared/types";
import type { TileSize } from "@unswitch/cards/tiles";

/** `person`: they said it themselves. What the assistant asks for never changes an account without the person's own Yes. */
export type Asker = "person" | "assistant";
export type Outcome = ScreenAnswer | Promise<ScreenAnswer>;

/**
 * A question from this window about something the person can do here themselves, such as sending what is in the mail editor. It
 * isn't an approval: the assistant gets no permission from it, and a Yes does what a press on the page's own button does.
 */
export interface ScreenQuestion {
  id: string;
  kind: "send" | "write" | "delete" | "press";
  app: SourceId;
  account?: string;
  title: string;
  /** What is read aloud, where the kind of question alone says too little. Only the app's own words. */
  say?: string;
  fields: { label: string; value: string }[];
  body?: string;
  /** Does it, and says in a few words what happened. */
  run: () => Promise<string | undefined>;
}

/** Something on the page that can be opened. `words`: what a person may call it, the best name first. */
export interface ScreenItem { words: readonly (string | undefined)[]; open: () => void }

/** Where spoken words go while the person dictates. */
export interface Dictation {
  add: (words: string) => void;
  /** A new line, or a new paragraph. */
  skip: (whole?: true) => void;
  takeBack: () => void;
  /** False when there is a subject already, and the words belong in the text. */
  subject: (words: string) => boolean;
}

export interface ScreenPart {
  /** Where it is drawn. A tab that is off to the side is there too, and doesn't count. */
  root: () => Element | null | undefined;
  /** A window over the page. Until it closes, only what is in it can be used. */
  over?: true;
  /** What the page is about, in the order it shows them. */
  items?: () => readonly ScreenItem[];
  /** Other things with a name that open from here, such as tabs. They have no place in a list. */
  places?: () => readonly ScreenItem[];
  /** Still reading what it is going to show. */
  loading?: boolean;
  step?: (by: 1 | -1) => Outcome;
  tab?: (by: 1 | -1) => Outcome;
  acts?: Partial<Record<ScreenAct, (by: Asker) => Outcome>>;
  write?: (draft: ScreenDraft, words: DraftWords, by: Asker) => Outcome;
  calendar?: (to: { view?: ScreenView; day?: string }) => Outcome;
  /** Another time for an event. It always ends in a question to the person. */
  move?: (what: string | undefined, start: string, end?: string) => Outcome;
  search?: (what: string) => Outcome;
  tile?: (what: string, to: { size?: TileSize; place?: ScreenPlace; beside?: string }) => Outcome;
  dictate?: () => Dictation | undefined;
  /** What goes along with a message from this page, as its message box says. */
  about?: () => ChatAbout | undefined;
}

const parts: { readonly current: ScreenPart }[] = [];

/** Offers what a page can do for as long as it is there. */
export function useScreenPart(part: ScreenPart) {
  const latest = useRef(part);
  latest.current = part;
  useEffect(() => {
    parts.push(latest);
    return () => { parts.splice(parts.indexOf(latest), 1); };
  }, []);
}

const onScreen = ({ root }: ScreenPart) => { const at = root(); return !!at?.isConnected && !at.closest("[inert]"); };
const allShown = () => parts.map(({ current }) => current).filter(onScreen).reverse();

/** What can be used now, the last opened first. */
export function shownParts(): ScreenPart[] {
  const shown = allShown(), over = shown.find(part => part.over)?.root();
  return over ? shown.filter(part => over.contains(part.root() ?? null)) : shown;
}

/** Whether a window is open over the page. */
export const isCovered = () => allShown().some(part => part.over);
export const dictation = (): Dictation | undefined => shownParts().find(part => part.dictate)?.dictate?.();
/** What the person is on, also while a window is open over it. */
export const pageAbout = (): ChatAbout | undefined => allShown().find(part => part.about)?.about?.();
