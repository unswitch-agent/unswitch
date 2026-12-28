// Uses one control on the page, for the person or for the assistant. The page can't tell it from a finger, so whatever it
// asks or checks stays in place. What the assistant presses waits for the person's own Yes, unless it only shows something.
import { MAX_CONTROLS, type ScreenAnswer, type ScreenControl, type ScreenPage, type ScreenStep } from "@shared/screen";
import { t } from "@/lib/i18n";
import { type Asker, dictation, type Outcome } from "@/lib/screenParts";
import { askPerson } from "./confirm";
import { type Control, controls, isOwn, ruleFor, said as textIn } from "./controls";
import { isCalled, matching, plain } from "./match";

type Press = Extract<ScreenStep, { do: "press" }>;
type Fill = Extract<ScreenStep, { do: "fill" }>;

const ROWS = "li, tr, article, [role=row], [role=listitem], [role=radiogroup], [role=group], fieldset, form, section";
const seen = (at: HTMLElement) => typeof at.checkVisibility !== "function" || at.checkVisibility({ visibilityProperty: true, opacityProperty: true });
const nameOf = ({ own, words }: Control) => own?.text ?? words[0] ?? "";
/** What tells it from another one with the same name. */
const placeOf = ({ at, group }: Control) => { const row = at.closest("li, tr, article, [role=row], [role=listitem]"); return group?.text ?? (row ? textIn(row).slice(0, 160) : ""); };

/** The controls that go by this name. A button that is drawn comes before one that only shows under the pointer. */
function named(what: string, within: string | undefined, sure: boolean, fits: (control: Control) => boolean): Control[] {
  let pool = controls().filter(fits);
  const around = (control: Control) => control.at.parentElement?.closest(ROWS);
  if (within) {
    // Piece by piece, because a name and the time next to it are two words. Many controls share one section, which is read once.
    const texts = new Map<Element, string>();
    const textOf = (row: Element) => { const text = texts.get(row) ?? textIn(row).slice(0, 400); texts.set(row, text); return text; };
    const rows = pool.map(control => { const row = around(control); return { control, words: [control.group?.text, row ? textOf(row) : undefined] }; });
    pool = matching(within, rows).map(({ control }) => control);
  }
  const called = matching(what, pool.map(control => ({ control, words: [control.own?.text, ...control.words] })), sure).map(({ control }) => control);
  // A row is meant before the group of rows it is in, which has the same words.
  const found = within ? called.filter(control => !called.some(other => { const row = around(control), inner = around(other); return row && inner && row !== inner && row.contains(inner); })) : called;
  const drawn = found.filter(({ at }) => seen(at)), best = drawn.length ? drawn : found;
  const [first] = best;
  const same = first?.at instanceof HTMLAnchorElement && best.every(({ at }) => at instanceof HTMLAnchorElement && first.at instanceof HTMLAnchorElement && at.href === first.at.href);
  return same && first ? [first] : best;
}

const key = (at: HTMLElement, name: string) => at.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
/** What a finger would do. Menus open and tabs change before a click is over, so those get what they listen for. */
function touch(at: HTMLElement) {
  at.scrollIntoView?.({ block: "nearest" });
  if (at.matches("[aria-haspopup=menu]")) { at.focus(); key(at, "Enter"); return; }
  if (at.getAttribute("role") === "tab") at.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
  if (at.matches("input:not([type=checkbox], [type=radio], [type=button], [type=submit]), textarea, select, [contenteditable=true]")) at.focus();
  else at.click();
}

const pause = (time: number) => new Promise<void>(done => setTimeout(done, time));
/** The question takes the place of an open menu, so its item has to be fetched again. */
async function touchLater(control: Control): Promise<string | undefined> {
  if (!control.at.isConnected) {
    const opener = control.menu && document.getElementById(control.menu);
    if (!opener) return t("voice.screen.failed");
    touch(opener);
    for (let tries = 0; tries < 20; tries++) {
      const there = controls().find(({ at, menu }) => menu === control.menu && nameOf(control) === nameOf(read(at)));
      if (there) { touch(there.at); return undefined; }
      await pause(50);
    }
    return t("voice.screen.failed");
  }
  touch(control.at);
  return undefined;
}
const read = (at: HTMLElement): Control => controls().find(control => control.at === at) ?? { at, kind: "button", words: [] };

/** An open menu hides the rest of the page. It closes when something else is wanted. */
function closeMenu(): boolean {
  const menu = document.querySelector<HTMLElement>("[role=menu][data-state=open], [role=listbox][data-state=open]");
  return !!menu && (key(menu, "Escape"), true);
}
/** It hides the page until it has faded out. */
async function menuGone() {
  for (let tries = 0; tries < 30 && document.querySelector("[role=menu][data-state], [role=listbox][data-state]"); tries++) await pause(50);
}
/** The step is tried again for a moment, and then the page can be reached. */
const missing = (): Outcome => { closeMenu(); return "not_found"; };

