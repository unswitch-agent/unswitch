// What someone can do with Unswitch's own screens by voice: go somewhere, open something, use any control on the page, change
// how it looks, or prepare a message or an event. The window carries it out. Nothing on this list sends or saves in an account
// by itself: the window asks the person first, and only their own Yes goes on. The window answers with one of a few fixed words
// and the app's own names for the controls on the page. What else is on screen never reaches the assistant this way.
import { TILE_SIZES, type TileSize } from "@unswitch/cards/tiles";
import { isRecord } from "./record.ts";
import { START_THEMES, type StartTheme, THEME_COLORS, type ThemeColor } from "./types/settings.ts";

export const SCREEN_PAGES = ["start", "today", "calendar", "tasks", "inbox", "projects", "schedules", "memory", "files", "notes", "canvas", "connections", "skills", "settings", "chat"] as const;
export type ScreenPage = (typeof SCREEN_PAGES)[number];

export const SCREEN_ACTS = ["archive", "trash", "read", "unread", "send", "save", "delete", "discard", "undo", "close", "back"] as const;
export type ScreenAct = (typeof SCREEN_ACTS)[number];

export const SCREEN_DRAFTS = ["reply", "reply_all", "forward", "mail", "event"] as const;
export type ScreenDraft = (typeof SCREEN_DRAFTS)[number];

export const SCREEN_VIEWS = ["day", "week", "month"] as const;
export type ScreenView = (typeof SCREEN_VIEWS)[number];
export const SCREEN_PLACES = ["first", "last", "earlier", "later", "before", "after", "off"] as const;
export type ScreenPlace = (typeof SCREEN_PLACES)[number];
/** How often a new event repeats, for the rules that need no more than a word. */
export const SCREEN_REPEATS = ["never", "day", "weekday", "week", "month", "year"] as const;
export type ScreenRepeat = (typeof SCREEN_REPEATS)[number];
export const SCREEN_SCROLLS = ["up", "down", "top", "bottom"] as const;
const MODES = ["light", "dark", "system"] as const;

export interface DraftWords { to?: string; subject?: string; text?: string; title?: string; start?: string; end?: string; place?: string; repeat?: ScreenRepeat }

export type ScreenStep =
  | { do: "go"; page: ScreenPage }
  /** By what it says, or by its place in the list: 1 is the first and -1 the last. */
  | { do: "open"; what?: string; at?: number }
  /** The next or previous message, or days on a calendar. */
  | { do: "step"; by: 1 | -1 }
  | { do: "tab"; by: 1 | -1 }
  | { do: "scroll"; to: (typeof SCREEN_SCROLLS)[number] }
  /** Looks for messages, in every account that is on the page. */
  | { do: "search"; what: string }
  | { do: "look"; theme?: StartTheme; mode?: (typeof MODES)[number]; color?: ThemeColor }
  | { do: "tile"; what: string; size?: TileSize; place?: ScreenPlace; beside?: string }
  | { do: "calendar"; view?: ScreenView; day?: string }
  | { do: "act"; act: ScreenAct }
  | { do: "write"; draft: ScreenDraft } & DraftWords
  /** Another time for an event. Without `what`, the one that is chosen. */
  | { do: "move"; what?: string; start: string; end?: string }
  /** Any control on the page, by its name. `in` says which row or group it is in. `on` leaves a switch alone that is so already. */
  | { do: "press"; what: string; in?: string; on?: boolean }
  /** Puts something in a text field, or chooses it from a list. `enter` presses the Enter key after it. */
  | { do: "fill"; what: string; text: string; in?: string; enter?: true };
export type ScreenDo = ScreenStep["do"];
export const SCREEN_DOS = ["go", "open", "step", "tab", "scroll", "search", "look", "tile", "calendar", "act", "write", "move", "press", "fill"] as const satisfies readonly ScreenDo[];

/** `asked`: it waits for the person's own Yes. `missing`: something has to be filled in first. `by_hand`: only a press on the screen counts. */
export const SCREEN_ANSWERS = ["done", "asked", "not_found", "several", "not_here", "not_allowed", "by_hand", "missing", "failed"] as const;
export type ScreenAnswer = (typeof SCREEN_ANSWERS)[number];

