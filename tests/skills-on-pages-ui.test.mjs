// Starting a skill with what someone picked on the Mail, Calendar and Tasks pages, in the real app. What the server looks up for it is in page-context.test.ts.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, api, app, builtIn, db, named, now, open, press, until, wait, window } from "./helpers/app-ui.mjs";

before(() => Promise.all([import("../src/features/skills/SkillMenu.tsx"), import("../src/features/tiles/TilePage.tsx")]));
beforeEach(() => window.localStorage.clear());

const all = (query, root = document) => [...root.querySelectorAll(query)];
const plain = value => JSON.parse(JSON.stringify(value));
const FILE = { id: "skl_00000000000000a1", version: 3, name: "File an invoice", text: "Save it.", state: "on", createdAt: now, updatedAt: now };
const TIDY = { ...FILE, id: "skl_00000000000000a2", version: 1, name: "Tidy up", updatedAt: now - 1 };
const known = { app: "gmail", accountId: "ca_gmail_primary" };
const mail = (id, subject, minutes) => ({ id, ref: JSON.stringify({ id }), from: "Atelier Blue", address: "blue@example.test", subject, preview: "", at: new Date(now - minutes * 60_000).toISOString() });
const MAIL = [mail("m1", "Invoice 1", 1), mail("m2", "Invoice 2", 2), mail("m3", "Invoice 3", 3)];
const task = (id, title, status = "todo") => ({ id, title, status });
const TASKS = [task("t1", "Reserve chairs"), task("t2", "Print signs"), task("t3", "Pack the cash box"), task("t4", "Book the crew", "done")];
const options = () => all('[role="option"]').map(node => node.querySelector("span span").textContent);
const pick = name => act(async () => all('[role="option"]').find(node => node.textContent.startsWith(name)).click());
const chip = () => $(".composer-about")?.textContent;
/** In the tab that is in front. */
const here = query => all(`.pivot-page:not([inert]) ${query}`);

async function page(t, path, { access, ...state } = {}) {
  const sent = [];
  t.mock.method(api, "refreshPage", async name => app.getState().pages[name]);
  const send = async (chatId, text, given) => { sent.push(plain({ chatId, text, about: given?.about, skill: given?.skill })); return "c1"; };
  const connections = db.resetUser(db.LOCAL_USER).connections.map(conn => conn.app === "gmail" ? { ...conn, state: "ready", ...(access ? { access } : {}), accounts: [{ id: "gmail-1", composioId: known.accountId, label: "alex@example.test", status: "active", connectedAt: 5 }] } : conn);
  await open(t, { path, connections, savedSkills: [TIDY, FILE], send, loadChat: async () => true, pages: { calendar: { sources: [] }, inbox: { sources: [{ ...known, messages: MAIL, checkedAt: now }] } }, ...state });
  await until(() => $("h1"), "the page is open");
  return sent;
}
const tick = subject => act(async () => here(".uc-tick").find(node => node.getAttribute("aria-label").includes(subject)).click());

