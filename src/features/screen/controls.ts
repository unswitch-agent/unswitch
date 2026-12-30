// Every control on the page that is open: what it is called, what it is, and who may use it by voice. A press here does what a
// press with a finger does, so each page keeps its own checks and questions. See docs/memory-and-voice.md.
import type { ScreenControl, ScreenPage } from "@shared/screen";
import type { MessageKey } from "@/lib/i18n";
import { uiCatalog } from "@/locales";
import type { PageKey } from "@/locales/pages/en";
import { pageWords } from "@/locales/pages";
import type { Asker } from "@/lib/screenParts";
import { useApp } from "@/lib/store";
import { BRAND } from "@shared/brand";
import { ownWords, type OwnWord } from "./ownWords";

export type Kind = ScreenControl["kind"];
export interface Control {
  at: HTMLElement;
  kind: Kind;
  /** What it says, the whole of it first. */
  words: readonly string[];
  /** The app's own name for it. Without one, it is called what someone else wrote. */
  own?: OwnWord;
  group?: OwnWord;
  on?: boolean;
  /** The button that opens the menu it is in. */
  menu?: string;
}

const CONTROLS = "button, a[href], summary, select, textarea, input:not([type=hidden]), [contenteditable=true], " +
  ["button", "link", "tab", "menuitem", "menuitemradio", "menuitemcheckbox", "option", "switch", "checkbox", "radio", "slider"].map(role => `[role=${role}]`).join(", ");
/** Not part of the page: voice mode itself, its questions, and everything behind a window. */
const APART = "[data-voice-bar], [data-voice-sheet], .voice-ask, .skip-link, [inert], [hidden], [aria-hidden=true]";
const GROUPS = "[role=radiogroup], [role=group], [role=tablist], [role=toolbar], [role=listbox], [role=menu], [role=navigation], nav, fieldset";

const tidy = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
/** What an element says, piece by piece. */
function pieces(at: Element): string[] {
  const found: string[] = [];
  const walk = (node: Node) => {
    if (node instanceof Element && (node.getAttribute("aria-hidden") === "true" || node.matches("style, script, option"))) return;
    // A name in parts, such as one with a bold word, is said in one piece.
    if (node.nodeType === Node.TEXT_NODE || node instanceof Element && node.matches("bdi")) { const text = tidy(node.textContent); if (text) found.push(text); }
    else for (const child of node.childNodes) walk(child);
  };
  walk(at);
  return found;
}
export const said = (at: Element) => pieces(at).join(" ");
const byIds = (ids: string | null) => tidy(ids?.split(/\s+/).map(id => { const there = document.getElementById(id); return there ? said(there) : ""; }).join(" "));
const labelled = (at: Element) => byIds(at.getAttribute("aria-labelledby")) || tidy(at.getAttribute("aria-label"));

function wordsOf(at: HTMLElement): string[] {
  const named = labelled(at);
  if (named) return [named];
  if (at instanceof HTMLInputElement || at instanceof HTMLSelectElement || at instanceof HTMLTextAreaElement) {
    const label = [...at.labels ?? []].map(said).join(" ");
    const name = tidy(label) || tidy(at.title) || (at instanceof HTMLSelectElement ? "" : tidy(at.placeholder));
    return name ? [name] : [];
  }
  const parts = pieces(at), whole = parts.join(" ") || tidy(at.title) || tidy(at.querySelector("img[alt]")?.getAttribute("alt"));
  // A choice with an explanation under it goes by its first line.
  return !whole ? [] : parts.length > 1 && parts[0] ? [whole, parts[0], ...(at.title ? [tidy(at.title)] : [])] : [whole, ...(at.title && parts.length ? [parts[0] ?? whole, tidy(at.title)] : [])];
}

const roleOf = (at: Element) => at.getAttribute("role");
function kindOf(at: HTMLElement): Kind {
  const role = roleOf(at);
  if (at.matches("select")) return "list";
  if (at instanceof HTMLInputElement) {
    if (at.type === "checkbox") return "toggle";
    if (at.type === "radio") return "choice";
    if (!["button", "submit", "reset", "image", "file"].includes(at.type)) return "text";
  }
  if (at.matches("textarea, [contenteditable=true]")) return "text";
  if (role === "switch" || role === "checkbox" || role === "menuitemcheckbox" || at.hasAttribute("aria-pressed")) return "toggle";
  if (role === "radio" || role === "menuitemradio" || role === "option" || role === "tab") return "choice";
  if (at.matches("[aria-haspopup]:not([aria-haspopup=false])")) return "menu";
  return at.matches("a[href]") || role === "link" ? "link" : "button";
}

