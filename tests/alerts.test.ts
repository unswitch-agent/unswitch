// Notifications: when one is raised, who shows it, and what the Mac app may be told.
import "./setup-env.mjs";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import type { AlertsHere, AppAlert } from "../shared/alerts.ts";
import type { ServerEvent } from "../shared/types.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";
import type { PairedTestBrowser } from "./helpers/signed-request.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-alerts-"));
process.env.UNSWITCH_DATA_DIR = dataDir;
const { startTestBroker } = await import("./helpers/broker-harness.ts");
const { pairTestBrowser } = await import("./helpers/signed-request.ts");
const gate = await import("../server/security/gate.ts");
const { alertLauncherRoutes, alertRoutes } = await import("../server/routes/alerts.ts");
const { sessionRoutes } = await import("../server/routes/session.ts");
const { alertHeld, alertSeen, awaitNativeOrders, nativeAlerts, orderNative, raiseAlert } = await import("../server/alerts/index.ts");
const { LOCAL_USER, subscribe, user } = await import("../server/store/db.ts");
const { emptyToday } = await import("../server/today/store.ts");

const heard: Extract<ServerEvent, { type: "alert" | "alert.open" }>[] = [];
const stop = subscribe(LOCAL_USER, event => { if (event.type === "alert" || event.type === "alert.open") heard.push(event); });
const never = new AbortController().signal;
let count = 0;
const chat = () => `/chat/chat_${++count}`;

beforeEach(() => {
  heard.length = 0;
  const state = user(LOCAL_USER);
  delete state.settings.alerts;
  delete state.settings.alertReplies;
  delete state.today;
});
after(() => { stop(); fs.rmSync(dataDir, { recursive: true, force: true }); });

describe("raising a notification", () => {
  it("says that something waits, once, and never what", () => {
    const where = chat();
    raiseAlert(LOCAL_USER, "approval", where);
    raiseAlert(LOCAL_USER, "approval", where);
    assert.equal(heard.length, 1);
    const [event] = heard;
    assert.ok(event?.type === "alert" && !event.native, "without the Mac app, a browser shows it");
    assert.deepEqual({ title: event.alert.title, body: event.alert.body, path: event.alert.path }, { title: "Unswitch", body: "Something needs your approval.", path: where });
  });

  it("follows the settings and the quiet hours", () => {
    const { settings } = user(LOCAL_USER);
    raiseAlert(LOCAL_USER, "reply", chat());
    assert.equal(heard.length, 0, "finished replies are opt-in");
    settings.alertReplies = true;
    raiseAlert(LOCAL_USER, "reply", chat());
    assert.equal(heard.length, 1);
    settings.alerts = false;
    raiseAlert(LOCAL_USER, "reply", chat());
    raiseAlert(LOCAL_USER, "approval", chat());
    assert.equal(heard.length, 1);
    settings.alerts = true;
    const today = emptyToday();
    today.settings.quietHours = { enabled: true, start: "22:00", end: "07:00" };
    user(LOCAL_USER).today = today;
    raiseAlert(LOCAL_USER, "approval", chat(), new Date(2030, 0, 1, 23).getTime());
    assert.equal(heard.length, 1);
    raiseAlert(LOCAL_USER, "approval", chat(), new Date(2030, 0, 1, 12).getTime());
    assert.equal(heard.length, 2);
  });

  it("opens no other page", () => {
    for (const bad of ["/", "/api/export", "//example.com", "/chat/a/b", "/chat/a?x=1"]) raiseAlert(LOCAL_USER, "approval", bad);
    assert.equal(heard.length, 0);
  });
});

describe("the Mac app", () => {
  it("gets what is raised while it waits, unless a window already shows it", async () => {
    const waits = awaitNativeOrders("on", never, 4_000);
    assert.equal(nativeAlerts(), "on");
    const seen = chat(), shown = chat();
    raiseAlert(LOCAL_USER, "approval", seen);
    raiseAlert(LOCAL_USER, "approval", shown);
    assert.ok(heard.every(event => event.type === "alert" && event.native));
    const first = heard[0];
    assert.ok(first?.type === "alert");
    alertSeen(first.alert.id);
    assert.deepEqual((await waits).alerts.map(alert => alert.path), [shown]);
  });

  it("stays quiet while Unswitch is in front on that Mac, and not because of another device", async () => {
    const waits = awaitNativeOrders("on", never, 4_000);
    const here = chat(), onPhone = chat(), nowhere = chat();
    // Raised at the same moment, so the Mac app gets them in one answer.
    const now = Date.now();
    for (const where of [here, onPhone, nowhere]) raiseAlert(LOCAL_USER, "approval", where, now);
    const id = (where: string) => heard.flatMap(event => event.type === "alert" && event.alert.path === where ? [event.alert.id] : [])[0] ?? "";
    alertHeld(id(here), { mac: true, session: "one" });
    alertHeld(id(onPhone), { mac: false, session: "two" });
    assert.deepEqual((await waits).alerts.map(alert => alert.path), [onPhone, nowhere]);
  });

  it("shows the next one again once nobody says that Unswitch is in front", async () => {
    const first = awaitNativeOrders("on", never, 2_000);
    raiseAlert(LOCAL_USER, "approval", chat());
    assert.ok(heard[0]?.type === "alert");
    alertHeld(heard[0].alert.id, { mac: true });
    assert.deepEqual((await first).alerts, []);
    const waits = awaitNativeOrders("on", never, 4_000), later = chat();
    raiseAlert(LOCAL_USER, "approval", later);
    assert.deepEqual((await waits).alerts.map(alert => alert.path), [later]);
  });

  it("leaves it to the browser while macOS does not allow it, or once it is gone", async () => {
    await awaitNativeOrders("off", never, 1);
    raiseAlert(LOCAL_USER, "approval", chat());
    assert.ok(heard[0]?.type === "alert" && !heard[0].native);
    assert.equal(nativeAlerts(Date.now() + 60_000), "none");
  });

  it("counts as unable when macOS refuses to ask, so it is not asked again", async () => {
    await awaitNativeOrders("none", never, 1);
    assert.equal(nativeAlerts(), "none");
    assert.equal(orderNative("ask"), false);
    raiseAlert(LOCAL_USER, "approval", chat());
    assert.ok(heard[0]?.type === "alert" && !heard[0].native);
  });
});