export const CONTROL_KINDS = ["button", "link", "menu", "toggle", "choice", "list", "text"] as const;
/** A control on the page by the app's own name for it. One that is called what someone else wrote is never among them. */
export interface ScreenControl {
  name: string;
  kind: (typeof CONTROL_KINDS)[number];
  on?: boolean;
  /** What it belongs to, such as “Theme”. */
  group?: string;
  /** What a list offers. */
  options?: string[];
  /** There is one in every row. */
  many?: true;
}
/** What the person can use on the page that is open. */
export interface ScreenSight { page?: ScreenPage; controls: ScreenControl[] }
/** How far the steps went, and what is open now. */
export interface ScreenReply extends Partial<ScreenSight> { answer: ScreenAnswer; done: number }

export const MAX_STEPS = 8, MAX_CONTROLS = 60, MAX_OPTIONS = 12;
const MAX_NAME = 80;
const MAX_WHAT = 200, MAX_TEXT = 20_000;

const among = <T extends string>(list: readonly T[], value: unknown): value is T => list.some(item => item === value);
/** A day such as 2026-12-31, or a day and time where the person is, such as 2026-12-31T15:00. */
const DAY = /^\d{4}-\d{2}-\d{2}$/, MOMENT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?$/;
const real = (value: string) => Number.isFinite(Date.parse(value.length === 10 ? `${value}T00:00` : value));

/** Reads one step, or says what is wrong with it. */
export function readScreenStep(value: unknown): ScreenStep | string {
  if (!isRecord(value) || !among(SCREEN_DOS, value.do)) return `Choose one of ${SCREEN_DOS.join(", ")} for “do”.`;
  const words = (name: string, max = MAX_WHAT) => { const text = value[name]; return typeof text === "string" && text.trim() && text.length <= max && !text.includes("\0") ? text.trim() : undefined; };
  const moment = (name: string) => { const text = words(name); return text && MOMENT.test(text) && real(text) ? text : undefined; };
  const by = value.by === 1 || value.by === -1 ? value.by : undefined;
  switch (value.do) {
    case "go": return among(SCREEN_PAGES, value.page) ? { do: "go", page: value.page } : `“go” needs a page: ${SCREEN_PAGES.join(", ")}.`;
    case "open": {
      const what = words("what"), at = typeof value.at === "number" && Number.isSafeInteger(value.at) && value.at && Math.abs(value.at) <= 1_000 ? value.at : undefined;
      return what || at ? { do: "open", ...(what ? { what } : {}), ...(at ? { at } : {}) } : "“open” needs what to open, or its place in the list.";
    }
    case "step": case "tab": return by ? { do: value.do, by } : `“${value.do}” needs by: 1 or -1.`;
    case "scroll": return among(SCREEN_SCROLLS, value.to) ? { do: "scroll", to: value.to } : `“scroll” needs to: ${SCREEN_SCROLLS.join(", ")}.`;
    case "search": { const what = words("what"); return what ? { do: "search", what } : "“search” needs what to look for."; }
    case "look": {
      const { theme, mode, color } = value;
      const step = { do: "look" as const, ...(among(START_THEMES, theme) ? { theme } : {}), ...(among(MODES, mode) ? { mode } : {}), ...(among(THEME_COLORS, color) ? { color } : {}) };
      return Object.keys(step).length > 1 ? step : `“look” needs a theme (${START_THEMES.join(", ")}), a mode (${MODES.join(", ")}) or a color (${THEME_COLORS.join(", ")}).`;
    }
    case "tile": {
      const what = words("what"), beside = words("beside"), { size, place } = value;
      if (!what) return "“tile” needs the tile's name.";
      if ((place === "before" || place === "after") && !beside) return "Say which tile it goes beside.";
      if (!among(TILE_SIZES, size) && !among(SCREEN_PLACES, place)) return "“tile” needs a size or a place.";
      return { do: "tile", what, ...(among(TILE_SIZES, size) ? { size } : {}), ...(among(SCREEN_PLACES, place) ? { place } : {}), ...(beside ? { beside } : {}) };
    }
    case "calendar": {
      const day = words("day"), { view } = value, known = day && DAY.test(day) && real(day) ? day : undefined;
      return known || among(SCREEN_VIEWS, view) ? { do: "calendar", ...(among(SCREEN_VIEWS, view) ? { view } : {}), ...(known ? { day: known } : {}) } : "“calendar” needs a view or a day such as 2026-12-31.";
    }
    case "act": return among(SCREEN_ACTS, value.act) ? { do: "act", act: value.act } : `“act” needs one of ${SCREEN_ACTS.join(", ")}.`;
    case "write": {
      if (!among(SCREEN_DRAFTS, value.draft)) return `“write” needs a draft: ${SCREEN_DRAFTS.join(", ")}.`;
      const to = words("to", 2_000), subject = words("subject", 900), text = words("text", MAX_TEXT), title = words("title", 500), place = words("place", 500), start = moment("start"), end = moment("end");
      if (value.start !== undefined && !start || value.end !== undefined && !end) return "Write times as 2026-12-31T15:00, where the person is.";
      if (value.repeat !== undefined && !among(SCREEN_REPEATS, value.repeat)) return `“repeat” is one of ${SCREEN_REPEATS.join(", ")}.`;
      return { do: "write", draft: value.draft, ...(to ? { to } : {}), ...(subject ? { subject } : {}), ...(text ? { text } : {}), ...(title ? { title } : {}), ...(place ? { place } : {}), ...(start ? { start } : {}), ...(end ? { end } : {}), ...(among(SCREEN_REPEATS, value.repeat) ? { repeat: value.repeat } : {}) };
    }
    case "move": {
      const what = words("what"), start = moment("start"), end = moment("end");
      if (!start || value.end !== undefined && !end) return "“move” needs the new start as 2026-12-31T15:00, where the person is.";
      return { do: "move", start, ...(what ? { what } : {}), ...(end ? { end } : {}) };
    }
    case "press": case "fill": {
      const what = words("what"), within = words("in"), text = words("text", MAX_TEXT), { on } = value;
      if (!what) return `“${value.do}” needs the name of the control.`;
      if (value.do === "press") return { do: "press", what, ...(within ? { in: within } : {}), ...(typeof on === "boolean" ? { on } : {}) };
      return text ? { do: "fill", what, text, ...(within ? { in: within } : {}), ...(value.enter === true ? { enter: true } : {}) } : "“fill” needs the text, or the choice in the list.";
    }
  }
}

