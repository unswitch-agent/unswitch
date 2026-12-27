// The installed VM accepts at most 64 events per command and 256 UTF-16 units per
// insertText. Keep each paste together, including an optional, explicit Enter.
export const MAX_INSERT_LENGTH = 4096;
// It cuts off a single scroll beyond this many pixels.
const MAX_WHEEL = 1200;
export type InputEventItem =
  | { kind: "mouse"; action: "down" | "up" | "move"; nx: number; ny: number; button: "left" | "middle" | "right"; buttons?: number; clickCount: number; modifiers: number }
  | { kind: "wheel"; nx: number; ny: number; dx: number; dy: number }
  | { kind: "key"; action: "press"; key: string }
  | { kind: "text"; text: string };

export function textInputEvents(value: string, pressEnter = false): InputEventItem[] {
  if (value.length > MAX_INSERT_LENGTH) throw new RangeError("Browser text exceeds the insertion limit.");
  const events: InputEventItem[] = [];
  let chunk = "";
  for (const char of value) {
    if (chunk.length + char.length > 256) {
      events.push({ kind: "text", text: chunk });
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) events.push({ kind: "text", text: chunk });
  if (pressEnter) events.push({ kind: "key", action: "press", key: "Enter" });
  return events;
}

const NOT_SENT = ["Meta", "Control", "Alt", "Shift", "AltGraph", "Dead", "Process", "Unidentified"];

/** The parts of a keydown event used here. The server build has no DOM types. */
interface KeyPress {
  key: string; code: string; isComposing: boolean;
  ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean;
  getModifierState(key: string): boolean;
}

/** What one key press sends to the site: "host" leaves it to this page, null drops it. */
export function keyInput(e: KeyPress): InputEventItem | "host" | null {
  if (NOT_SENT.includes(e.key) || e.isComposing) return "host";
  // Windows reports AltGr as Ctrl+Alt, but it types a character.
  const altGr = e.getModifierState("AltGraph");
  const shortcut = (e.ctrlKey || e.metaKey) && !altGr;
  let key = e.key;
  if (key.length === 1) {
    if (!shortcut) return { kind: "text", text: key };
    // The site's browser knows a US keyboard. In other alphabets, go by the position of the key.
    const char = /[ -~]/.test(key) ? key : /^(?:Key|Digit)(.)$/.exec(e.code)?.[1];
    if (!char) return null;
    key = e.shiftKey ? char.toUpperCase() : char.toLowerCase();
  }
  const edit = shortcut && key.toLowerCase();
  // This page has the clipboard, so it handles the paste. The site's own clipboard is empty.
  if (edit === "v" || (e.shiftKey && key === "Insert")) return "host";
  // A copy would not reach this clipboard, and a cut would lose the text.
  if (edit === "c" || edit === "x" || (e.shiftKey && key === "Delete")) return null;
  return { kind: "key", action: "press",
    key: (shortcut ? "Control+" : "") + (e.altKey && !altGr ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + key };
}

const isHover = (item: InputEventItem) => item.kind === "mouse" && item.action === "move" && !item.buttons;

// One queue per takeover and document. Only a not-yet-started flush can be
// cancelled by a keypress. Cancelling an awaited timer would wedge the queue.
export function createInputQueue(
  send: (events: InputEventItem[], signal: AbortSignal) => Promise<{ accepted: boolean }>,
  onFailure: () => void,
) {
  const abort = new AbortController();
  const pending: InputEventItem[][] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let hoverAfter = 0;

  async function flush() {
    timer = undefined;
    if (sending || abort.signal.aborted) return;
    sending = true;
    try {
      while (pending.length) {
        const batch = pending.shift()!;
        while (pending.length && batch.length + pending[0].length <= 48) batch.push(...pending.shift()!);
        let rejected = false;
        try {
          if ((await send(batch, abort.signal)).accepted) continue;
          rejected = true;
        } catch {
          // A lost response leaves delivery uncertain. Never replay the batch.
        }
        if (abort.signal.aborted) return;
        if (batch.every(isHover)) {
          // A dropped hover is harmless. Back off the move stream, but a
          // click queued behind a lost reply still has its own coordinates.
          hoverAfter = Date.now() + 1000;
          while (pending[0]?.every(isHover)) pending.shift();
          if (!rejected || !pending.length) continue;
        }
        // An explicit rejection invalidates the queued actions too. Never
        // carry clicks, passwords or submit keys over to a changed page.
        pending.length = 0;
        onFailure();
      }
    } finally {
      sending = false;
    }
  }

  return {
    enqueue(items: InputEventItem[], immediate: boolean) {
      if (!items.length || abort.signal.aborted) return;
      if (items.every(isHover) && Date.now() < hoverAfter) return;
      const previous = pending.at(-1);
      const last = previous?.length === 1 ? previous[0] : undefined;
      const first = items[0];
      if (last?.kind === "mouse" && last.action === "move" && first.kind === "mouse" && first.action === "move" &&
          last.buttons === first.buttons) {
        pending.pop();
      }
      // Scrolling comes faster than the site takes it, so add up what still waits.
      if (last?.kind === "wheel" && first.kind === "wheel" && items.length === 1 && last.nx === first.nx && last.ny === first.ny &&
          Math.abs(last.dx + first.dx) <= MAX_WHEEL && Math.abs(last.dy + first.dy) <= MAX_WHEEL) {
        pending.pop();
        items = [{ ...first, dx: last.dx + first.dx, dy: last.dy + first.dy }];
      }
      pending.push(items);
      if (sending) return;
      if (immediate) {
        clearTimeout(timer);
        void flush();
      } else if (timer === undefined) {
        timer = setTimeout(() => void flush(), 50);
      }
    },
    dispose() {
      pending.length = 0;
      clearTimeout(timer);
      abort.abort();
    },
  };
}
