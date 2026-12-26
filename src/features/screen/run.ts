// Carries out steps on Unswitch's own screens, one after another, and stops at the first that doesn't work. It answers with a
// few fixed words and, for the assistant, the app's own names for the controls that are there now. What else it finds on a page
// is never part of the answer.
import type { ScreenAnswer, ScreenPage, ScreenReply, ScreenSight, ScreenStep } from "@shared/screen";
import type { Asker, Outcome, ScreenItem } from "@/lib/screenParts";
import { isCovered, shownParts } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { askPerson } from "./confirm";
import { matching } from "./match";
import { fill, press, sight } from "./press";

/** How this window moves between pages. */
export interface Hands {
  here: () => string;
  go: (to: string) => void;
  back: () => void;
  /** Nothing comes back for a page that is turned off. */
  pathOf: (page: ScreenPage) => string | undefined;
  pageAt: (pathname: string) => ScreenPage | undefined;
  /** Everything with a name that can be opened from anywhere. */
  everywhere: () => readonly ScreenItem[];
  undoTitle: string;
}

/** A page that was just opened needs a moment, and one that reads an account needs more. */
const SETTLES = 400, ARRIVES = 4_000, READS = 8_000, LONGEST = 15_000, LOOK_AGAIN = 50;
const pause = (time: number) => new Promise<void>(done => setTimeout(done, time));
const missed = (answer: ScreenAnswer) => answer === "not_here" || answer === "not_found";

/** Tries until the page has it. A part that says it isn't there has done nothing yet. */
async function until(attempt: () => Outcome | undefined, patience: number, end: number): Promise<ScreenAnswer> {
  const from = Date.now();
  for (;;) {
    const answer = await (attempt() ?? "not_here"), now = Date.now();
    const wait = shownParts().some(part => part.loading) ? READS : patience;
    if (!missed(answer) || now - from >= wait || now >= end) return answer;
    await pause(LOOK_AGAIN);
  }
}

/** The page a step belongs to, when it can't be done anywhere else. */
function homeOf(step: ScreenStep): ScreenPage | undefined {
  switch (step.do) {
    case "tile": return "start";
    case "calendar": return "calendar";
    case "search": return "inbox";
    case "write": return step.draft === "event" ? "calendar" : step.draft === "mail" ? "inbox" : undefined;
    case "move": return step.what ? "calendar" : undefined;
    default: return undefined;
  }
}

/** Takes back the last change to how the app looks, which has no message with an Undo button. */
let takeBack: (() => void) | undefined;
/** For a page that changes how the app looks. */
export const canTakeBack = (undo: () => void) => { takeBack = undo; };

function undo(by: Asker, title: string): Outcome {
  const { toasts, dismissToast } = useApp.getState(), last = toasts.findLast(toast => toast.undo);
  if (last) {
    const run = () => dismissToast(last.id, true);
    if (by === "person") { run(); return "done"; }
    return askPerson({ kind: "write", app: "tiles", title, fields: [{ label: title, value: last.text }], run: () => { run(); return Promise.resolve(undefined); } });
  }
  if (!takeBack) return "not_here";
  takeBack();
  takeBack = undefined;
  return "done";
}

function close(hands: Hands): Outcome {
  const act = shownParts().find(part => part.acts?.close)?.acts?.close;
  if (act) return act("person");
  const { artifactId, noteDrawerPath, set } = useApp.getState();
  if (artifactId || noteDrawerPath) { set({ artifactId: null, noteDrawerPath: null }); return "done"; }
  const back = shownParts().find(part => part.acts?.back)?.acts?.back;
  return back ? back("person") : hands.here() === hands.pathOf("start") ? "not_here" : "not_found";
}

