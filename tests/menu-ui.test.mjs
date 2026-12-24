// The menu, which stays out of the way until it is asked for, the message box, and a tile that opens its page.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { act } from "react";
import { $, app, openStart, press, until, window } from "./helpers/app-ui.mjs";

const drawer = () => $('[role="dialog"].menu-sheet');
const docked = () => $("aside");

beforeEach(() => window.localStorage.clear());

describe("the menu", () => {
  it("is hidden until its button is pressed, and says what waits", async t => {
    await openStart(t, { navDocked: false });
    assert.ok(!docked() && !drawer());
    await press("Open menu, 2 waiting for you");
    assert.ok(drawer());
    assert.ok(!docked(), "it lies over the page");
    for (const href of ["/start", "/today", "/calendar", "/tasks", "/inbox", "/files", "/connections"]) assert.ok(drawer().querySelector(`a[href="${href}"]`), href);
    assert.match(drawer().querySelector(".menu-wait").textContent, /^2 waiting for you/);
  });

  it("goes away when a page is chosen or it is closed", async t => {
    await openStart(t, { navDocked: false });
    await press("Open menu, 2 waiting for you");
    await act(async () => drawer().querySelector('a[href="/today"]').click());
    await until(() => !drawer(), "the menu is gone");
    await press("Open menu, 2 waiting for you");
    await press("Close menu", drawer());
    await until(() => !drawer(), "the menu is gone again");
    assert.equal(app.getState().navDocked, false);
  });

  it("counts the person's own mail and tasks", async t => {
    const mail = { app: "imap-mail", accountId: "i1", connectedAt: 1, checkedAt: 1, messages: ["1", "2", "3"].map(id => ({ id, from: "Ana", subject: `Note ${id}`, unread: id !== "3" })) };
    await openStart(t, { pages: { calendar: { sources: [] }, inbox: { sources: [mail] } }, tasksPage: { provider: "folder", note: null, notes: [], items: [{ id: "a", title: "Call Maya", status: "todo" }] } });
    await until(() => docked().querySelector('a[href="/inbox"]').textContent.endsWith("2"), "unread mail is counted");
    assert.match(docked().querySelector('a[href="/tasks"]').textContent, /1$/);
  });

  it("can stay open beside the page, and is remembered on this device", async t => {
    const { readFlag, STORAGE_KEYS } = await import("../src/lib/storage.ts");
    await openStart(t, { navDocked: false });
    await press("Open menu, 2 waiting for you");
    await press("Keep the menu open", drawer());
    await until(() => docked() && !drawer(), "it is beside the page");
    assert.equal(readFlag(STORAGE_KEYS.navDocked), true);
    await press("Hide menu", docked());
    await until(() => !docked(), "it is hidden");
    assert.equal(readFlag(STORAGE_KEYS.navDocked), false);
  });
});

it("a click anywhere on the message box goes to its text", async t => {
  await openStart(t);
  const text = $("#main .composer textarea");
  assert.notEqual(document.activeElement, text);
  await act(async () => $("#main .composer-row").click());
  assert.equal(document.activeElement, text);
});

describe("a tile that opens its page", () => {
  const tile = name => $(`#main [data-tile="${name}"] a.uc-open`);
  const start = async (t, reduced) => {
    const steps = [];
    const { matchMedia } = window;
    window.matchMedia = query => ({ matches: reduced && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} });
    document.startViewTransition = change => {
      steps.push(document.documentElement.dataset.opening);
      return { finished: Promise.resolve(change()) };
    };
    t.after(() => { delete document.startViewTransition; window.matchMedia = matchMedia; });
    await openStart(t);
    return steps;
  };

  it("grows into the page, and leaves nothing behind", async t => {
    const steps = await start(t, false);
    await act(async () => tile("tile_calendar").click());
    await until(() => $('.pivot-names a[href="/calendar"]').getAttribute("aria-current") === "page", "Calendar is open");
    assert.deepEqual(steps, [""], "the page changed inside the movement");
    await until(() => !("opening" in document.documentElement.dataset), "the movement is over");
  });

  it("just opens when less motion is asked for", async t => {
    const steps = await start(t, true);
    await act(async () => tile("tile_calendar").click());
    await until(() => $('.pivot-names a[href="/calendar"]').getAttribute("aria-current") === "page", "Calendar is open");
    assert.deepEqual(steps, []);
  });

  it("leaves a click for a new window to the browser", async t => {
    const steps = await start(t, false);
    let stopped;
    window.addEventListener("click", event => { stopped = event.defaultPrevented; event.preventDefault(); }, { once: true });
    await act(async () => tile("tile_calendar").dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })));
    assert.deepEqual([steps, stopped], [[], false]);
  });
});
