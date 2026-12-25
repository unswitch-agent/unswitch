// Records what a person would lose when panels are rearranged. Run from the browser console:
//   canvasMeasure.prepare(); canvasMeasure.run()   then resize to a phone and back, and call canvasMeasure.compare()
import { useDock } from "./dock-store.ts";

const DRAFT = "Half-written reply";
const host = (id: string) => document.querySelector<HTMLElement>(`[data-panel="${id}"]`);
const composer = () => document.querySelector<HTMLTextAreaElement>("#composer-input");
const editor = (id: string) => host(id)?.querySelector<HTMLElement>('[contenteditable="true"]') ?? null;
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
/** Waits for real frames as well as time, because a background tab draws far less often. */
async function settle() {
  for (let count = 0; count < 3; count++) await frame();
  await new Promise(resolve => setTimeout(resolve, 200));
  for (let count = 0; count < 2; count++) await frame();
}
/** Where each visible panel really is on the screen. */
const places = () => Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-panel]")]
  .filter(el => el.checkVisibility({ visibilityProperty: true }) && el.clientHeight > 0)
  .map(el => { const box = el.getBoundingClientRect(); return [el.dataset.panel, [box.left, box.top, box.width, box.height].map(Math.round).join(",")]; }));

/** The tallest scrolling element in a panel, leaving out the message box itself. */
function scroller(id: string): HTMLElement | undefined {
  return [...host(id)?.querySelectorAll<HTMLElement>("*") ?? []]
    .filter(el => el.tagName !== "TEXTAREA" && el.scrollHeight > el.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(el).overflowY))
    .toSorted((a, b) => b.scrollHeight - a.scrollHeight)[0];
}

/** The first paragraph in view. Scroll offsets change when text rewraps, but the reader's place should not. */
function topText(id: string): string | null {
  const box = scroller(id);
  if (!box) return null;
  const top = box.getBoundingClientRect().top;
  return [...box.querySelectorAll("p")].find(line => line.getBoundingClientRect().bottom > top + 4)?.textContent?.slice(0, 24) ?? null;
}

function snapshot() {
  const box = composer();
  const selection = document.getSelection();
  return {
    draft: box?.value ?? null,
    draftCaret: box?.selectionStart ?? null,
    focus: document.activeElement?.closest<HTMLElement>("[data-panel]")?.dataset.panel ?? null,
    noteCaret: editor("plan")?.contains(selection?.anchorNode ?? null) ? selection?.anchorOffset ?? null : null,
    chatTop: topText("chat"),
    planTop: topText("plan"),
    ideasTop: topText("ideas"),
  };
}
type Snapshot = ReturnType<typeof snapshot>;
let before: Snapshot | null = null;

/** Only visible panels are compared, because a panel that is out of sight has nothing to show. */
function compare(ids: string[] = ["chat", "plan", "ideas"]) {
  if (!before) throw new Error("Call prepare first.");
  const now = snapshot();
  const start = before;
  const keys: (keyof Snapshot)[] = [
    ...(ids.includes("chat") ? ["draft", "draftCaret", "chatTop"] as const : []),
    ...(ids.includes("plan") ? ["noteCaret", "planTop", "focus"] as const : []),
    ...(ids.includes("ideas") ? ["ideasTop"] as const : []),
  ];
  const lost = keys.filter(key => start[key] !== now[key]);
  return lost.length ? Object.fromEntries(lost.map(key => [key, `${start[key]} -> ${now[key]}`])) : "kept";
}

async function prepare() {
  const dock = useDock.getState();
  dock.show("ideas");
  await settle();
  scroller("ideas")?.scrollTo(0, 700);
  await settle();
  const ideasTop = topText("ideas");
  dock.show("plan");
  await settle();
  const box = composer();
  if (box) {
    box.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, DRAFT);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    box.setSelectionRange(4, 4);
  }
  scroller("chat")?.scrollTo(0, 300);
  const text = editor("plan")?.querySelectorAll("p")[12]?.firstChild;
  if (text) {
    editor("plan")?.focus({ preventScroll: true });
    document.getSelection()?.collapse(text, 9);
  }
  await settle();
  scroller("plan")?.scrollTo(0, 420);
  await settle();
  before = { ...snapshot(), ideasTop };
  if (before.noteCaret !== 9 || [before.chatTop, before.planTop, ideasTop].some(line => !line || /^(Question 1 |Two venues|Idea 1\.)/.test(line))) {
    throw new Error(`The starting point is wrong: ${JSON.stringify(before)}`);
  }
  return before;
}

async function run() {
  const results: Record<string, unknown> = {};
  const step = async (name: string, act: () => void, ids?: string[]) => {
    const old = JSON.stringify(places());
    act();
    await settle();
    results[name] = JSON.stringify(places()) === old ? "NOTHING MOVED" : compare(ids);
  };
  const dock = useDock.getState();
  await step("split: note moved right of chat", () => dock.move("plan", "right", "chat"), ["chat", "plan"]);
  await step("undo", () => dock.undoLayout(), ["chat", "plan"]);
  await step("other tab opened", () => { dock.show("ideas"); }, ["ideas"]);
  await step("first tab opened again", () => { dock.show("plan"); }, ["chat", "plan"]);
  await step("chat collapsed", () => { dock.collapseChat(true); }, ["plan"]);
  await step("chat reopened", () => { dock.collapseChat(false); }, ["chat", "plan"]);
  return results;
}

/** Drags a tab the way a mouse does. Each event goes to whatever is really on top at that point. */
async function dragTab(title: string, x: number, y: number, drop = true) {
  const tab = [...document.querySelectorAll<HTMLElement>(".dv-tab")].find(el => el.textContent === title);
  if (!tab) throw new Error(`There is no tab called ${title}.`);
  const data = new DataTransfer();
  const box = tab.getBoundingClientRect();
  const send = (type: string, target: Element, clientX: number, clientY: number) =>
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: data, clientX, clientY }));
  send("dragstart", tab, box.left + 5, box.top + 5);
  tab.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }));
  await settle();
  const hit = () => document.elementFromPoint(x, y) ?? document.body;
  for (let count = 0; count < 3; count++) { send(count ? "dragover" : "dragenter", hit(), x, y); await frame(); }
  const target = hit().className;
  if (!drop) return target;
  send("drop", hit(), x, y);
  send("dragend", tab, x, y);
  await settle();
  return target;
}

export const canvasMeasure = { prepare, run, compare, snapshot, places, dragTab };
