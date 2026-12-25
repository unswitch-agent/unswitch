// The tabs across the top: which there are, swiping between them, choosing them, and the same tabs in Settings.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { readStart, STARTER_LAYOUT, writeStart } from "../shared/start-layout.ts";
import { $, app, builtIn, db, named, now, open, openStart, press, until, window } from "./helpers/app-ui.mjs";

const all = query => [...document.querySelectorAll(query)];
const names = () => all(".pivot-names [data-tab]").map(link => link.dataset.tab);
const current = () => $(".pivot-names [aria-current]")?.dataset.tab;
const saved = () => readStart(db.user().settings.startLayout ?? "")?.tabs;
const books = { id: "tile_00000000000000ab", title: "Books to read", content: { type: "list", items: [{ id: "a", title: "Piranesi" }] }, createdAt: now, updatedAt: now, updatedBy: "assistant", revision: 1 };

/** Gives the pages a width, which this browser has none of, and scrolls them the way a finger would. */
async function swipeTo(index) {
  const box = $(".pivot-pages");
  Object.defineProperty(box, "clientWidth", { configurable: true, value: 400 });
  await act(async () => { box.scrollLeft = index * 400; box.dispatchEvent(new window.Event("scroll")); });
}

describe("tabs", () => {
  it("opens on Start, with the pages people look for beside it", async t => {
    await openStart(t);
    assert.deepEqual(names(), STARTER_LAYOUT.tabs);
    assert.equal(current(), "start");
    assert.match($('[data-tab="start"]').textContent, /^Start.*2 waiting for you$/, "the count is part of the name");
  });

  it("only lets the open page be reached, and keeps its address to itself", async t => {
    await open(t, { path: "/tasks" });
    await until(() => $('[data-page="tile_tasks"] h1'), "Tasks is open");
    assert.equal(current(), "tile_tasks");
    assert.deepEqual(all(".pivot-page:not([inert])").map(page => page.dataset.page), ["tile_tasks"]);
  });

  it("opens the tab a swipe ends on", async t => {
    await openStart(t);
    await swipeTo(3);
    await until(() => current() === "tile_tasks", "Tasks is open");
    await until(() => $('[data-page="tile_tasks"] h1')?.textContent === "Tasks", "its page is there");
    await swipeTo(3.4);
    await act(async () => new Promise(resolve => setTimeout(resolve, 250)));
    assert.equal(current(), "tile_tasks", "a page held halfway is not chosen");
  });

  it("turns the page when a finger or a mouse pulls the names, and doesn't open the one it started on", async t => {
    await openStart(t);
    const box = $(".pivot-pages"), name = $('[data-tab="projects"]');
    Object.defineProperty(box, "clientWidth", { configurable: true, value: 400 });
    box.scrollTo = ({ left }) => { box.scrollLeft = left; box.dispatchEvent(new window.Event("scroll")); };
    const point = (target, type, pointerType, clientX) => target.dispatchEvent(Object.defineProperty(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX }), "pointerType", { value: pointerType }));
    const pull = (pointerType, by, from = name) => act(async () => {
      point(from, "pointerdown", pointerType, 300);
      for (const share of [0.5, 1]) point(window, "pointermove", pointerType, 300 + by * share);
      point(window, "pointerup", pointerType, 300 + by);
      name.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await pull("touch", -160);
    await until(() => current() === "today", "a finger moves one page on");
    await pull("mouse", 160);
    await until(() => current() === "start", "a mouse moves one page back");
    await pull("touch", -160, $('[data-page="start"] .page-head'));
    await act(async () => new Promise(resolve => setTimeout(resolve, 200)));
    assert.equal(current(), "projects", "over the page, the browser scrolls for a finger, so this was only a press");
  });

  it("moves with the arrow keys", async t => {
    await openStart(t);
    const key = name => act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
    $('[data-tab="start"]').focus();
    await key("ArrowRight");
    await until(() => current() === "today", "Today is open");
    assert.equal(document.activeElement.dataset.tab, "today");
    await key("ArrowLeft");
    await until(() => current() === "start", "Start is open again");
    await key("ArrowLeft");
    assert.equal(current(), "start");
  });

  it("opens a page that isn't a tab by itself", async t => {
    await open(t, { path: "/memory" });
    await until(() => $("h1"), "the page is open");
    assert.ok(!$(".pivot-names"));
  });

  it("goes home from an address that means nothing", async t => {
    for (const path of ["/tile/nonsense", "/start/more", "/constructor"]) await t.test(path, async t => {
      await open(t, { path });
      await until(() => current() === "start", "Start is open");
    });
    await t.test("a tile that was removed", async t => {
      await open(t, { path: "/tile/tile_00000000000000ff" });
      await until(() => /no longer|gone|removed/i.test($("#main").textContent), "the page says so");
    });
  });
});

