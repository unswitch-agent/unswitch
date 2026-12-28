// Pinning a view as an app from its tab, the window that opens on it, and the way back to it.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { act } from "react";
import { ApiError } from "../src/lib/api.ts";
import { $, api, app, builtIn, main, named, open, openStart, press, until, visit, wait, window } from "./helpers/app-ui.mjs";

const APPLE = "AppleWebKit/605.1.15 (KHTML, like Gecko)", CHROMIUM = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const CHROME = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROMIUM}`, IPHONE = `Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) ${APPLE} Version/26.1 Mobile/15E148 Safari/604.1`;
const ANDROID = `Mozilla/5.0 (Linux; Android 16; Pixel 10) ${CHROMIUM.replace("Safari", "Mobile Safari")}`;
const SAFARI = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${APPLE} Version/26.1 Safari/605.1.15`;
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0";
const TILE = { id: "tile_0123456789abcdef", title: "Garden costs", content: { type: "list", items: [] }, createdAt: 0, updatedAt: 0, updatedBy: "person", revision: 1 };

const dialog = () => $('[role="dialog"]');
const steps = () => [...document.querySelectorAll(".pin-steps li")].map(step => step.textContent);
const links = () => ["manifest", "apple-touch-icon"].map(rel => $(`link[rel="${rel}"]`)?.getAttribute("href") ?? null);
const bar = () => $(".pinned-bar");
/** What the browser would install from the page as it is: its address, name and picture. */
const appOfPage = () => {
  const [manifest, picture] = links(), url = manifest && new URL(manifest, "http://localhost");
  return url && [url.pathname.replace("manifest.webmanifest", ""), url.searchParams.get("name"), picture];
};
let copied;

function onDevice(t, userAgent, { asks = false, address = "http://localhost/" } = {}) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent, maxTouchPoints: 0, language: "en", languages: ["en"], onLine: true, clipboard: { writeText: async text => { copied = text; } } } });
  if (asks) window.onbeforeinstallprompt = null;
  visit(address);
  window.history.replaceState({ idx: 0 }, "", address);
  t.after(() => { visit("http://localhost/"); Object.defineProperty(globalThis, "navigator", before); delete window.onbeforeinstallprompt; window.history.replaceState(null, "", "/"); });
}
/** What Chrome does once a page says which app it is. */
const offer = (outcome, asked = []) => act(async () => {
  const event = new window.Event("beforeinstallprompt", { cancelable: true });
  event.prompt = async () => { asked.push(outcome); if (outcome === "refused") throw new Error("Must be handling a user gesture"); return { outcome }; };
  window.dispatchEvent(event);
});

const type = (input, text) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, text);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
});

beforeEach(() => { copied = undefined; });

