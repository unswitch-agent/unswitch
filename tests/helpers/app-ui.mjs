// The real app in a pretend browser, with its settings and setup progress saved by the real routes. Everything else it asks the server for is missing.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, before } from "node:test";
import { Hono } from "hono";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";
import { startTestBroker } from "./broker-harness.ts";

// Styles are the browser's business.
registerHooks({ load: (url, context, next) => url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context) });

const page = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
export const { window } = page;
/** Opens the page on another device, which reaches the app by another address. */
export const visit = url => page.reconfigure({ url });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.HTMLElement.prototype.scrollTo ??= () => {};
window.HTMLElement.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent;
for (const key of ["window", "document", "EventTarget", "Element", "DocumentFragment", "HTMLElement", "HTMLButtonElement", "HTMLDivElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLAnchorElement",
  "HTMLTextAreaElement", "DOMParser", "XMLSerializer", "Text", "Range", "Selection", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "MouseEvent", "KeyboardEvent", "PointerEvent", "DOMRect", "getComputedStyle",
  "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export const now = Date.now();
const item = { projectId: null, chatId: "c9", sources: [], createdAt: now, updatedAt: now, read: false, status: "open", detail: "" };
const goal = { projectId: null, steps: ["a", "b"], completedSteps: 1, status: "working", createdAt: now, updatedAt: now, progress: "" };
export const view = {
  summary: { enabled: true, paused: false, unread: 1, needsYou: 1, running: false, revision: 3 },
  settings: { enabled: true, paused: false, accounts: [], projectIds: [], notes: false, memory: false, days: [1], briefTime: "08:00", startTime: "08:00", endTime: "18:00", intervalMinutes: 120, reminderMinutes: 15, notifications: false, model: null },
  items: [{ ...item, id: "b", kind: "brief", title: "Two venues replied", detail: "Garden room is free on Friday." }, { ...item, id: "d", kind: "decision", title: "Pick a venue" }],
  goals: [{ ...goal, id: "g", objective: "Compare venues" }], runs: [],
  jobs: { definitions: [{ jobId: "j", title: "Weekly update", origin: "chat" }], occurrences: [{ jobId: "j", runId: "r", state: "running", createdAt: now }], reviews: [], effects: [],
    summary: { needsYou: 0, working: 1, waiting: 0, ready: 0, completed: 0, uncertain: 0, pendingReviews: 0, revision: 1 } },
};
export const chat = { projectId: null, model: null, createdAt: now, updatedAt: now, pinned: false, running: false, preview: "" };
export const waitingChats = [{ ...chat, id: "c1", title: "Send the invoice", waiting: "approval" }, { ...chat, id: "c2", title: "Garden ideas", waiting: null }];

const empty = (id, content) => ({ id, title: "", content, createdAt: 0, updatedAt: 0, updatedBy: "person", revision: 0 });
export const builtIn = [empty("tile_calendar", { type: "calendar", events: [] }), empty("tile_tasks", { type: "tasks", items: [] }), empty("tile_inbox", { type: "inbox", messages: [] })];

export let db, app, api, applyServerEvent;
let broker, routes, App, Tooltip, MemoryRouter, createRoot;
before(async () => {
  broker = startTestBroker();
  db = await import("../../server/store/db.ts");
  routes = new Hono().route("/api", (await import("../../server/routes/settings.ts")).settingsRoutes);
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url, "http://localhost");
    return ["/api/settings", "/api/settings/experimental", "/api/setup"].includes(pathname) ? routes.request(pathname, { method: init.method, headers: { "content-type": "application/json" }, body: init.body }) : Response.json({ error: "Not part of this test" }, { status: 404 });
  };
  ({ Tooltip } = await import("radix-ui"));
  ({ MemoryRouter } = await import("react-router"));
  ({ createRoot } = await import("react-dom/client"));
  ({ api } = await import("../../src/lib/api.ts"));
  ({ useApp: app } = await import("../../src/lib/store.ts"));
  ({ applyServerEvent } = await import("../../src/lib/events.ts"));
  ({ App } = await import("../../src/app/App.tsx"));
  // Loaded after startup in the app. Loading them here keeps the first test from waiting.
  await Promise.all([import("../../src/features/start/StartPage.tsx"), import("../../src/app/CommandPalette.tsx")]);
});
after(() => { broker.close(); window.close(); });

export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, what) {
  for (const end = Date.now() + 5_000; Date.now() < end;) { if (check()) return; await act(async () => wait(5)); }
  assert.fail(`timed out waiting until ${what}`);
}
export const $ = query => document.querySelector(query);
export const main = () => $("#main").textContent;
export const named = (name, root = document) => [...root.querySelectorAll("button, a")].find(node => (node.getAttribute("aria-label") ?? node.textContent).trim() === name);
export const press = async (name, root) => { const node = named(name, root); assert.ok(node, `Missing ${name}`); await act(async () => { node.focus(); node.click(); }); };

/** `base` is the address of a window that was pinned as one view. See shared/pins.ts. */
export async function open(t, { path = "/", base = "/", settings, today = view, ...state } = {}) {
  const saved = db.resetUser(db.LOCAL_USER).settings;
  Object.assign(saved, { locale: "en", ...settings });
  const previous = app.getState();
  t.mock.method(api, "today", typeof today === "function" ? today : async () => today);
  app.setState({
    init: async () => {}, status: "ready", runtime: { version: "test" }, setup: { ...previous.setup, completed: true }, settings: { ...previous.settings, ...saved },
    chats: waitingChats, tiles: builtIn, artifacts: [], projects: [], schedules: [], connections: [], plugins: [], providers: [], toasts: [], paletteOpen: false, pinning: null, navDocked: true,
    today: view.summary, jobs: view.jobs.summary, pendingPermission: null, ...state,
  });
  const root = createRoot($("#root"));
  t.after(async () => { await act(async () => root.unmount()); app.setState(previous, true); });
  await act(async () => root.render(el(Tooltip.Provider, null, el(MemoryRouter, { basename: base, initialEntries: [path] }, el(App)))));
}
export const openStart = async (t, options) => { await open(t, options); await until(() => $(".start"), "Start is open"); };