function scroll(to: "up" | "down" | "top" | "bottom"): ScreenAnswer {
  let at: Element | null = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
  for (; at; at = at.parentElement) {
    if (!(at instanceof HTMLElement) || at.scrollHeight <= at.clientHeight + 4 || !/auto|scroll/.test(getComputedStyle(at).overflowY)) continue;
    const far = at.clientHeight * 0.8;
    const top = to === "top" ? 0 : to === "bottom" ? at.scrollHeight : at.scrollTop + (to === "down" ? far : -far);
    at.scrollTo({ top, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    return "done";
  }
  return "not_here";
}

async function look(step: Extract<ScreenStep, { do: "look" }>): Promise<ScreenAnswer> {
  const { settings, patchSettings } = useApp.getState();
  const { startTheme, theme, themeColor } = settings;
  // Two themes are a time of day. Asked for the other time, the app takes the other one of the two.
  const other = !step.theme && (step.mode === "dark" && startTheme === "daylight" ? "after-dark" as const : step.mode === "light" && startTheme === "after-dark" ? "daylight" as const : undefined);
  const next = step.theme ?? other;
  await patchSettings({ ...(next ? { startTheme: next } : {}), ...(step.mode ? { theme: step.mode } : {}), ...(step.color ? { themeColor: step.color } : {}) });
  canTakeBack(() => void useApp.getState().patchSettings({ startTheme: startTheme ?? "flat", theme, themeColor: themeColor ?? "blue" }));
  return "done";
}

function open(step: Extract<ScreenStep, { do: "open" }>, sure: boolean): Outcome {
  const parts = shownParts();
  if (step.what) {
    const [found] = matching(step.what, parts.flatMap(part => [...part.items?.() ?? [], ...part.places?.() ?? []]), sure);
    found?.open();
    return found ? "done" : "not_found";
  }
  const list = parts.find(part => part.items)?.items?.(), at = step.at ?? 1, item = list?.at(at > 0 ? at - 1 : at);
  item?.open();
  return item ? "done" : list ? "not_found" : "not_here";
}

/** One step where it can be done now. Nothing comes back when no part of the page knows it. */
function attempt(step: ScreenStep, by: Asker, hands: Hands): Outcome | undefined {
  const parts = shownParts();
  switch (step.do) {
    case "open": return open(step, by === "person");
    case "step": return parts.find(part => part.step)?.step?.(step.by) ?? parts.find(part => part.tab)?.tab?.(step.by);
    case "tab": return parts.find(part => part.tab)?.tab?.(step.by);
    case "scroll": return scroll(step.to);
    case "search": return parts.find(part => part.search)?.search?.(step.what);
    case "tile": return parts.find(part => part.tile)?.tile?.(step.what, step);
    case "calendar": return parts.find(part => part.calendar)?.calendar?.(step);
    case "move": return parts.find(part => part.move)?.move?.(step.what, step.start, step.end);
    case "write": return parts.find(part => part.write)?.write?.(step.draft, step, by);
    case "press": return press(step, by, hands.pageAt(hands.here()));
    case "fill": return fill(step, by, hands.pageAt(hands.here()));
    case "act": {
      if (step.act === "undo") return parts.find(part => part.over && part.acts?.undo)?.acts?.undo?.(by) ?? undo(by, hands.undoTitle);
      if (step.act === "close") return close(hands);
      if (step.act === "back" && isCovered()) return close(hands);
      const act = parts.find(part => part.acts?.[step.act])?.acts?.[step.act];
      if (act) return act(by);
      if (step.act !== "back") return undefined;
      hands.back();
      return "done";
    }
    default: return undefined;
  }
}

async function carryOut(step: ScreenStep, by: Asker, hands: Hands, fresh: boolean, end: number): Promise<ScreenAnswer> {
  const arrive = async (page: ScreenPage): Promise<ScreenAnswer> => {
    const to = hands.pathOf(page);
    if (!to) return "not_allowed";
    if (hands.here() !== to) hands.go(to);
    return await until(() => hands.here() === to ? "done" : "not_here", ARRIVES, end) === "done" ? "done" : "failed";
  };
  if (step.do === "go") return arrive(step.page);
  if (step.do === "look") return look(step);
  const home = homeOf(step), away = !!home && hands.pageAt(hands.here()) !== home;
  if (home && away) { const there = await arrive(home); if (there !== "done") return there; }
  const answer = await until(() => attempt(step, by, hands), fresh || away ? ARRIVES : SETTLES, end);
  if (step.do !== "open" || !step.what || !missed(answer)) return answer;
  const [found] = matching(step.what, hands.everywhere(), by === "person");
  if (found) { found.open(); return "done"; }
  // “Open the menu” is about a button.
  const pressed = await press({ do: "press", what: step.what }, by, hands.pageAt(hands.here()));
  return pressed === "not_found" ? answer : pressed;
}

/** What the assistant is told about the page, along with a message and after each of its steps. */
export function inSight(hands: Hands): ScreenSight {
  const page = hands.pageAt(hands.here());
  return { ...(page ? { page } : {}), controls: sight(page) };
}

let turn: Promise<unknown> = Promise.resolve();

/** What is asked for meanwhile waits for its turn. */
export function runScreen(steps: readonly ScreenStep[], by: Asker, hands: Hands): Promise<ScreenReply> {
  const run = async (): Promise<ScreenReply> => {
    const end = Date.now() + LONGEST;
    let done = 0, fresh = false, answer: ScreenAnswer = "done";
    for (const step of steps) {
      try { answer = await carryOut(step, by, hands, fresh, end); }
      catch { answer = "failed"; /* The page says what went wrong. Its words stay on the page. */ }
      if (answer !== "done") break;
      done++;
      fresh = true;
      // The next step has to find the page as this one left it.
      await pause(LOOK_AGAIN);
    }
    return { answer, done, ...(by === "assistant" ? inSight(hands) : {}) };
  };
  const mine = turn.then(run);
  turn = mine.catch(() => undefined);
  return mine;
}
