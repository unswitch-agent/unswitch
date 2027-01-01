// The Apps experiment in the real app: its menu entry, its pages, and what is left when it is off.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { act } from "react";
import { $, app, builtIn, chat, named, now, open, press, until } from "./helpers/app-ui.mjs";

let appsApi;
before(async () => {
  await import("../src/app/plugins.ts");
  ({ appsApi } = await import("../plugins/hosted-apps/api.tsx"));
  await Promise.all([import("../plugins/hosted-apps/AppsPage.tsx"), import("../plugins/hosted-apps/AppPage.tsx")]);
});
const id = "tile_00000000000000ab", text = () => $("#main").textContent;
const tile = { id, title: "Water", content: { type: "number", label: "Glasses", value: "2" }, plugin: "hosted-apps", createdAt: now, updatedAt: now, updatedBy: "person", revision: 2 };
const plugin = { id: "hosted-apps", name: "Apps", description: "", kind: "plugin", source: "built-in", category: "", version: "0.1.0", publisher: "unswitch", requires: [], state: "ready", experimental: true };
const shown = (count, more = {}) => ({
  id, about: "Counts glasses", revision: count, versions: [{ at: now, words: "Added a goal" }, { at: now - 9, words: "First version" }],
  screen: [{ type: "text", text: `${count} glasses` }, { type: "button", label: "Add a glass", do: "add", input: { by: 1 } }, { type: "button", label: "Start over", do: "clear", ask: "Remove all of it?" },
    { type: "form", do: "goal", submit: "Set", fields: [{ name: "goal", label: "Goal", kind: "number", value: 8 }] }], ...more,
});
const start = async (t, path, more = {}) => {
  t.mock.method(appsApi, "list", async () => ({ apps: [{ id, about: "Counts glasses", failed: false, paused: false }] }));
  t.mock.method(appsApi, "read", async () => shown(2));
  t.mock.method(appsApi, "press", async (_id, action) => shown(action ? 3 : 2));
  await open(t, { path, tiles: [...builtIn, tile], plugins: [plugin], ...more });
};