describe("pinning a tab", () => {
  it("asks Chrome to install the open tab, and shows the address that is pinned until it is closed", async t => {
    onDevice(t, CHROME, { asks: true, address: "http://localhost/calendar?day=2" });
    await open(t, { path: "/calendar" });
    await until(() => named("Pin Calendar as an app"), "the tab can be pinned");
    await press("Pin Calendar as an app");
    await until(dialog, "the steps are open");
    assert.match(dialog().textContent, /Asking your browser/);
    assert.equal(window.location.pathname, "/app/calendar/");
    assert.deepEqual(links(), ["/app/calendar/manifest.webmanifest?name=Calendar&icon=calendar", "/app-icons/calendar-full.png"]);
    assert.deepEqual(window.history.state, { idx: 0 }, "the router keeps its place");
    const asked = [];
    await offer("accepted", asked);
    assert.deepEqual(steps(), ["Install Calendar", "To keep it in the Dock, Control-click its icon there and choose Options > Keep in Dock."]);
    await press("Install Calendar");
    await until(() => /Calendar is installed/.test(dialog().textContent), "it is installed");
    assert.deepEqual(asked, ["accepted"]);
    await press("Done");
    await until(() => !dialog(), "the steps are closed");
    assert.equal(window.location.pathname + window.location.search, "/calendar?day=2");
    assert.deepEqual(appOfPage(), ["/app/calendar/", "Calendar", "/app-icons/calendar-full.png"], "the page still says which app it is");
    assert.equal(document.querySelectorAll('link[rel="manifest"]').length, 1);
  });

  it("gives the browser's own steps when it is not asked, or the person says no", async t => {
    onDevice(t, CHROME, { asks: true });
    await openStart(t);
    await press("Pin Unswitch as an app");
    await until(dialog, "the steps are open");
    await offer("dismissed");
    await press("Install Unswitch");
    await until(() => steps().length, "the steps show");
    assert.match(steps()[0], /Install page as app/);
    await offer("refused");
    await press("Install Unswitch");
    await until(() => app.getState().toasts.length, "it says why nothing happened");
    assert.match(app.getState().toasts[0].text ?? JSON.stringify(app.getState().toasts[0]), /press the button yourself/);
    assert.ok(named("Install Unswitch"), "the button is still there to press");
  });

  it("stops waiting for a browser that has nothing to offer", async t => {
    onDevice(t, CHROME, { asks: true });
    await openStart(t);
    await press("Pin Unswitch as an app");
    await until(dialog, "the steps are open");
    await act(async () => wait(1_600));
    assert.match(steps()[0], /Install page as app/);
  });

  it("says how on an iPhone, and makes the link that signs the new app in", async t => {
    onDevice(t, IPHONE, { address: "https://my-mac.tail1234.ts.net/inbox" });
    t.mock.method(api, "createPairingLink", async () => ({ url: "https://my-mac.tail1234.ts.net/#k=0", expiresInSeconds: 60 }));
    await open(t, { path: "/inbox" });
    await until(() => named("Pin Inbox as an app"), "the tab can be pinned");
    await press("Pin Inbox as an app");
    await until(() => steps().length, "the steps show");
    assert.match(steps()[0], /Add to Home Screen/);
    assert.match(steps()[1], /starts signed out/);
    await press("Make a sign-in link");
    await until(() => named("Copy", dialog()), "the link is there");
    assert.ok(named("Copy", dialog()).closest("[data-hands]"), "voice can't touch a sign-in link");
    await press("Copy", dialog());
    await until(() => copied, "the link is copied");
    assert.equal(copied, "https://my-mac.tail1234.ts.net/#k=0");
  });

  it("says on Android what to do about an old app that is in the way", async t => {
    onDevice(t, ANDROID, { asks: true, address: "https://my-mac.tail1234.ts.net/calendar" });
    await open(t, { path: "/calendar", pinning: "tile_calendar" });
    await until(dialog, "the steps are open");
    await act(async () => wait(1_600));
    assert.equal(steps().length, 2);
    assert.match(steps()[0], /Add to Home screen/);
    assert.match(steps()[1], /already installed, uninstall the old Unswitch app/);
    await offer("accepted");
    assert.deepEqual(steps(), ["Install Calendar"], "nothing is in the way when the browser offers it");
  });

  it("sends Safari's app on the computer itself to the computer's own dialog", async t => {
    onDevice(t, SAFARI);
    await openStart(t);
    await press("Pin Unswitch as an app");
    await until(() => steps().length, "the steps show");
    assert.match(steps()[0], /Add to Dock/);
    assert.match(steps()[1], /choose Pair this browser/);
    assert.ok(!named("Make a sign-in link"));
  });

  it("gives the address to another browser when this one can't", async t => {
    onDevice(t, FIREFOX);
    await openStart(t);
    await press("Pin Unswitch as an app");
    await until(() => steps().length, "the steps show");
    assert.equal(steps().length, 1);
    await press("Copy", dialog());
    await until(() => copied, "the address is copied");
    assert.equal(copied, "http://localhost/app/start/");
  });

  it("works for a page that is not a tab, from the menu and from the search", async t => {
    onDevice(t, CHROME);
    await open(t, { path: "/files" });
    await until(() => named("Pin Files as an app"), "the open page's row has the pin");
    assert.ok(named("Pin Files as an app").closest(".menu-row").querySelector('a[href="/files"]'));
    await act(async () => app.setState({ paletteOpen: true }));
    const choice = () => [...document.querySelectorAll('[role="option"]')].find(node => node.textContent === "Pin Files as an app");
    await until(() => $('[role="combobox"]'), "the search is open");
    await type($('[role="combobox"]'), "pin");
    await until(choice, "the search has it");
    await act(async () => choice().click());
    await until(() => dialog() && /Pin Files/.test(dialog().textContent), "the steps are open");
  });

  it("works for a saved tile, by its own name and kind", async t => {
    onDevice(t, CHROME);
    await open(t, { path: `/tile/${TILE.id}`, tiles: [...app.getState().tiles, TILE], pinning: TILE.id });
    await until(dialog, "the steps are open");
    assert.equal(links()[0], `/app/${TILE.id}/manifest.webmanifest?name=Garden+costs&icon=list`);
  });
});