describe("choosing tabs", () => {
  const dialog = () => $('[role="dialog"]');
  const edit = async (t, options) => { await openStart(t, options); await press("Edit tabs"); await until(dialog, "the dialog is open"); };

  it("adds, moves and removes a tab, and saves each change", async t => {
    await edit(t, { tiles: [...builtIn, books] });
    await press("Books to read", dialog());
    await until(() => saved()?.at(-1) === books.id, "the new tab is saved");
    assert.equal(names().at(-1), books.id);
    await press("Move Books to read earlier", dialog());
    await until(() => saved()?.at(-2) === books.id, "the move is saved");
    await press("Remove Today", dialog());
    await until(() => !saved()?.includes("today"), "the removal is saved");
    assert.deepEqual(names(), saved());
    assert.deepEqual(readStart(db.user().settings.startLayout).tiles, STARTER_LAYOUT.tiles, "the tiles stay as they were");
    await press("Reset tabs", dialog());
    await until(() => saved()?.join() === STARTER_LAYOUT.tabs.join(), "the original tabs are back");
  });

  it("keeps Start first", async t => {
    await edit(t);
    const row = $('[data-tab-row="start"]');
    assert.equal(row.querySelectorAll("button").length, 0);
    assert.equal(named("Move Today earlier", dialog()).disabled, true);
  });

  it("offers no change to a file it can't read", async t => {
    await openStart(t, { settings: { startLayout: "# Start\n\n```wall\nfrom a newer version\n```\n" } });
    assert.ok(!named("Edit tabs"));
    assert.deepEqual(names(), STARTER_LAYOUT.tabs);
  });

  it("leaves out a page that is turned off, and keeps its place", async t => {
    const startLayout = writeStart({ ...STARTER_LAYOUT, tabs: ["start", "canvas", "files"] });
    await openStart(t, { settings: { startLayout } });
    assert.deepEqual(names(), ["start", "files"]);
    await act(async () => app.setState(s => ({ settings: { ...s.settings, canvas: true } })));
    assert.deepEqual(names(), ["start", "canvas", "files"]);
  });
});

describe("Settings", () => {
  it("has every section across the top, and a list of them all", async t => {
    await open(t, { path: "/settings?section=appearance" });
    await until(() => $('[data-page="appearance"] h2, [data-page="appearance"] h1, [data-page="appearance"] label'), "Appearance is open");
    assert.equal($(".pivot-title").textContent, "Settings");
    assert.equal(current(), "appearance");
    assert.ok(names().length >= 10, names().join());
    await act(async () => $('[data-tab="voice"]').click());
    await until(() => current() === "voice", "Voice is open");
    assert.ok(named("All settings"), "a phone has a quick way to the far ones");
  });

  it("opens the first section for one that doesn't exist", async t => {
    await open(t, { path: "/settings?section=constructor" });
    await until(() => current(), "Settings is open");
    assert.equal(current(), names()[0]);
  });
});
