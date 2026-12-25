// Runs the real session, approval gate, notes_write tool and built-in note storage. Only the model is absent.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ToolSpec } from "../../../server/core/tools.ts";
import { RunSession } from "../../../server/engine/session.ts";
import { _setSandboxStatusForTest, resetFileHelper } from "../../../server/files/sandbox/index.ts";
import { buildNotesTools } from "../../../server/notes/tools.ts";
import { readNoteAsync, writeNoteAsync } from "../../../server/notes/store.ts";
import { LOCAL_USER, user } from "../../../server/store/db.ts";
import type { ApprovalPart, Chat } from "../../../shared/types.ts";
import { startTestBroker } from "../../../tests/helpers/broker-harness.ts";
import { noteQuote, quoteText, type CalculatorState } from "../note-quote.ts";
import { defaultValues, setValue, VENUE_COST } from "../recipe.ts";

process.env.NODE_ENV = "test";
const broker = startTestBroker();
_setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "Canvas prototype test" });
after(() => { broker.close(); resetFileHelper(); });

const NOTE = "Lisbon plan.md";
const START = "# Lisbon plan\n";

async function setup(t: { after: (work: () => void) => void }, id: string) {
  await writeNoteAsync(LOCAL_USER, NOTE, START);
  let calculator: CalculatorState = { recipe: VENUE_COST, values: defaultValues(VENUE_COST), revision: 1 };
  const setGuests = (guests: number) => {
    calculator = { ...calculator, values: setValue(calculator.recipe, calculator.values, "guests", guests), revision: calculator.revision + 1 };
  };
  const tools = buildNotesTools(LOCAL_USER);
  const quote = noteQuote(tools.find(tool => tool.name === "notes_write")!, () => calculator);
  const chat: Chat = { id, title: "Lisbon", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, running: false, waiting: null, preview: "" };
  user().chats.push(chat);
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Fixture" }, tools as ToolSpec[]);
  session.begin();
  t.after(() => session.stop());
  let seen = 0;
  const insert = async () => {
    const result = session.callAdapter(quote, { path: NOTE, content: quoteText(calculator, "total"), mode: "append" }, AbortSignal.timeout(10_000));
    for (let turn = 0; turn < 2_000; turn++) {
      const cards = (session.current.parts ?? []).filter((part): part is ApprovalPart => part.type === "approval");
      const card = cards[seen];
      if (card) { seen = cards.length; return { card, result }; }
      await setImmediate();
    }
    throw new Error(`No approval card appeared: ${JSON.stringify(await result)}`);
  };
  const note = async () => (await readNoteAsync(LOCAL_USER, NOTE)).content;
  return { session, setGuests, insert, note };
}

test("the note gets the exact text on the card, once, and later slider moves leave it alone", async t => {
  const { session, setGuests, insert, note } = await setup(t, "canvas-insert");
  setGuests(24);
  const { card, result } = await insert();
  assert.equal(card.body, "Venue total: €1,104");
  assert.equal(await note(), START, "nothing is written before approval");
  assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
  assert.equal((await result).isError, false);
  setGuests(30);
  assert.equal((await note()).split("Venue total: €1,104").length, 2);
  assert.doesNotMatch(await note(), /€1,260/);
});

test("moving the slider while the card is open stops the write, and asking again shows the new total", async t => {
  const { session, setGuests, insert, note } = await setup(t, "canvas-stale");
  setGuests(24);
  const first = await insert();
  setGuests(25);
  session.decide({ partId: first.card.id, decision: "approve", via: "click" });
  const refused = await first.result;
  assert.equal(refused.isError, true);
  t.diagnostic(`refusal: ${refused.text}`);
  assert.equal(await note(), START);

  const second = await insert();
  assert.equal(second.card.body, "Venue total: €1,130");
  assert.ok(session.decide({ partId: second.card.id, decision: "approve", via: "click" }));
  assert.equal((await second.result).isError, false);
  assert.match(await note(), /€1,130/);
});

test("moving the slider away and back still stops the write", async t => {
  const { session, setGuests, insert, note } = await setup(t, "canvas-back");
  setGuests(24);
  const { card, result } = await insert();
  setGuests(25);
  setGuests(24);
  session.decide({ partId: card.id, decision: "approve", via: "click" });
  assert.equal((await result).isError, true);
  assert.equal(await note(), START);
});

test("editing the note while the card is open stops the write and keeps the edit", async t => {
  const { session, setGuests, insert, note } = await setup(t, "canvas-note-edit");
  setGuests(24);
  const { card, result } = await insert();
  await writeNoteAsync(LOCAL_USER, NOTE, `${START}\nTyped by hand\n`);
  session.decide({ partId: card.id, decision: "approve", via: "click" });
  assert.equal((await result).isError, true);
  assert.equal(await note(), `${START}\nTyped by hand\n`);
});

test("declining writes nothing", async t => {
  const { session, insert, note } = await setup(t, "canvas-decline");
  const { card, result } = await insert();
  assert.ok(session.decide({ partId: card.id, decision: "deny", via: "click" }));
  assert.equal((await result).isError, true);
  assert.equal(await note(), START);
});