describe("a page the browser's own menu pins", () => {
  const START = ["/app/start/", "Unswitch", "/app-icons/start-full.png"];
  const is = async (expected, what) => {
    await until(() => JSON.stringify(appOfPage()) === JSON.stringify(expected), `${what} says that it is ${expected[1]}, not ${JSON.stringify(appOfPage())}`);
    assert.equal(document.querySelectorAll('link[rel="manifest"]').length, 1, "browsers read only the first");
  };

  for (const [path, ...expected] of [
    ["/calendar", "/app/calendar/", "Calendar", "/app-icons/calendar-full.png"],
    ["/inbox", "/app/inbox/", "Inbox", "/app-icons/inbox-full.png"],
    ["/files", "/app/files/", "Files", "/app-icons/files-full.png"],
    [`/tile/${TILE.id}`, `/app/${TILE.id}/`, "Garden costs", "/app-icons/list-full.png"],
    ["/start", ...START],
    ["/chat/c1", ...START],
    ["/settings", ...START],
  ]) it(`is ${expected[1]} at ${path.replace(TILE.id, "…")}`, async t => {
    await open(t, { path, tiles: [...builtIn, TILE] });
    await is(expected, path);
  });

  it("changes with the page that is open", async t => {
    await open(t, { path: "/calendar" });
    await is(["/app/calendar/", "Calendar", "/app-icons/calendar-full.png"], "the first page");
    await act(async () => $('.menu-row a[href="/files"]').click());
    await is(["/app/files/", "Files", "/app-icons/files-full.png"], "the next one");
  });

  it("is all of Unswitch before this device is signed in", async t => {
    await open(t, { status: "locked" });
    await is(START, "the locked screen");
  });

  it("keeps the browser's offer off the page until someone presses the pin", async t => {
    onDevice(t, ANDROID, { asks: true });
    await open(t, { path: "/calendar" });
    await until(appOfPage, "the page says which app it is");
    const event = new window.Event("beforeinstallprompt", { cancelable: true });
    window.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    assert.ok(!dialog());
  });
});

describe("a pinned window", () => {
  it("opens on its view, without the other tabs", async t => {
    await open(t, { path: "/app/tasks/", base: "/app/tasks" });
    await until(() => $("#main .page-title"), "Tasks is open");
    assert.match($("#main .page-title").textContent, /Tasks/);
    assert.ok(!$(".pivot-view") && !bar());
    assert.deepEqual(links(), ["/app/tasks/manifest.webmanifest?name=Tasks&icon=tasks", "/app-icons/tasks-full.png"]);
    assert.ok(!named("Pin Tasks as an app"), "it already is one");
  });

  it("goes anywhere in the app, and has a way back", async t => {
    await open(t, { path: "/app/tasks/start", base: "/app/tasks" });
    await until(() => $(".start") && bar(), "Start is open with the way back");
    assert.ok($(".pivot-view"), "every other page has the tabs");
    assert.equal(named("Back to Tasks").getAttribute("href"), "/app/tasks/tasks");
    assert.equal($('.menu-row a[href="/app/tasks/files"]')?.textContent, "Files", "links stay in the window");
    await press("Back to Tasks");
    await until(() => !bar(), "the view is open again");
    assert.match(main(), /Tasks/);
  });

  it("is all of the app when Start was pinned", async t => {
    await open(t, { path: "/app/start/", base: "/app/start" });
    await until(() => $(".start"), "Start is open");
    assert.ok($(".pivot-view") && !bar());
    assert.ok(!named("Pin Unswitch as an app"));
    await press("Calendar", $(".pivot-names"));
    await until(() => named("Pin Calendar as an app"), "another view can be pinned from it");
    assert.ok(!bar(), "its tabs are the way back");
  });

  it("still works after its tile was deleted", async t => {
    await open(t, { path: `/app/${TILE.id}/start`, base: `/app/${TILE.id}` });
    await until(() => $(".start"), "Start is open");
    assert.ok(!bar(), "there is nothing to go back to");
  });
});

describe("an app that is not signed in", () => {
  const key = "a".repeat(64);
  const field = () => $("#sign-in-link");
  it("asks for no link on the computer itself, where the computer's own dialog signs it in", async t => {
    await open(t, { status: "locked" });
    await until(() => named("Pair this browser"), "the locked screen shows");
    assert.ok(!field());
  });

  it("takes a pasted link on another device, and says when it isn't one", async t => {
    onDevice(t, IPHONE, { address: "https://my-mac.tail1234.ts.net/app/notes/" });
    const used = [];
    let started = 0;
    t.mock.method(api, "openSession", async k => { used.push(k); if (used.length === 1) throw new ApiError("That link has expired.", 401); return { ok: true }; });
    await open(t, { status: "locked", base: "/app/notes", path: "/app/notes/", init: async () => { started++; } });
    await until(field, "there is a place for the link");
    assert.ok(!named("Pair this browser"));
    await type(field(), "https://example.test/");
    await press("Sign in");
    await until(() => /not a sign-in link/.test(document.body.textContent), "it says so");
    assert.deepEqual(used, []);
    const before = started;
    await type(field(), ` https://my-mac.tail1234.ts.net/#k=${key}\n`);
    await press("Sign in");
    await until(() => /That link has expired/.test(document.body.textContent), "it says what was wrong");
    assert.equal(started, before);
    await press("Sign in");
    await until(() => started > before, "the app starts");
    assert.deepEqual(used, [key, key]);
  });
});
