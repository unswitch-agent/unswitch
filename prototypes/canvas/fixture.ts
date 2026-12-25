// Stands in for the runtime. Everything is synthetic and kept in memory, and no request leaves the page.
// The real approval path is tested separately in tests/note-quote.test.ts.
import { useApp } from "@/lib/store";
import type { ApprovalPart, Chat, ChatMessage, NoteDocument, Part } from "@shared/types";
import { useDock } from "./dock-store.ts";
import { evaluate, money, type ControlValues, type Recipe } from "./recipe.ts";

export const ADD_TO_NOTE = "Put that total in the Lisbon plan note.";
const CHAT_ID = "chat_lisbon";
const NOTE = "Lisbon plan.md";
const lines = (topic: string) => Array.from({ length: 60 }, (_, index) => `${topic} ${index + 1}. Check the details and write down what is still open.`).join("\n\n");
const notes = new Map<string, string>([
  [NOTE, `# Lisbon plan\n\nTwo venues are on the list.\n\n${lines("Step")}\n`],
  ["Ideas.md", `# Ideas\n\n${lines("Idea")}\n`],
]);

const chat: Chat = { id: CHAT_ID, title: "Lisbon team lunch", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
  memoryPaused: false, running: false, waiting: null, preview: "" };
let messageCount = 0;
const message = (role: "user" | "assistant", text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `message_${++messageCount}`, chatId: CHAT_ID, role, createdAt: Date.now(), status: "done",
  ...(role === "user" ? { text } : { parts: [{ type: "text", id: `text_${messageCount}`, text }] }), ...extra,
});

function patchChat(patch: Partial<Chat>) {
  useApp.setState(s => ({ chats: s.chats.map(c => c.id === CHAT_ID ? { ...c, ...patch } : c) }));
}
function patchMessage(id: string, change: (m: ChatMessage) => ChatMessage) {
  useApp.setState(s => ({ messages: { ...s.messages, [CHAT_ID]: (s.messages[CHAT_ID] ?? []).map(m => m.id === id ? change(m) : m) } }));
}
const append = (...added: ChatMessage[]) =>
  useApp.setState(s => ({ messages: { ...s.messages, [CHAT_ID]: [...(s.messages[CHAT_ID] ?? []), ...added] } }));

let pending: { messageId: string; card: ApprovalPart; revision: number } | null = null;
const totalOf = ({ recipe, values }: { recipe: Recipe; values: ControlValues }) => {
  const total = evaluate(recipe, values).outputs.total;
  return total ? money(total.amountMinor, total.currency) : "";
};

function propose() {
  const calculator = useDock.getState().calculators.cost;
  if (!calculator) return;
  const card: ApprovalPart = { type: "approval", id: `card_${messageCount + 1}`, app: "notes", kind: "write", status: "pending",
    title: `Append to note "${NOTE}"`, fields: [{ label: "Note", value: NOTE }, { label: "Mode", value: "Append to end" }],
    body: `Venue total: ${totalOf(calculator)}`, canAlways: false, oneTimeReason: "sensitive-file-write" };
  const reply = message("assistant", "I'll add the current total to your note.", { status: "streaming" });
  reply.parts?.push(card);
  pending = { messageId: reply.id, card, revision: calculator.revision };
  append(reply);
  patchChat({ running: true, waiting: "approval" });
}

function finish(status: ApprovalPart["status"], text: string) {
  if (!pending) return;
  const { messageId, card } = pending;
  pending = null;
  patchMessage(messageId, m => ({ ...m, status: "done", parts: [
    ...(m.parts ?? []).map((part): Part => part.id === card.id ? { ...card, status } : part), { type: "text", id: `${messageId}_end`, text }] }));
  patchChat({ running: false, waiting: null });
}

function decide(approved: boolean) {
  if (!pending) return;
  if (!approved) return finish("denied", "I left the note as it was.");
  if (useDock.getState().calculators.cost?.revision !== pending.revision) return finish("expired", "The value changed, so I didn't write anything. Ask again to review the new total.");
  notes.set(NOTE, `${(notes.get(NOTE) ?? "").trimEnd()}\n\n${pending.card.body}\n`);
  finish("approved", "Done. The total is in your note.");
  useApp.setState(s => ({ notesVersion: s.notesVersion + 1 }));
}

const document = (path: string): NoteDocument => {
  const content = notes.get(path) ?? "";
  return { path, name: path, content, updatedAt: Date.now(), version: content };
};

async function answer(url: URL, method: string, body: Record<string, unknown>): Promise<unknown> {
  const path = url.pathname.replace(/^\/api/, "");
  if (path === "/notes/file" && method === "GET") return document(url.searchParams.get("path") ?? "");
  if (path === "/notes/file" && method === "PUT") {
    notes.set(String(body.path), String(body.content));
    return { note: document(String(body.path)), workspace: { provider: "builtin", rootPath: "", tree: [] } };
  }
  if (path === `/chats/${CHAT_ID}/messages`) {
    append(message("user", String(body.text)));
    if (/note/i.test(String(body.text))) setTimeout(propose, 150);
    else setTimeout(() => append(message("assistant", "This prototype only answers requests to add the total to a note.")), 150);
    return { ok: true };
  }
  if (path === `/chats/${CHAT_ID}/decisions`) { decide(body.decision === "approve"); return { ok: true }; }
  if (path === `/chats/${CHAT_ID}/stop`) { finish("expired", "Stopped."); return { ok: true }; }
  throw new Error(`The prototype has no answer for ${method} ${path}.`);
}

export function installFixture() {
  const network = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.origin);
    if (!url.pathname.startsWith("/api/")) return network(input, init);
    try {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      return Response.json(await answer(url, init?.method ?? "GET", body));
    } catch (error) {
      console.warn(error);
      return Response.json({ error: error instanceof Error ? error.message : "Unavailable" }, { status: 404 });
    }
  };
  const model = { provider: "fixture", id: "fixture-model" };
  const history = Array.from({ length: 12 }, (_, index) => [
    message("user", `Question ${index + 1} about the team lunch.`),
    message("assistant", `Answer ${index + 1}. The garden room costs €480 and lunch is €26 per guest. The budget is €1,200.`),
  ]).flat();
  useApp.setState(s => ({
    status: "ready", setup: { ...s.setup, completed: true }, settings: { ...s.settings, defaultModel: model, locale: "en" },
    chats: [chat], messages: { [CHAT_ID]: history }, loaded: { [CHAT_ID]: true },
  }));
}