const isName = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= MAX_NAME && !/\p{Cc}/u.test(value);
/** Reads what a window says is on the page. Whatever it didn't expect is left out. */
export function readScreenSight(value: unknown): ScreenSight | undefined {
  if (!isRecord(value) || !Array.isArray(value.controls)) return;
  const controls = value.controls.slice(0, MAX_CONTROLS).flatMap((item: unknown): ScreenControl[] => {
    if (!isRecord(item) || !isName(item.name) || !among(CONTROL_KINDS, item.kind)) return [];
    const { name, kind, on, group, options, many } = item;
    const known = Array.isArray(options) ? options.filter(isName).slice(0, MAX_OPTIONS) : [];
    return [{ name, kind, ...(typeof on === "boolean" ? { on } : {}), ...(isName(group) ? { group } : {}), ...(known.length ? { options: known } : {}), ...(many === true ? { many } : {}) }];
  });
  return { ...(among(SCREEN_PAGES, value.page) ? { page: value.page } : {}), controls };
}

/** What the window says back. Anything it didn't expect counts as nothing. */
export function readScreenReply(value: unknown): ScreenReply | undefined {
  if (!isRecord(value) || !among(SCREEN_ANSWERS, value.answer)) return;
  const { answer, done, page } = value, sight = readScreenSight(value);
  if (typeof done !== "number" || !Number.isSafeInteger(done) || done < 0 || done > MAX_STEPS) return;
  return { answer, done, ...(among(SCREEN_PAGES, page) ? { page } : {}), ...(sight?.controls.length ? { controls: sight.controls } : {}) };
}