/** Does it now, or once the person says Yes. */
function carefully(control: Control, by: Asker, page: ScreenPage | undefined, value: string | undefined, run: () => Promise<string | undefined>, saves = false): Outcome {
  const rule = ruleFor(control, by, page);
  switch (rule === "free" && saves && by === "assistant" ? "ask" : rule) {
    case "hands": return "by_hand";
    case "free": return run().then((): ScreenAnswer => "done");
    case "ask": return askPerson({
      kind: "press", app: "tiles", title: t("voice.screen.press", { name: nameOf(control) }), ...(control.own ? { say: t("voice.screen.press", { name: control.own.text }) } : {}),
      fields: [{ label: t("voice.screen.pressIn"), value: placeOf(control) }, ...(value ? [{ label: nameOf(control), value }] : [])], run,
    });
  }
}

export function press({ what, in: within, on }: Press, by: Asker, page: ScreenPage | undefined): Outcome {
  // Speech slips. What can't be taken back by looking away has to be named exactly.
  const found = named(what, within, by === "person", () => true), [control] = found;
  if (!control) return missing();
  if (found.length > 1) return "several";
  if (on !== undefined && control.on !== undefined && control.kind !== "menu") {
    if (control.on === on) return "done";
    if (!on && control.kind === "choice") return "not_here";
  }
  return carefully(control, by, page, undefined, () => touchLater(control));
}

/**
 * What the person said themselves, when it is the name of a button here. Speech slips and people think aloud, so what can't
 * be taken back by looking away has to be called by its whole name, and a name alone counts only when it is one of the app's.
 */
export function pressSaid(wish: { what: string; on?: boolean; exact: boolean }, page: ScreenPage | undefined, again = true): Outcome {
  const { what, on, exact } = wish;
  const names = ({ own, words }: Control) => [own?.text, ...words];
  const fits = (control: Control) => control.kind !== "text" && (on === undefined || control.kind === "toggle" || control.kind === "choice")
    && (!exact || !!control.own && names(control).some(name => plain(name ?? "") === plain(what)))
    && (ruleFor(control, "assistant", page) !== "ask" || isCalled(what, names(control)));
  const found = named(what, undefined, true, fits), [control] = found;
  if (!control) return again && closeMenu() ? menuGone().then(() => pressSaid(wish, page, false)) : "not_found";
  if (found.length > 1) return "several";
  if (on !== undefined && control.on === on) return "done";
  if (on === false && control.kind === "choice") return "not_here";
  const answer = carefully(control, "person", page, undefined, () => touchLater(control));
  return answer === "by_hand" && exact ? "not_found" : answer;
}

/** The two buttons of the suggestion that voice mode starts with. Only the person's own words press them. */
export function pressTip(said: string): boolean {
  const button = [...document.querySelectorAll<HTMLElement>("[data-voice-tip] button")].find(at => plain(at.textContent) === plain(said));
  button?.click();
  return !!button;
}

/** React only notices a value that was set the way the browser does it. */
function setValue(at: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const kind = at instanceof HTMLInputElement ? HTMLInputElement : at instanceof HTMLSelectElement ? HTMLSelectElement : HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(kind.prototype, "value")?.set?.call(at, value);
  at.dispatchEvent(new Event(at instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

/** Enter in a text field. A search only looks something up, and any other form does what it is for. */
const isSearch = (at: Element) => at.matches("[type=search]") || !!at.closest("[role=search], search");
async function enter(at: HTMLElement) {
  // The page has to know the text first.
  await pause(0);
  if (at instanceof HTMLInputElement && at.form) at.form.requestSubmit();
  else key(at, "Enter");
}

export function fill({ what, text, in: within, enter: send }: Fill, by: Asker, page: ScreenPage | undefined): Outcome {
  const found = named(what, within, false, ({ kind }) => kind === "text" || kind === "list"), [control] = found;
  if (!control) return missing();
  if (found.length > 1) return "several";
  const { at } = control;
  if (at instanceof HTMLSelectElement) {
    const [option] = matching(text, [...at.options].filter(({ disabled }) => !disabled).map(({ text, value }) => ({ words: [text], text, value })));
    return option ? carefully(control, by, page, option.text, async () => { setValue(at, option.value); return undefined; }) : "not_found";
  }
  if (at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement) {
    if (at.readOnly) return "not_here";
    return carefully(control, by, page, text, async () => {
      at.focus();
      setValue(at, text);
      if (!at.value) return t("voice.screen.failed");
      if (send) await enter(at);
      return undefined;
    }, send && !isSearch(at));
  }
  const pen = dictation();
  return pen ? carefully(control, by, page, text, async () => { pen.add(text); return undefined; }) : "not_here";
}

/** The controls the assistant may ask for, by the app's own names. What someone else wrote on the page is never in it. */
export function sight(page: ScreenPage | undefined): ScreenControl[] {
  const listed = new Map<string, ScreenControl>();
  for (const control of controls()) {
    const { own, kind, group, on, at } = control;
    if (!own || own.text.length > 80 || ruleFor(control, "assistant", page) === "hands") continue;
    const id = [kind, group?.text, own.text].join("\n"), known = listed.get(id);
    if (known) { known.many = true; delete known.on; continue; }
    const options = at instanceof HTMLSelectElement ? [...at.options].flatMap(({ text }) => isOwn(text)?.text ?? []) : [];
    listed.set(id, {
      name: own.text, kind, ...(on === undefined || kind === "menu" ? {} : { on }), ...(group && group.text.length <= 80 ? { group: group.text } : {}), ...(options.length ? { options } : {}),
    });
  }
  return [...listed.values()].slice(0, MAX_CONTROLS);
}