describe("a skill for what is picked on a page", () => {
  for (const access of ["write", "read"]) it(`takes the ticked emails of an account that is set to ${access}`, async t => {
    const sent = await page(t, "/inbox", { access });
    await until(() => here(".uc-tick").length, "the messages have boxes");
    await tick("Invoice 1");
    await tick("Invoice 3");
    assert.equal(here(".mail-acts .mail-act").length > 1, access === "write", "an account for reading offers nothing that changes it");
    await act(async () => here(".mail-acts .mail-act").at(-1).click());
    await until(() => options().length, "the skills are there");
    assert.deepEqual(options(), ["File an invoice", "Tidy up"], "the one used last comes first");
    await pick("File an invoice");
    assert.deepEqual(sent, [{ chatId: null, text: "", about: { tile: "tile_inbox", label: "2 messages", ids: ["m1", "m3"] }, skill: { id: FILE.id, version: 3 } }]);
  });

  it("writes about them instead, also after they were taken out of the message", async t => {
    await page(t, "/inbox");
    await until(() => here(".uc-tick").length, "the messages have boxes");
    await tick("Invoice 1");
    await tick("Invoice 2");
    await act(async () => $(".composer-about").click());
    assert.equal($(".composer-about").getAttribute("aria-checked"), "false");
    await act(async () => here(".mail-acts .mail-act").at(-1).click());
    await until(() => named("Ask something else…"), "the list is open");
    await press("Ask something else…");
    await act(async () => wait(120));
    assert.equal(document.activeElement.id, "composer-tile_inbox");
    assert.deepEqual([chip(), $(".composer-about").getAttribute("aria-checked")], ["2 messages", "true"]);
  });

  it("starts with an event from its window, and closes it", async t => {
    const start = new Date(now), event = { id: "e1", title: "Dentist", start: start.toISOString(), end: new Date(now + 3_600_000).toISOString() };
    const sent = await page(t, "/calendar", { tiles: builtIn.map(tile => tile.id === "tile_calendar" ? { ...tile, content: { type: "calendar", events: [event] } } : tile) });
    await until(() => here(".uc-event").length, "the event is there");
    await act(async () => here(".uc-event")[0].click());
    await until(() => named("Skills", $(".pivot-page:not([inert]) .uc-picked")), "the picked event offers skills");
    await press("Open", $(".pivot-page:not([inert]) .uc-picked"));
    await until(() => $('[role="dialog"]'), "its window is open");
    await press("Skills", $('[role="dialog"]'));
    await until(() => options().length, "the skills are there");
    await pick("Tidy up");
    assert.deepEqual(sent, [{ chatId: null, text: "", about: { tile: "tile_calendar", label: "“Dentist”", ids: ["e1"] }, skill: { id: TIDY.id, version: 1 } }]);
    assert.equal($('[role="dialog"]'), null);
  });

  it("takes several tasks, whose own box still means done", async t => {
    const sent = await page(t, "/tasks", { tiles: builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: TASKS } } : tile) });
    await until(() => named("Select"), "several can be selected");
    await press("Select");
    const boxes = () => here(".task-picker li input");
    assert.equal(boxes().length, 4);
    assert.equal(named("Skills", $(".task-picker")), undefined, "nothing is selected yet");
    for (const at of [0, 1, 2]) await act(async () => boxes()[at].click());
    assert.match($(".task-picker").textContent, /^3 selected/);
    assert.equal(chip(), "3 tasks", "a message about them takes the same ones along");
    await press("Skills", $(".task-picker"));
    await until(() => options().length, "the skills are there");
    await pick("Tidy up");
    const [{ about, skill }] = sent;
    assert.deepEqual([about.tile, about.ids.toSorted(), skill], ["tile_tasks", ["t1", "t2", "t3"], { id: TIDY.id, version: 1 }]);
    assert.ok(app.getState().tiles.find(tile => tile.id === "tile_tasks").content.items.filter(item => item.status === "done").length === 1, "selecting finishes nothing");
  });

  it("goes back to the tasks with nothing selected", async t => {
    await page(t, "/tasks", { tiles: builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: TASKS } } : tile) });
    await until(() => named("Select"), "several can be selected");
    await press("Select");
    await act(async () => $(".task-picker-bar input").click());
    assert.match($(".task-picker").textContent, /^4 selected/);
    await press("Cancel", $(".task-picker"));
    assert.equal($(".task-picker"), null);
    assert.equal(chip(), "4 tasks");
    assert.ok($(".composer-about").dataset.whole, "they are all of the page again, and nobody picked them");
  });

  it("says how many it takes instead of leaving some out", async t => {
    const many = Array.from({ length: 101 }, (_, index) => task(`t${index}`, `Task ${index}`));
    await page(t, "/tasks", { tiles: builtIn.map(tile => tile.id === "tile_tasks" ? { ...tile, content: { type: "tasks", items: many } } : tile) });
    await until(() => named("Select"), "several can be selected");
    await press("Select");
    await act(async () => $(".task-picker-bar input").click());
    await press("Skills", $(".task-picker"));
    await until(() => document.body.textContent.includes("up to 100 at a time"), "it says so");
    assert.deepEqual(options(), []);
  });

  it("tells someone without skills how to make one", async t => {
    await page(t, "/inbox", { savedSkills: [] });
    await until(() => here(".uc-tick").length, "the messages have boxes");
    await tick("Invoice 1");
    await act(async () => here(".mail-acts .mail-act").at(-1).click());
    await until(() => document.body.textContent.includes("No skills yet."), "it says so");
    assert.ok(named("Ask something else…"));
  });
});
