// Notifications in the phone's script: what it shows, and where a press goes. How a message is sealed is in web-push.test.ts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../public/phone-worker.js", import.meta.url), "utf8");
const ORIGIN = "https://my-mac.tail1234.ts.net:8788";

function worker(windows = []) {
  const listeners = {}, shown = [], opened = [];
  const self = {
    location: new URL(`${ORIGIN}/phone-worker.js`), addEventListener: (type, run) => { listeners[type] = run; },
    registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    clients: { matchAll: async ({ includeUncontrolled }) => includeUncontrolled ? windows : [], openWindow: async url => { opened.push(url); } },
  };
  vm.runInNewContext(source, { self, URL });
  const run = async (type, event) => { let work; listeners[type]({ ...event, waitUntil: given => { work = given; } }); await work; };
  return {
    shown, opened,
    push: data => run("push", { data: data === undefined ? null : { json: () => JSON.parse(data) } }),
    press: async data => { let closed = false; await run("notificationclick", { notification: { data, close: () => { closed = true; } } }); assert.ok(closed); },
  };
}
const page = (more = {}) => {
  const heard = [], client = { visibilityState: "hidden", focused: false, postMessage: message => heard.push(message), focus: async () => client, ...more };
  return Object.assign(client, { heard });
};
const plain = value => JSON.parse(JSON.stringify(value));

describe("a message from the push service", () => {
  it("shows what it says, once for each thing that waits, with pictures that exist", async () => {
    const { push, shown } = worker();
    await push(JSON.stringify({ title: "Unswitch", body: "Something needs your approval.", path: "/chat/c1", base: "/app/start", tag: "approval:/chat/c1" }));
    assert.deepEqual(plain(shown), [{
      title: "Unswitch", body: "Something needs your approval.", icon: "/app-icons/start-full.png", badge: "/app-icons/badge.png",
      data: { path: "/chat/c1", base: "/app/start" }, tag: "approval:/chat/c1", renotify: true,
    }]);
    for (const picture of [shown[0].icon, shown[0].badge]) assert.ok(existsSync(new URL(`../public${picture}`, import.meta.url)), picture);
  });

  it("shows something even when it can't be read, because browsers take the permission away otherwise", async () => {
    const { push, shown } = worker();
    await push();
    await push("not json");
    assert.deepEqual(shown.map(({ title }) => title), ["Unswitch", "Unswitch"]);
    assert.ok(shown.every(({ renotify, tag }) => !renotify && !tag), "renotify without a tag is an error");
  });
});

describe("a press on a notification", () => {
  it("takes the window in front to the page, and opens none", async () => {
    const back = page(), front = page({ visibilityState: "visible" }), { press, opened } = worker([back, front]);
    await press({ path: "/chat/c1", base: "" });
    assert.deepEqual(plain(front.heard), [{ type: "unswitch.open", path: "/chat/c1" }]);
    assert.deepEqual([back.heard, opened], [[], []]);
  });

  it("opens the app where it was turned on when there is no window, or none that comes to the front", async () => {
    const without = worker(), refusing = worker([page({ focus: async () => { throw new Error("InvalidAccessError"); } })]);
    for (const { press, opened } of [without, refusing]) {
      await press({ path: "/chat/c1", base: "/app/start" });
      assert.deepEqual(opened, [`${ORIGIN}/app/start/chat/c1`]);
    }
    await without.press(null);
    assert.equal(without.opened[1], `${ORIGIN}/`);
  });
});
