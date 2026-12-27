// The Canvas page and its store against the real dock routes and storage. Changes "from the assistant" go through the
// same server function its tools use. Dockview itself needs a real browser, so its input and output are checked instead.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { DOCK_SIDES, groupsOf, panelsOf, placePanel, sameArrangement, tabsLayout } from "../shared/dock-layout.ts";
import { fromDockview, toDockview, twoGroups, withChat, withoutChat } from "../src/features/canvas/layout-view.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const VENUES = {
  title: "Venue cost", currency: "EUR", quantity: { label: "Guests", min: 6, max: 36, step: 1, value: 18 }, budgetMinor: 120_000, selected: "garden",
  options: [{ id: "garden", label: "Garden room", items: [{ label: "Room", kind: "fixed", amountMinor: 48_000 }, { label: "Lunch", kind: "perUnit", amountMinor: 2_600 }] }],
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Waits for something to become true, however busy the machine is. */
async function until(check, what) {
  for (const end = Date.now() + 5_000; Date.now() < end; await wait(5)) if (check()) return;
  assert.fail(`timed out waiting until ${what}`);
}

describe("what is drawn from a saved layout", () => {
  // Every arrangement three moves can reach, starting from tabs.
  const layouts = [tabsLayout(["chat", "note", "calc", "file"])];
  for (let from = 0, round = 0; round < 3; round++) {
    const end = layouts.length;
    for (; from < end; from++) for (const [panel, beside] of [["note", "chat"], ["calc", "note"], ["file", "calc"], ["chat", "file"]]) for (const side of DOCK_SIDES) {
      const next = placePanel(layouts[from], panel, side, beside);
      if (!layouts.some(known => JSON.stringify(known) === JSON.stringify(next))) layouts.push(next);
    }
  }

  it("reads back from Dockview what was drawn", () => {
    assert.ok(layouts.length > 100);
    for (const layout of layouts) {
      const back = fromDockview(toDockview(layout, 1200, 800, "note"), panelsOf(layout));
      assert.ok(back && sameArrangement(back, layout), JSON.stringify(layout));
      assert.deepEqual(groupsOf(back).map(group => group.active), groupsOf(layout).map(group => group.active));
    }
  });

  it("ignores a half-finished drawing", () => {
    const drawn = toDockview(tabsLayout(["chat", "note"]), 1200, 800, null);
    assert.equal(fromDockview(drawn, ["chat", "note", "calc"]), undefined);
    assert.equal(fromDockview(drawn, ["chat"]), undefined);
  });

  it("hides and returns a collapsed chat, and never draws more than two groups on a tablet", () => {
    for (const layout of layouts) {
      const all = panelsOf(layout).toSorted();
      const hidden = withoutChat(layout, "chat");
      assert.deepEqual(panelsOf(hidden).toSorted(), all.filter(id => id !== "chat"));
      const back = withChat(hidden, layout, "chat");
      assert.deepEqual(panelsOf(back).toSorted(), all);
      assert.equal(new Set(groupsOf(back).map(({ id }) => id)).size, groupsOf(back).length, "group ids stay unique");
      const two = twoGroups(layout, "chat", "calc");
      assert.ok(groupsOf(two).length <= 2);
      assert.deepEqual(panelsOf(two).toSorted(), all);
    }
  });
});