describe("the Apps experiment", () => {
  it("is in the menu while it is on and lists the apps", async t => {
    await start(t, "/apps");
    await until(() => /Counts glasses/.test(text()), "the apps are listed");
    assert.ok(named("Apps"));
    assert.ok($(`a[href="/tile/${id}"]`));
  });

  it("has no menu entry or page while it is off, and its tile is an ordinary one", async t => {
    await start(t, `/tile/${id}`, { plugins: [] });
    await until(() => $("h1")?.textContent === "Water", "the tile is open");
    assert.equal(named("Apps"), undefined);
    assert.equal(named("App options"), undefined);
    assert.equal(appsApi.read.mock.callCount(), 0);
  });

  it("sends presses and forms to the app, and asks first where the app wants it", async t => {
    await start(t, `/tile/${id}`);
    await until(() => named("Add a glass"), "the app is shown");
    await press("Add a glass");
    await until(() => /3 glasses/.test(text()), "the answer is shown");
    await press("Set");
    const sent = () => appsApi.press.mock.calls.filter(call => call.arguments[1]).map(call => call.arguments.slice(1));
    await until(() => sent().length === 2, "the form is sent");
    assert.deepEqual(sent(), [["add", { by: 1 }], ["goal", { goal: 8 }]]);
    await press("Start over");
    await until(() => /Remove all of it/.test(document.body.textContent), "it asks");
    assert.equal(sent().length, 2);
    await press("Start over", $("[role=dialog]"));
    await until(() => sent().length === 3, "it is sent after the answer");
  });

  it("keeps the last good page beside an error, and offers to fix it", async t => {
    await start(t, `/tile/${id}`);
    t.mock.method(appsApi, "read", async () => shown(2, { error: "No luck (line 3)" }));
    t.mock.method(appsApi, "press", async () => { throw new Error("No luck (line 3)"); });
    await act(async () => app.setState({ tiles: [...builtIn, { ...tile, revision: 9 }] }));
    await until(() => named("Fix this"), "the error is shown");
    assert.match(text(), /No luck.*2 glasses/);
  });

  it("refreshes by itself when opened, links to the question and says what is missing", async t => {
    await start(t, `/tile/${id}`);
    const view = { ...shown(2), refresh: { at: now - 5 * 60_000, missing: ["Garmin sleep"], off: ["Garmin sleep"] } };
    t.mock.method(appsApi, "read", async () => view);
    t.mock.method(appsApi, "press", async () => view);
    const refresh = t.mock.method(appsApi, "refresh", async () => view);
    await act(async () => app.setState({ tiles: [...builtIn, { ...tile, revision: 9, updateChatId: "c8" }], chats: [{ ...chat, id: "c8", title: "Water" }] }));
    await until(() => refresh.mock.callCount(), "it refreshes");
    assert.deepEqual(refresh.mock.calls[0].arguments, [id, true]);
    assert.match(text(), /Updated 5 min ago.*Could not read Garmin sleep/);
    assert.equal(named("See what happened").getAttribute("href"), "/chat/c8");
    await press("Update now");
    assert.deepEqual(refresh.mock.calls.at(-1).arguments, [id]);
    await act(async () => app.setState({ chats: [{ ...chat, id: "c8", title: "Water", running: true, waiting: "approval" }] }));
    assert.equal(named("See the question").getAttribute("href"), "/chat/c8");
    assert.ok(named("Update now").disabled);
  });

  it("says when it refreshes, lets the person change that, and says what the schedule can't read", async t => {
    const task = { id: "sch_1", name: "Water", prompt: `Refresh ${id}`, plugin: { id: "hosted-apps", item: id }, model: null, projectId: null, schedule: { kind: "interval", intervalMinutes: 60 }, enabled: true, createdAt: now, updatedAt: now, nextRunAt: now, lastRunAt: now, lastRunStatus: "needs-approval", lastRunChatId: "c9", runCount: 1 };
    await start(t, `/tile/${id}`);
    const view = { ...shown(2), refresh: { at: now, missing: [], off: ["Garmin sleep"] } };
    for (const name of ["read", "press", "refresh"]) t.mock.method(appsApi, name, async () => view);
    const schedule = t.mock.method(appsApi, "schedule", async () => view);
    await act(async () => app.setState({ tiles: [...builtIn, { ...tile, revision: 9 }], schedules: [{ ...task, lastRunStatus: "ok" }] }));
    await until(() => named("Every hour"), "the schedule is shown");
    assert.match(text(), /Garmin sleep is turned off for scheduled tasks/);
    assert.equal(named("Turn it on").getAttribute("href"), "/connections");
    await press("Every hour");
    const repeat = [...document.querySelectorAll("select")].find(field => field.value === "hourly");
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(repeat, "daily"); repeat.dispatchEvent(new Event("change", { bubbles: true })); });
    await press("Save");
    assert.deepEqual(schedule.mock.calls[0].arguments, [id, { every: "daily", at: "07:00" }]);
    // A scheduled run that waits for a permission links there, and updating by hand still works.
    await act(async () => app.setState({ schedules: [task], chats: [{ ...chat, id: "c9", title: "Water" }] }));
    assert.equal(named("See the question").getAttribute("href"), "/chat/c9");
    assert.ok(!named("Update now").disabled);
  });

  it("goes back to an earlier version", async t => {
    await start(t, `/tile/${id}`);
    const back = t.mock.method(appsApi, "back", async () => shown(5));
    await until(() => named("App options"), "the app is shown");
    await press("App options");
    await press("Go back to this");
    assert.deepEqual(back.mock.calls[0].arguments, [id, now - 9]);
    await until(() => /5 glasses/.test(text()), "the earlier version is shown");
  });
});
