// The installed VM accepts at most 64 events per command and 256 UTF-16 units per
// insertText. Keep each paste together, including an optional, explicit Enter.
export const MAX_INSERT_LENGTH = 4096;
export type InputEventItem =
  | { kind: "mouse"; action: "down" | "up" | "move"; nx: number; ny: number; button: "left" | "middle" | "right"; clickCount: number; modifiers: number }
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

  async function flush() {
    timer = undefined;
    if (sending || abort.signal.aborted) return;
    sending = true;
    try {
      while (pending.length) {
        const batch = pending.shift()!;
        while (pending.length && batch.length + pending[0].length <= 48) batch.push(...pending.shift()!);
        const reply = await send(batch, abort.signal);
        if (!reply.accepted) throw new Error("Input rejected");
      }
    } catch {
      // Never retry text or submit keys after an uncertain delivery.
      pending.length = 0;
      if (!abort.signal.aborted) onFailure();
    } finally {
      sending = false;
    }
  }

  return {
    enqueue(items: InputEventItem[], immediate: boolean) {
      if (!items.length || abort.signal.aborted) return;
      const last = pending.at(-1)?.at(-1);
      const first = items[0];
      if (last?.kind === "mouse" && last.action === "move" && first.kind === "mouse" && first.action === "move") {
        pending.pop();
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