describe("an open dock", () => {
  let broker, server, store, db, app, ds, window, sent, offline, stop;

  before(async () => {
    broker = startTestBroker();
    ({ window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true }));
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 375 });
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.HTMLElement.prototype.scrollTo ??= () => {};
    window.HTMLElement.prototype.scrollIntoView ??= () => {};
    window.PointerEvent ??= window.MouseEvent;
    for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLButtonElement", "HTMLDivElement", "HTMLFormElement", "HTMLInputElement",
      "HTMLTextAreaElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "getComputedStyle",
      "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    store = await import("../server/docks/store.ts");
    db = await import("../server/store/db.ts");
    const { dockRoutes } = await import("../server/routes/docks.ts");
    server = new Hono().route("/api", dockRoutes);
    globalThis.fetch = async (url, init = {}) => {
      if (offline) throw new TypeError("offline");
      const { pathname } = new URL(url, "http://localhost");
      if (init.method === "PATCH") sent.push(JSON.parse(init.body));
      return server.request(pathname, { method: init.method, ...(init.body ? { body: init.body } : {}) });
    };
    ({ useApp: app } = await import("../src/lib/store.ts"));
    ds = await import("../src/features/canvas/dock-store.ts");
    // What the live connection does with a dock change.
    stop = db.subscribe(db.LOCAL_USER, event => {
      if (event.type === "dock.changed") app.setState(s => ({ dockRevisions: { ...s.dockRevisions, [event.dockId]: event.revision } }));
    });
  });
  after(() => { stop(); broker.close(); window.close(); });

  beforeEach(() => {
    store.removeAllDocks();
    db.resetUser(db.LOCAL_USER).settings.canvas = true;
    sent = [];
    offline = false;
    app.setState(s => ({ status: "ready", chats: [], projects: [], artifacts: [], messages: {}, loaded: {}, drafts: {}, toasts: [], plugins: [], dockRevisions: {},
      artifactId: null, noteDrawerPath: null, voiceFor: null, pendingPermission: null, settings: { ...s.settings, locale: "en", canvas: true } }));
  });

  const make = (panels = [{ type: "calculator", calculator: VENUES }]) => store.createDock(db.LOCAL_USER, { name: "Lisbon", projectId: null, panels });
  const saved = id => store.readDock(db.LOCAL_USER, id);
  const calculator = dock => dock.panels.find(({ type }) => type === "calculator");
  const guests = id => calculator(saved(id)).calculator.quantity.value;
  const assistant = (id, changes) => { const { layoutRevision } = saved(id); return store.changeDock(db.LOCAL_USER, id, { changes, layoutRevision }, "assistant").dock; };
  const state = () => ds.useDock.getState();
  /** The window has read the server's latest version. */
  const current = id => until(() => state().dock?.revision === saved(id).revision, "the window has caught up");
  /** Opens a dock without the page and passes on what the server announces. */
  async function open(t, id) {
    const close = ds.openDock(id);
    const unsubscribe = app.subscribe((now, old) => { if (now.dockRevisions !== old.dockRevisions) ds.dockChanged(now.dockRevisions[id]); });
    t.after(() => { unsubscribe(); close(); });
    await until(() => state().status === "ready", "the dock is open");
  }

  it("saves values and layout, and the last of several quick changes wins", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    await open(t, dock.id);
    for (const quantity of [19, 22, 24]) ds.setCalculator(calc, { quantity });
    assert.equal(calculator(state().dock).calculator.quantity.value, 24, "shown at once");
    ds.movePanel(calc, "right", ds.chatPanelOf(dock));
    await ds.settleDock();
    await ds.settleDock();
    assert.equal(guests(dock.id), 24);
    assert.equal(groupsOf(saved(dock.id).layout).length, 2);
    assert.equal(state().save, "saved");
  });

  it("does not save over a layout or a value that changed elsewhere, and reloading takes theirs", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    const chat = ds.chatPanelOf(dock);
    await open(t, dock.id);
    ds.movePanel(calc, "below", chat);
    assistant(dock.id, [{ op: "move", panelId: calc, side: "left", beside: chat }]);
    await current(dock.id);
    assert.equal(state().save, "conflict");
    assert.equal(state().dock.layout.direction, "column", "my arrangement is still on screen");
    const requests = sent.length;
    await ds.settleDock();
    assert.equal(sent.length, requests, "nothing is sent while the person decides");
    assert.equal(saved(dock.id).layout.direction, "row");
    ds.reloadDock();
    await until(() => state().save === "saved", "their version is shown");
    assert.equal(state().dock.layout.direction, "row");

    offline = true;
    ds.setCalculator(calc, { quantity: 30 });
    await ds.settleDock();
    assert.equal(state().save, "unsaved");
    offline = false;
    const { revision } = calculator(saved(dock.id));
    assistant(dock.id, [{ op: "set", panelId: calc, revision, quantity: 12 }]);
    await current(dock.id);
    assert.equal(state().save, "conflict");
    assert.equal(guests(dock.id), 12);
  });

  it("keeps my version in a copy and leaves the original alone", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    await open(t, dock.id);
    ds.movePanel(calc, "below", ds.chatPanelOf(dock));
    offline = true;
    ds.setCalculator(calc, { quantity: 30 });
    await ds.settleDock();
    offline = false;
    assistant(dock.id, [{ op: "move", panelId: calc, side: "left", beside: ds.chatPanelOf(dock) }]);
    await current(dock.id);
    assert.equal(state().save, "conflict");
    const copy = await ds.saveAsCopy("Lisbon copy");
    assert.ok(copy && copy !== dock.id);
    assert.deepEqual([guests(copy), saved(copy).layout.direction, saved(copy).name], [30, "column", "Lisbon copy"]);
    assert.deepEqual([guests(dock.id), saved(dock.id).layout.direction], [18, "row"]);
  });

  it("never asks about a change of tab", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    await open(t, dock.id);
    ds.showPanel(calc);
    assistant(dock.id, [{ op: "move", panelId: calc, side: "below", beside: ds.chatPanelOf(dock) }]);
    await current(dock.id);
    assert.equal(state().save, "saved");
    assert.equal(state().dock.layout.direction, "column", "the assistant's move is shown");
  });

  it("undoes the assistant's arrangement, but only while it is still the current one", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    const chat = ds.chatPanelOf(dock);
    await open(t, dock.id);
    const before = state().dock.layout;
    assistant(dock.id, [{ op: "move", panelId: calc, side: "below", beside: chat }]);
    await current(dock.id);
    assert.ok(ds.canUndo(state()));
    ds.undoLayout();
    await ds.settleDock();
    assert.ok(sameArrangement(saved(dock.id).layout, before));
    assert.ok(!ds.canUndo(state()));

    assistant(dock.id, [{ op: "move", panelId: calc, side: "right", beside: chat }]);
    await current(dock.id);
    assistant(dock.id, [{ op: "open", panel: { type: "calculator", calculator: { ...VENUES, title: "Hotel" } } }]);
    await current(dock.id);
    assert.ok(!ds.canUndo(state()), "undoing would drop the new panel");
  });

  it("tells the assistant which panel I mean, and saves first", async t => {
    const { dockFocus, linkDock } = await import("../src/lib/dock-link.ts");
    const dock = make();
    const calc = calculator(dock).id;
    await open(t, dock.id);
    t.after(linkDock({ chatId: "chat_1", focus: () => ({ dockId: dock.id, ...ds.takeUsed() }), settle: ds.settleDock }));
    ds.showPanel(calc);
    ds.setCalculator(calc, { quantity: 27 });
    assert.deepEqual(await dockFocus("chat_1"), { dockId: dock.id, panelId: calc });
    assert.equal(guests(dock.id), 27);
    assert.deepEqual(await dockFocus("chat_1"), { dockId: dock.id }, "a panel used before the last message is no hint about the next one");
    assert.equal(await dockFocus("another_chat"), undefined);
  });

  it("tries a failed save again after the dock is closed, but not once the browser is locked", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    const close = ds.openDock(dock.id);
    await until(() => state().status === "ready", "the dock is open");
    const timers = [];
    t.mock.method(window, "setTimeout", (run, ms) => timers.push({ run, ms }));
    const retries = () => timers.filter(({ ms }) => ms === 5_000);
    offline = true;
    ds.setCalculator(calc, { quantity: 21 });
    await until(() => retries().length === 1, "the save has failed");
    close();
    await until(() => retries().length === 2, "leaving the dock tried once more");
    offline = false;
    retries()[1].run();
    await until(() => guests(dock.id) === 21, "the change is saved after the dock was left");

    await open(t, dock.id);
    offline = true;
    ds.setCalculator(calc, { quantity: 30 });
    await until(() => retries().length === 3, "the save has failed again");
    app.getState().clearSensitiveState();
    offline = false;
    sent = [];
    retries()[2].run();
    await wait(30);
    assert.deepEqual(sent, []);
    assert.equal(guests(dock.id), 21);
    assert.equal(retries().length, 3);
  });

  it("forgets what was typed on a dock that was deleted while this window was away", async t => {
    const [kept, gone] = [make(), make()];
    const typed = () => Object.keys({ ...app.getState().drafts, ...app.getState().pendingModels });
    app.getState().setDraft(`dock:${kept.id}`, "kept");
    app.getState().setDraft(`dock:${gone.id}`, "gone");
    app.getState().setPendingModel(`dock:${gone.id}`, { provider: "sample", id: "small" });
    t.after(() => app.setState({ drafts: {}, pendingModels: {} }));
    store.deleteDock(db.LOCAL_USER, gone.id);
    offline = true;
    await assert.rejects(app.getState().listDocks());
    assert.ok(typed().includes(`dock:${gone.id}`), "a list that could not be read says nothing");
    offline = false;
    const listing = app.getState().listDocks();
    app.getState().setDraft("dock:made_meanwhile", "new");
    await listing;
    assert.deepEqual(typed(), [`dock:${kept.id}`, "dock:made_meanwhile"]);
  });

  // ---------- Results from the chat ----------

  /** Saved files as both sides know them. */
  function files(...items) {
    const list = items.map(item => ({ kind: "visual", chatId: "chat_1", projectId: null, createdAt: 1, ...item }));
    db.user().artifacts.push(...list);
    app.setState({ artifacts: list });
  }
  const showing = id => saved(id).panels.find(({ type }) => type === "file")?.artifactId;

  it("opens a result as a panel in its own space, once", async t => {
    files({ id: "art_chart", title: "Tasks by category" }, { id: "art_song", kind: "audio", title: "Song" });
    const dock = make([]);
    await open(t, dock.id);
    assert.ok(ds.showHere({ type: "file", artifactId: "art_chart" }));
    await until(() => showing(dock.id) === "art_chart", "the chart is saved in the dock");
    const [chat, chart] = groupsOf(saved(dock.id).layout);
    assert.deepEqual([chat.panels.length, chart.panels.length], [1, 1], "the conversation is not covered");
    await until(() => state().focused === chart.active, "the chart is in use");

    ds.showPanel(ds.chatPanelOf(dock));
    assert.ok(ds.showHere({ type: "file", artifactId: "art_chart" }));
    assert.equal(state().phonePanel, chart.active, "showing it again goes to the panel it has");
    ds.showHere({ type: "file", artifactId: "art_song" });
    await until(() => saved(dock.id).panels.length === 3, "the recording joins");
    assert.equal(groupsOf(saved(dock.id).layout).length, 3, "the second one also gets its own space");
    ds.showHere({ type: "note", path: "Lisbon.md" });
    await until(() => saved(dock.id).panels.length === 4, "the note joins");
    assert.equal(groupsOf(saved(dock.id).layout).length, 3, "after that they share");
    assert.ok(groupsOf(saved(dock.id).layout).find(({ panels }) => panels.length === 2).panels.every(id => id !== ds.chatPanelOf(dock)));
  });

  it("leaves a result beside the page when the dock can't hold it", async t => {
    files({ id: "art_chart", title: "Tasks" }, { id: "art_other", title: "Other", projectId: "project_2" });
    const dock = make(Array.from({ length: 7 }, (_, index) => ({ type: "calculator", calculator: { ...VENUES, title: `Cost ${index}` } })));
    await open(t, dock.id);
    assert.equal(ds.showHere({ type: "file", artifactId: "art_other" }), false);
    assert.equal(app.getState().toasts.length, 0);
    assert.equal(ds.showHere({ type: "file", artifactId: "art_chart" }), false);
    assert.match(app.getState().toasts[0].text, /already has 8 panels/);
    assert.equal(saved(dock.id).panels.length, 8);
  });

  it("says when the dock is deleted elsewhere", async t => {
    const dock = make();
    await open(t, dock.id);
    store.deleteDock(db.LOCAL_USER, dock.id);
    await until(() => state().status === "gone", "the page knows");
  });

  // ---------- The page ----------

  const text = () => document.body.textContent;
  const button = name => [...document.querySelectorAll("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent).trim() === name);
  /** Lets React work until the page shows something. */
  async function shown(check, what) {
    for (const end = Date.now() + 5_000; Date.now() < end;) { await act(() => wait(5)); if (check()) return; }
    assert.fail(`timed out waiting until ${what}`);
  }
  const click = async (name, done) => {
    const target = button(name);
    assert.ok(target, `no ${name} button`);
    await act(async () => { target.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
    await shown(done, `${name} has worked`);
  };

  async function page(t, path, ready) {
    const [{ createRoot }, { MemoryRouter, Route, Routes }, { Tooltip }, { DockPage }, { CanvasPage }] = await Promise.all([import("react-dom/client"),
      import("react-router"), import("radix-ui"), import("../src/features/canvas/DockPage.tsx"), import("../src/features/canvas/CanvasPage.tsx")]);
    const root = createRoot(document.querySelector("#root"));
    t.after(() => act(async () => root.unmount()));
    await act(async () => {
      root.render(el(MemoryRouter, { initialEntries: [path] }, el(Tooltip.Provider, {}, el(Routes, {},
        el(Route, { path: "canvas", element: el(CanvasPage) }), el(Route, { path: "canvas/:dockId", element: el(DockPage) })))));
    });
    await shown(ready, "the page is open");
  }

  it("shows one panel at a time on a phone and keeps each one mounted", async t => {
    const dock = make();
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    assert.ok(!document.querySelector(".dv-dockview"), "Dockview is not used on a phone");
    const tabs = () => [...document.querySelectorAll('nav[aria-label="Panels"] button')].map(item => [item.textContent, item.getAttribute("aria-current")]);
    assert.deepEqual(tabs(), [["Chat", null], ["Venue cost", "true"]]);
    const slider = document.querySelector('input[type="range"]');
    assert.equal(slider.value, "18");
    await click("Open chat", () => !button("Open chat"));
    assert.deepEqual(tabs(), [["Chat", "true"], ["Venue cost", null]]);
    assert.equal(document.querySelector('input[type="range"]'), slider, "the same element, so nothing typed or scrolled is lost");
  });

  it("announces a panel the assistant added without switching to it", async t => {
    const dock = make();
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    await act(async () => { assistant(dock.id, [{ op: "open", panel: { type: "calculator", calculator: { ...VENUES, title: "Hotel cost" } } }]); });
    await shown(() => button("Show"), "the notice appears");
    const showing = () => document.querySelector('nav[aria-label="Panels"] [aria-current]').textContent;
    assert.match(text(), /Hotel cost was added to this dock/);
    assert.equal(showing(), "Venue cost");
    await click("Show", () => showing() === "Hotel cost");
  });

  it("hides a panel added while another one fills the view", async t => {
    const dock = make();
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    await act(async () => { assistant(dock.id, [{ op: "open", panel: { type: "calculator", calculator: { ...VENUES, title: "Hotel cost" } } }]); });
    await shown(() => button("Show"), "the notice appears");
    const added = document.getElementById(`panel-${state().added}`);
    assert.equal(added.style.visibility, "hidden");
    assert.equal(added.inert, true);
  });

  /** What the first message of a dock asks of the server, with a conversation the test makes when it likes. */
  async function firstMessage(t, id, { model } = {}) {
    const { api } = await import("../src/lib/api.ts");
    const made = { title: "New chat", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    const creating = [];
    t.mock.method(api, "createChat", () => { const next = Promise.withResolvers(); creating.push(next); return next.promise; });
    const patch = t.mock.method(api, "patchChat", async (chatId, change) => ({ ...made, id: chatId, ...change }));
    const sends = [];
    const { send } = app.getState();
    t.after(() => app.setState({ send }));
    app.setState({ drafts: { [`dock:${id}`]: "For this dock" }, pendingModels: model ? { [`dock:${id}`]: model } : {}, pendingEfforts: {},
      send: async (chatId, text) => { sends.push([chatId, text, app.getState().chats.find(item => item.id === chatId)?.model ?? null]); return chatId; } });
    const answer = async chatId => {
      const chat = { ...made, id: chatId };
      db.user().chats.push(chat);
      await act(async () => { creating.at(-1).resolve(chat); await wait(20); });
    };
    const press = () => act(async () => { document.querySelector(".composer-send").dispatchEvent(new window.MouseEvent("click", { bubbles: true })); });
    return { creating, patch, sends, answer, press };
  }

  it("links a first message to the dock it was written on, also when another one is open by then", async t => {
    const [first, second] = [make([]), make([])];
    const { sends, answer, press } = await firstMessage(t, first.id);
    const [{ createRoot }, { MemoryRouter }, { Tooltip }, { PanelBody }] = await Promise.all([import("react-dom/client"), import("react-router"), import("radix-ui"),
      import("../src/features/canvas/panels.tsx")]);
    let close = ds.openDock(first.id);
    t.after(() => close());
    await until(() => state().status === "ready", "the first dock is open");
    const root = createRoot(document.querySelector("#root"));
    t.after(() => act(async () => root.unmount()));
    await act(async () => { root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(PanelBody, { id: ds.chatPanelOf(first) })))); });
    await press();
    await act(async () => { close(); close = ds.openDock(second.id); });
    await until(() => state().dock?.id === second.id, "the second dock is open");
    await answer("chat_first");
    await act(() => until(() => sends.length, "the message is sent"));
    assert.equal(saved(first.id).chatId, "chat_first");
    assert.equal(saved(second.id).chatId, null);
    assert.deepEqual(sends, [["chat_first", "For this dock", null]]);
  });

  it("sends a first message only with the model that was chosen, and uses the same conversation when it is tried again", async t => {
    const dock = make([]);
    const model = { provider: "sample", id: "small" };
    await page(t, `/canvas/${dock.id}`, () => document.querySelector(".composer-send"));
    const { creating, patch, sends, answer, press } = await firstMessage(t, dock.id, { model });
    await act(() => wait(5));
    patch.mock.mockImplementationOnce(async () => { throw new Error("That model is not available."); });
    await press();
    await answer("chat_model");
    await shown(() => app.getState().toasts.length, "the problem is shown");
    assert.deepEqual(sends, []);
    assert.equal(saved(dock.id).chatId, null);
    assert.equal(app.getState().drafts[`dock:${dock.id}`], "For this dock", "the words are still there");

    // The live connection has brought the empty conversation by now.
    await act(async () => app.setState({ chats: [db.user().chats.find(({ id }) => id === "chat_model")] }));
    await press();
    await shown(() => sends.length, "the message is sent");
    assert.equal(creating.length, 1);
    assert.deepEqual(sends, [["chat_model", "For this dock", model]], "the message goes out for the model that was chosen");
    assert.equal(saved(dock.id).chatId, "chat_model");
  });

  it("opens results and notes from the chat here, but not while Voice Mode covers the dock", async t => {
    files({ id: "art_doc", kind: "document", title: "Itinerary", markdown: "Day one: Alfama" });
    const dock = make([]);
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    app.setState({ voiceFor: "chat_1", artifactId: null });
    app.getState().openArtifact("art_doc");
    assert.equal(app.getState().artifactId, "art_doc");
    app.setState({ voiceFor: null, artifactId: null });
    await act(async () => app.getState().openArtifact("art_doc"));
    await shown(() => /Day one: Alfama/.test(text()), "the document is a panel");
    assert.equal(app.getState().artifactId, null, "nothing covers the dock");
    assert.ok(document.querySelector('[data-panel] button[aria-label="Download"]'), "it can be saved from its panel");
    await act(async () => app.getState().openNoteDrawer("Lisbon.md"));
    await shown(() => saved(dock.id).panels.some(({ type }) => type === "note"), "the note is a panel");
    assert.equal(app.getState().noteDrawerPath, null);
  });

  it("brings in a result carried over from another page, once", async t => {
    files({ id: "art_doc", kind: "document", title: "Itinerary", markdown: "Day one: Alfama" });
    const dock = make([]);
    await page(t, { pathname: `/canvas/${dock.id}`, state: { artifactId: "art_doc" } }, () => /Day one: Alfama/.test(text()));
    assert.equal(showing(dock.id), "art_doc");
    await act(async () => { await ds.changeDock([{ op: "close", panelId: saved(dock.id).panels.at(-1).id }]); });
    await act(() => wait(50));
    assert.equal(saved(dock.id).panels.length, 1, "closing it is final");
  });

  it("takes a result from an ordinary chat to that chat's dock, making one if needed", async t => {
    const [{ createRoot }, { MemoryRouter, useLocation }, { Tooltip }, { ArtifactPanel }] = await Promise.all([import("react-dom/client"), import("react-router"),
      import("radix-ui"), import("../src/features/chat/ArtifactPanel.tsx")]);
    const chat = { id: "chat_1", title: "Lisbon", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    db.user().chats.push(chat);
    files({ id: "art_doc", kind: "document", title: "Itinerary", markdown: "Day one" });
    let at;
    const Where = () => { at = useLocation(); return null; };
    const press = async () => {
      app.setState({ chats: [chat], artifactId: "art_doc" });
      const root = createRoot(document.querySelector("#root"));
      await act(async () => { root.render(el(MemoryRouter, { initialEntries: ["/chat/chat_1"] }, el(Tooltip.Provider, {}, el(ArtifactPanel)), el(Where))); });
      await click("Open in Canvas", () => at.pathname.startsWith("/canvas/"));
      await act(async () => root.unmount());
      return at;
    };
    const first = await press();
    const [made] = store.listDocks(db.LOCAL_USER);
    assert.deepEqual([made.name, made.chatId, first.pathname, first.state], ["Lisbon", "chat_1", `/canvas/${made.id}`, { artifactId: "art_doc" }]);
    assert.equal(app.getState().artifactId, null);
    assert.equal((await press()).pathname, `/canvas/${made.id}`, "the same dock the second time");
    assert.equal(store.listDocks(db.LOCAL_USER).length, 1);
    app.setState(s => ({ artifactId: "art_doc", settings: { ...s.settings, canvas: false } }));
    const root = createRoot(document.querySelector("#root"));
    t.after(() => act(async () => root.unmount()));
    await act(async () => { root.render(el(MemoryRouter, {}, el(Tooltip.Provider, {}, el(ArtifactPanel)))); });
    assert.ok(!button("Open in Canvas"), "nothing changes with Canvas off");
  });

  it("offers a dock button on results only inside a dock", async t => {
    const [{ createRoot }, { Tooltip }, { ArtifactCard }, { useDockHere }] = await Promise.all([import("react-dom/client"), import("radix-ui"),
      import("../src/features/chat/Parts.tsx"), import("../src/lib/dock-link.ts")]);
    files({ id: "art_doc", kind: "document", title: "Itinerary", markdown: "Day one" });
    const root = createRoot(document.querySelector("#root"));
    t.after(() => act(async () => { root.unmount(); useDockHere.setState({ dock: null }); }));
    const part = { type: "artifact", id: "part_1", artifactId: "art_doc", kind: "document", title: "Itinerary", subtitle: "Word document" };
    await act(async () => { root.render(el(Tooltip.Provider, {}, el(ArtifactCard, { part }))); });
    assert.match(text(), /View$/);
    const asked = [];
    await act(async () => useDockHere.setState({ dock: { files: new Map(), show: panel => { asked.push(panel); return true; } } }));
    assert.match(text(), /Add to dock$/);
    await act(async () => document.querySelector("#root button").click());
    assert.deepEqual(asked, [{ type: "file", artifactId: "art_doc" }]);
    await act(async () => useDockHere.setState({ dock: { files: new Map([["panel_1", "art_doc"]]), show: () => true } }));
    assert.match(text(), /Show$/);
  });

  it("gives a version made for a panel one line in the chat, and puts it back in that panel", async t => {
    const [{ createRoot }, { Tooltip }, { ArtifactCard }] = await Promise.all([import("react-dom/client"), import("radix-ui"), import("../src/features/chat/Parts.tsx")]);
    files({ id: "art_new", kind: "document", title: "Itinerary", markdown: "Day one: Belém" }, { id: "art_old", kind: "document", title: "Itinerary", markdown: "Day one: Alfama" });
    let dock = make([{ type: "file", artifactId: "art_old" }]);
    const { id } = dock.panels.at(-1);
    dock = store.changeDock(db.LOCAL_USER, dock.id, { changes: [{ op: "point", panelId: id, artifactId: "art_new" }] }, "assistant").dock;
    await page(t, `/canvas/${dock.id}`, () => /Day one: Belém/.test(text()));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    t.after(() => act(async () => { root.unmount(); host.remove(); }));
    const part = artifactId => ({ type: "artifact", id: `part_${artifactId}`, artifactId, kind: "document", title: "Itinerary", subtitle: "Document", panel: { dockId: dock.id, panelId: id } });
    await act(async () => { root.render(el(Tooltip.Provider, {}, el(ArtifactCard, { part: part("art_old") }), el(ArtifactCard, { part: part("art_new") }))); });
    assert.deepEqual([...host.querySelectorAll("button")].map(card => card.textContent), ["ItineraryUpdated in the dockShow this version", "ItineraryUpdated in the dockShow"]);

    await act(async () => host.querySelector("button").click());
    await shown(() => /Day one: Alfama/.test(text()), "the earlier version is back in the same panel");
    assert.deepEqual(saved(dock.id).panels.map(panel => panel.artifactId ?? panel.type), ["chat", "art_old"]);
    await click("Show what was here before", () => /Day one: Belém/.test(document.querySelector("#root").textContent));
    assert.equal(showing(dock.id), "art_new");
    app.setState({ artifacts: app.getState().artifacts.filter(({ id: file }) => file !== "art_old") });
    await shown(() => !button("Show what was here before"), "nothing to go back to once that file is deleted");
  });

  it("offers a choice when the dock changed elsewhere", async t => {
    const dock = make();
    const calc = calculator(dock).id;
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    await act(async () => {
      ds.movePanel(calc, "below", ds.chatPanelOf(dock));
      assistant(dock.id, [{ op: "move", panelId: calc, side: "left", beside: ds.chatPanelOf(dock) }]);
    });
    await shown(() => document.querySelector('[role="alert"]'), "the question appears");
    assert.match(document.querySelector('[role="alert"]').textContent, /changed somewhere else/);
    await click("Save as copy", () => document.querySelector("h1")?.textContent === "Lisbon copy");
    assert.equal(store.listDocks(db.LOCAL_USER).length, 2);
  });

  it("says which chart a reply came from when its button is pressed beside another conversation", async t => {
    const [{ validateVisualSpec }] = await Promise.all([import("../plugins/visuals/validate.ts"), import("../plugins/visuals/client.tsx")]);
    const chat = { id: "chat_1", title: "Lisbon", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" };
    db.user().chats.push(chat, { ...chat, id: "chat_2" });
    files({ id: "art_pick", chatId: "chat_2", title: "Venues", visual: validateVisualSpec({ title: "Venues", ui: { type: "RecommendationCard", props: { cardId: "venue", title: "Venues", recommendedId: "garden",
      options: [{ id: "garden", label: "Garden room", summary: "Close to the river", ctaLabel: "Book it" }] } } }) });
    const dock = store.createDock(db.LOCAL_USER, { name: "Lisbon", projectId: null, chatId: chat.id, panels: [{ type: "file", artifactId: "art_pick" }] });
    app.setState({ chats: [chat], messages: { chat_1: [] }, loaded: { chat_1: true } });
    const posted = [];
    const { fetch } = globalThis;
    t.after(() => { globalThis.fetch = fetch; });
    globalThis.fetch = async (url, init = {}) => {
      if (!String(url).includes("/messages")) return fetch(url, init);
      posted.push([new URL(url, "http://localhost").pathname, JSON.parse(init.body)]);
      return Response.json({ ok: true });
    };
    await page(t, `/canvas/${dock.id}`, () => button("Book it"));
    await click("Book it", () => posted.length);
    const [[path, { text: reply, card }]] = posted;
    assert.deepEqual([path, card], ["/api/chats/chat_1/messages", "art_pick"]);
    assert.match(reply, /Garden room/);
  });

  it("asks for a review from any panel, only for this dock's conversation", async t => {
    const chat = { id: "chat_1", title: "Lisbon", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: true, waiting: null, preview: "" };
    db.user().chats.push(chat);
    const dock = store.createDock(db.LOCAL_USER, { name: "Lisbon", projectId: null, chatId: chat.id, panels: [{ type: "calculator", calculator: VENUES }] });
    app.setState({ chats: [chat], messages: { chat_1: [] }, loaded: { chat_1: true } });
    await page(t, `/canvas/${dock.id}`, () => document.querySelector("h1"));
    assert.ok(button("Stop") && button("Open chat"));
    await act(async () => { app.setState({ chats: [{ ...chat, id: "chat_2", waiting: "approval" }, chat] }); });
    assert.ok(!button("Review"), "another conversation's review does not show here");
    await act(async () => { app.setState({ chats: [{ ...chat, waiting: "approval" }] }); });
    assert.ok(button("Review"));
    assert.match(text(), /Review needed/);
  });

  it("is off until someone turns it on", async () => {
    const { createFreshSensitiveState } = await import("../src/lib/storeDefaults.ts");
    assert.notEqual(createFreshSensitiveState().settings.canvas, true);
  });

  it("lists docks, and explains itself when Canvas is off", async t => {
    make();
    await page(t, "/canvas", () => document.querySelector("h2")?.textContent === "Lisbon");
    await act(async () => { app.setState(s => ({ settings: { ...s.settings, canvas: false } })); });
    assert.match(text(), /Canvas is off/);
    const listed = () => [...document.querySelectorAll("h2")].some(item => item.textContent === "Lisbon");
    assert.ok(!listed());

    // Turned on here a moment before the runtime has saved it.
    db.user().settings.canvas = false;
    await act(async () => { app.setState(s => ({ settings: { ...s.settings, canvas: true } })); });
    await shown(() => /could not be loaded/.test(text()), "the runtime has refused the list");
    db.user().settings.canvas = true;
    await act(async () => { app.setState(s => ({ settings: { ...s.settings } })); });
    await shown(listed, "the docks are listed");
    assert.doesNotMatch(text(), /could not be loaded/);
  });

  it("goes to a dock the assistant opens only in the window that asked, while it is free", async t => {
    const [{ createRoot }, { MemoryRouter, useLocation }, { useOpenedDock }, { askedHere }] = await Promise.all([import("react-dom/client"), import("react-router"),
      import("../src/features/canvas/opened-dock.ts"), import("../src/lib/dock-link.ts")]);
    const run = async (expected, { asked = true, draft = "", at = "/chat/chat_1" } = {}) => {
      window.history.replaceState(null, "", at);
      askedHere.clear();
      if (asked) askedHere.add("chat_1");
      app.setState({ drafts: draft ? { chat_1: draft } : {} });
      store.removeAllDocks();
      db.resetUser(db.LOCAL_USER).settings.canvas = true;
      db.user().chats = [{ id: "chat_1", title: "Lisbon", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" }];
      const dock = store.createDock(db.LOCAL_USER, { name: "Lisbon", projectId: null, chatId: "chat_1" });
      const reply = parts => [{ id: "m1", role: "assistant", status: "streaming", parts }];
      let path;
      const Probe = ({ messages }) => { path = useLocation().pathname; useOpenedDock("chat_1", messages, true, false); return null; };
      const root = createRoot(document.querySelector("#root"));
      const show = messages => act(async () => { root.render(el(MemoryRouter, { initialEntries: [at] }, el(Probe, { messages }))); });
      await show(reply([]));
      await show(reply([{ type: "activity", status: "done", dockId: dock.id }]));
      const there = () => path === `/canvas/${dock.id}`;
      if (expected) await shown(there, "the dock opens");
      else await act(() => wait(150));
      await act(async () => root.unmount());
      assert.equal(there(), expected, JSON.stringify({ asked, draft, at }));
    };
    t.after(() => window.history.replaceState(null, "", "/"));
    await run(true);
    await run(false, { asked: false });
    await run(false, { draft: "still typing" });
    await run(false, { at: "/notes" });
  });
});
