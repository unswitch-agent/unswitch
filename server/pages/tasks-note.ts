// Which note the Tasks page reads.
import { SUPPORTED_LOCALES } from "../../shared/brand.ts";
import { translator } from "../../shared/messages.ts";
import type { UserState } from "../store/db.ts";

export const todoFile = (locale?: string) => translator(locale)("notes.todoFile");

/** The note the person chose, then the to-do note the app made, under the name it has in any language. */
export const tasksNoteNames = ({ pages, settings }: Pick<UserState, "pages" | "settings">): string[] =>
  [...new Set([...(pages?.tasksNote ? [pages.tasksNote] : []), todoFile(settings.locale), ...SUPPORTED_LOCALES.map(({ code }) => todoFile(code))])];

/** Whether the page most likely shows this note, without looking at the folder. */
export const isTasksNote = (state: Pick<UserState, "pages" | "settings">, path: string): boolean => {
  const [first] = tasksNoteNames(state);
  return state.pages?.tasksNote ? path === first : tasksNoteNames(state).includes(path);
};