function isOn(at: HTMLElement): boolean | undefined {
  if (at instanceof HTMLInputElement && (at.type === "checkbox" || at.type === "radio")) return at.checked;
  const state = ["aria-pressed", "aria-checked", "aria-selected", "aria-expanded"].map(name => at.getAttribute(name)).find(value => value !== null);
  return state ? state === "true" : undefined;
}

const canBeSeen = (at: HTMLElement) => typeof at.checkVisibility !== "function" || at.checkVisibility({ visibilityProperty: true });
const usable = (at: HTMLElement) => !at.closest(APART) && !at.matches(":disabled, [aria-disabled=true]") && canBeSeen(at);

let lookup: { locale: string; pages?: object; find: (name: string) => OwnWord | undefined } | undefined;
/** The app's own texts in its language now. */
export function isOwn(name: string): OwnWord | undefined {
  const locale = useApp.getState().settings.locale ?? BRAND.defaultLocale, pages = pageWords(locale);
  if (lookup?.locale !== locale || lookup.pages !== pages) lookup = { locale, pages, find: ownWords([uiCatalog(locale), pages ?? {}]) };
  return lookup.find(name);
}

/** The app's own name for a control. A row that begins with one of the app's words and goes on with someone else's has none. */
function ownOf(at: HTMLElement, kind: Kind, [whole = "", first]: readonly string[]): OwnWord | undefined {
  const known = isOwn(whole) ?? isOwn(tidy(at.title));
  if (known || !first) return known;
  // A choice explains itself under its name, and a menu shows what is chosen now.
  if (kind === "choice" || kind === "toggle" || kind === "menu") return isOwn(first.replace(/\s*:$/, ""));
  const parts = pieces(at).filter(part => /\p{L}/u.test(part)).map(isOwn), all = parts.filter(part => part !== undefined);
  return all.length === parts.length ? { text: all.map(part => part.text).join(" "), keys: all.flatMap(part => part.keys) } : undefined;
}

function read(at: HTMLElement): Control | undefined {
  const words = wordsOf(at), kind = kindOf(at), on = isOn(at);
  if (!words.length && kind !== "text") return undefined;
  const own = ownOf(at, kind, words);
  const around = at.parentElement?.closest(GROUPS), group = around ? isOwn(labelled(around) || said(around.querySelector("legend") ?? document.createElement("i"))) : undefined;
  const menu = at.closest("[role=menu]")?.getAttribute("aria-labelledby");
  return { at, kind, words, ...(own ? { own } : {}), ...(group ? { group } : {}), ...(on === undefined ? {} : { on }), ...(menu ? { menu } : {}) };
}

/** What is on the page, in its order. A window over the page hides the rest. What is around the page comes last. */
export function controls(): Control[] {
  const all = [...document.querySelectorAll<HTMLElement>(CONTROLS)].filter(usable).flatMap(at => read(at) ?? []);
  const main = document.querySelector("main");
  const inside = (control: Control) => !!main?.contains(control.at) || !!control.at.closest("[role=dialog], [role=menu], [role=listbox], [popover]");
  return [...all.filter(inside), ...all.filter(control => !inside(control))];
}

// ---------- Who may use it ----------

/** Pages where a switch is a setting or a permission, and not only a way to look at something. */
const CAREFUL: readonly ScreenPage[] = ["today", "schedules", "connections", "skills", "settings"];
type Key = MessageKey | PageKey;
/**
 * The app's own names for what only opens, closes, moves or shows something. Everything else asks the person first. Two
 * buttons may share a name in one language, so a name counts as harmless only when each of its uses is on this list.
 */
