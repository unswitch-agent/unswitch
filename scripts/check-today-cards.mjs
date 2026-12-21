// Always initialize disposable storage before importing the server.
import "../tests/setup-env.mjs";
import assert from "node:assert/strict";
import { runRequiredChecks } from "./run-required-checks.ts";
import { todayCases } from "../formal/today-cards.ts";
import { classifyTodayInbox, todayItemState } from "../shared/today-inbox.ts";

const { LOCAL_USER, resetUser } = await import("../server/store/db.ts");
const { emptyToday, isCompletedTodayItem, todayView } = await import("../server/today/store.ts");
const { todayRoutes } = await import("../server/routes/today.ts");
const state = resetUser(LOCAL_USER);
const now = Date.now();
const rows = [...todayCases(now)];
assert.equal(rows.length, 576, "Review the Today model when adding item kinds or statuses");
const data = state.today = emptyToday();
data.settings.enabled = true;
let commands = 0;
for (const { item, done, restore, completed } of rows) {
  const sibling = { ...item, id: "sibling" };
  data.items = [{ ...item }, { ...sibling }];
  const actual = todayItemState(item, now);
  const expected = done ? "active" : restore ? completed ? "done" : "deferred" : "reported";
  assert.equal(actual, expected, item.id);
  assert.equal(isCompletedTodayItem(item, now), completed, item.id);
  const inCompleted = () => classifyTodayInbox(todayView(state), now).completed.items.some(i => i.id === item.id);
  assert.equal(inCompleted(), completed, item.id);
  if (!done && !restore) continue;
  const post = (command, expectedRevision) => todayRoutes.request("/today/items/" + item.id, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command, expectedRevision }),
  });
  const revision = data.revision;
  const command = done ? "done" : "restore";
  const response = await post(command, revision);
  assert.equal(response.status, 200, item.id);
  const result = await response.json();
  assert.equal(result.summary.revision, revision + 1, item.id);
  assert.equal(result.chatId, undefined, item.id);
  const updated = result.items.find(i => i.id === item.id);
  assert.equal(updated.status, done ? "done" : "open", item.id);
  assert.equal(updated.read, done, item.id);
  assert.equal(updated.draft, item.draft, item.id);
  assert.equal(inCompleted(), done || item.kind === "completed", item.id);
  const after = structuredClone(data.items);
  assert.equal((await post(done ? "restore" : "done", revision)).status, 409, item.id);
  assert.deepEqual(data.items, after, item.id);
  assert.deepEqual(data.items[1], sibling, item.id);
  commands++;
}
console.log("Today verified " + rows.length + " states, " + commands + " valid transitions and " + commands + " stale decisions.");

await runRequiredChecks(["tests/today-ui.test.mjs"], [
  "the Today lifecycle model matches every rendered card and its primary controls",
  "each Today completion control sends exactly its own command and revision",
  "daily brief completion stops speech, preserves the draft and only moves that card",
]);