describe("the line to the Mac app", () => {
  const secret = randomBytes(32).toString("hex"), origin = `http://127.0.0.1:${gate.PORT}`, host = new URL(origin).host;
  const sign = (text: string) => createHmac("sha256", secret).update(text).digest("hex");
  const app = new Hono();
  let harness: TestBrokerHarness, page: PairedTestBrowser;

  before(async () => {
    harness = startTestBroker({ dataDir, launcherSecret: secret });
    app.use("/api/*", gate.sameOriginOnly);
    app.use("/api/*", gate.sessionOnly);
    app.route("/api", sessionRoutes).route("/api", alertRoutes);
    app.use("/internal/*", gate.noBrowsers);
    app.route("/internal", alertLauncherRoutes);
    page = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  });
  after(() => harness.close());

  const launcher = async (body: object, change: Record<string, unknown> = {}) => {
    const nonce = Date.now().toString(16).padStart(12, "0") + randomBytes(24).toString("hex"), text = JSON.stringify(body);
    const res = await app.request(`${origin}/internal/launcher-alerts`, {
      method: "POST", headers: { host, "content-type": "application/json" },
      body: JSON.stringify({ nonce, proof: sign(`alerts:${nonce}:${text}`), body: text, ...change }),
    });
    if (res.status !== 200) return { status: res.status, orders: undefined };
    const { answer, proof } = await res.json() as { answer: string; proof: string };
    assert.equal(proof, sign(`alerts-ok:${nonce}:${answer}`), "the launcher can tell that the answer comes from the app it started");
    return { status: 200, orders: JSON.parse(answer) as { alerts: Omit<AppAlert, "kind">[]; ask: boolean; settings: boolean } };
  };

  it("believes only the launcher", async () => {
    assert.equal((await launcher({ state: "on" }, { proof: "0".repeat(64) })).status, 401);
    assert.equal((await launcher({ state: "on" }, { body: '{"state":"off"}' })).status, 401);
    assert.equal((await launcher({ state: "maybe" })).status, 400);
    assert.equal((await launcher({ state: "none", opened: "/today" })).status, 200);
    const forged = await harness.client.call<{ ok: boolean }>("alerts.answer", { nonce: "a".repeat(60), orders: {} });
    assert.equal(forged.ok, false, "nothing is signed without a message that was checked");
  });

  it("carries the test and the wish to be asked from Settings", async () => {
    const waits = launcher({ state: "ask" });
    await until(() => nativeAlerts() === "ask");
    const native = async () => (await (await page.request("/api/alerts")).json() as AlertsHere).native;
    assert.equal(await native(), "ask");
    assert.deepEqual(await (await page.request("/api/alerts/ask", { method: "POST" })).json(), { ok: true });
    assert.deepEqual((await waits).orders, { alerts: [], ask: true, settings: false });
    await launcher({ state: "on", answered: true });
    assert.equal(await native(), "on", "the page hears at once what the person chose");
    const again = launcher({ state: "on" });
    await until(() => nativeAlerts() === "on");
    await page.request("/api/alerts/test", { method: "POST" });
    assert.deepEqual((await again).orders?.alerts.map(({ body, path }) => ({ body, path })), [{ body: "Notifications work on this device.", path: "/settings" }]);
  });

  it("hears from a window on the Mac that Unswitch is in front there", async () => {
    const waits = launcher({ state: "on" });
    await until(() => nativeAlerts() === "on");
    const held = chat(), shown = chat();
    raiseAlert(LOCAL_USER, "approval", held);
    raiseAlert(LOCAL_USER, "approval", shown);
    assert.ok(heard[0]?.type === "alert");
    assert.equal((await page.request(`/api/alerts/${heard[0].alert.id}/held`, { method: "POST" })).status, 200);
    assert.deepEqual((await waits).orders?.alerts.map(({ path }) => path), [shown]);
  });

  it("has a window show the page after a click", async () => {
    assert.equal((await launcher({ state: "on", opened: "/today" })).status, 200);
    await launcher({ state: "on", opened: "/api/export" });
    assert.deepEqual(heard, [{ type: "alert.open", path: "/today" }]);
  });
});

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(done());
}