export const HARMLESS: ReadonlySet<string> = new Set<Key>([
  "common.close", "common.back", "browser.navigation.back", "common.open", "tile.words.open", "voice.approval.openWord", "event.open", "common.view",
  "nav.openMenu", "nav.closeMenu", "nav.hideMenu", "nav.keepMenu", "nav.skipToContent",
  "tile.words.choose", "tile.words.chooseAll", "tile.words.chooseGroup", "tile.words.stopChoosing", "tile.words.chooseDay", "tile.words.previous", "tile.words.next", "tile.words.nextWeek",
  "tile.words.today", "tile.type.today", "nav.today", "tile.words.day", "tile.repeat.day", "tile.words.week", "tile.words.month", "tile.words.days", "tile.words.list", "tile.type.list",
  "tile.words.board", "tile.words.back", "tile.words.details", "tile.words.dayOf",
  "mail.write", "mail.reply", "chat.placeholderReply", "mail.replyAll", "mail.forward", "browser.navigation.forward", "mail.folderRefresh", "mail.searchAll", "mail.searchFolder", "mail.searchClear",
  "write.addCopy", "write.underline", "notes.fmtBold", "notes.fmtItalic", "notes.fmtLink", "notes.fmtList", "notes.fmtOrderedList", "notes.fmtQuote", "notes.fmtH1", "notes.fmtH2", "notes.fmtH3",
  "event.new", "start.edit", "start.add", "start.showAll", "tabs.edit", "pin.action", "pages.inbox.manage", "pages.calendar.add", "pages.calendar.manage",
  "notes.newNote", "notes.newNoteTitle", "notes.backToList", "memory.addAction", "memory.addModal.title", "schedules.newTask", "schedules.createModalTitle",
  "projects.new", "nav.newProject", "chatMenu.newProjectOption", "projects.backToProjects", "today.newGoal", "today.listen", "canvas.back", "chat.backToChat",
  "chat.activity.showPanel", "chat.activity.hidePanel", "chat.activity.showMore", "chat.activity.showLess",
  "chat.skills", "skills.mine.manage", "skills.clearFilters", "skills.clearSearch", "files.clearSearch", "models.clearSearch", "skills.expandAll", "skills.collapseAll", "connections.directory.back",
  "settings.model.manage", "files.pdfNextPage", "files.pdfPrevPage", "artifact.nextSlide", "artifact.prevSlide", "artifact.closePreview", "voice.visual.next", "voice.visual.prev",
]);
/** Groups of choices that only change what is shown. */
export const VIEWS: ReadonlySet<string> = new Set<Key>(["tile.words.show", "tile.words.showAs", "tile.words.sort", "tile.words.preview", "tile.words.calendarView", "skills.statusAria", "skills.categoriesAria", "files.location"]);

/** An approval, a permission or a secret. scripts/permission-ui-check.ts makes sure that everything that edits one is marked. */
const HANDS = "[data-hands], [data-consent-control], [data-pending-review]";

/** `free`: it can be used right away. `ask`: the person says Yes first. `hands`: only a press on the screen counts. */
export type Rule = "free" | "ask" | "hands";
export function ruleFor(control: Control, by: Asker, page: ScreenPage | undefined): Rule {
  const { at, kind, own, group } = control, view = [group, own].some(word => word?.keys.some(key => VIEWS.has(key))) || at.matches("[role=tab], [aria-expanded], summary");
  if (at.closest(HANDS) || at.matches("[type=password], [type=file], [autocomplete=one-time-code], [autocomplete^=cc-]")) return "hands";
  const careful = !!page && CAREFUL.includes(page), offered = careful ? at.closest<HTMLElement>("[data-voice-ok]")?.dataset["voiceOk"] : undefined;
  const setting = (kind === "toggle" || kind === "choice" || kind === "list") && !view;
  if (careful && setting && !offered) return "hands";
  if (by === "person") return "free";
  // The message box is the person's own. A link that leaves the app shows its address to another site.
  if (at.closest("[data-composer]") || at instanceof HTMLAnchorElement && at.origin !== window.location.origin) return "hands";
  // In a window, Cancel only closes it. On a card it may call something off.
  if (own?.keys.includes("common.cancel") && at.closest("[role=dialog]")) return "free";
  if (view || kind === "link" || kind === "menu" || own?.keys.every(key => HARMLESS.has(key)) || setting && offered === "free") return "free";
  if (careful) return "ask";
  return kind === "text" || own && at.matches("[aria-pressed], [role=radio], [type=radio]") ? "free" : "ask";
}
