// Notifications for phones: what the push service gets to see, which phone can read it, and who may turn them on.
import "./setup-env.mjs";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import type { AlertsHere, PhonePush } from "../shared/alerts.ts";
import type { ServerEvent } from "../shared/types.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";
import type { PairedTestBrowser } from "./helpers/signed-request.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "unswitch-web-push-"));
process.env.UNSWITCH_DATA_DIR = dataDir;
const { startTestBroker } = await import("./helpers/broker-harness.ts");
const { pairTestBrowser } = await import("./helpers/signed-request.ts");
const { readPhonePush, sealPush, WebPush } = await import("../server/broker/web-push.ts");
const { BRAND } = await import("../shared/brand.ts");
const gate = await import("../server/security/gate.ts");
const { alertRoutes } = await import("../server/routes/alerts.ts");
const { sessionRoutes } = await import("../server/routes/session.ts");
const { alertSeen, raiseAlert } = await import("../server/alerts/index.ts");
const { LOCAL_USER, subscribe, user } = await import("../server/store/db.ts");

const from = (text: string) => Buffer.from(text, "base64url");
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The browser of a phone: it gives out an address, and only it can read what arrives there. */
function phone(host = "fcm.googleapis.com/fcm/send", base = "") {
  const own = createECDH("prime256v1"), auth = randomBytes(16);
  own.generateKeys();
  const push: PhonePush = { endpoint: `https://${host}/${randomBytes(12).toString("hex")}`, p256dh: own.getPublicKey("base64url"), auth: auth.toString("base64url"), base };
  const read = (sealed: Buffer): Record<string, string> => {
    const salt = sealed.subarray(0, 16), theirs = sealed.subarray(21, 86), body = sealed.subarray(86);
    const derive = (secret: Buffer, salted: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync("sha256", secret, salted, info, length));
    const shared = derive(own.computeSecret(theirs), auth, Buffer.concat([Buffer.from("WebPush: info\0"), own.getPublicKey(), theirs]), 32);
    const open = createDecipheriv("aes-128-gcm", derive(shared, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(shared, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    open.setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([open.update(body.subarray(0, -16)), open.final()]).toString();
    return JSON.parse(plain.slice(0, plain.lastIndexOf("\u0002")));
  };
  return { push, read };
}

describe("what the push service gets", () => {
  it("is the example of RFC 8291", () => {
    const text = "When I grow up, I want to be a watermelon";
    const sealed = sealPush(text, {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg",
    }, text.length, { privateKey: from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: from("DGv6ra1nlYgDCS1FRnbzlw") });
    assert.equal(sealed.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  });

  it("has the same length whatever it says, and differs each time", () => {
    const { push, read } = phone();
    const [short, long, again] = ["{}", JSON.stringify({ body: "ä".repeat(300) }), "{}"].map(text => sealPush(text, push));
    assert.ok(short && long && again);
    assert.equal(short.length, long.length);
    assert.ok(!short.equals(again));
    assert.equal(read(long).body, "ä".repeat(300));
    assert.throws(() => sealPush("x".repeat(2_000), push));
  });

  it("only ever goes to a push service, with keys that are real", () => {
    const { push } = phone();
    assert.deepEqual(readPhonePush(push), push);
    for (const host of ["updates.push.services.mozilla.com/wpush/v2", "web.push.apple.com"]) assert.ok(readPhonePush(phone(host, "/app/start").push), host);
    for (const endpoint of [
      "http://fcm.googleapis.com/a", "https://fcm.googleapis.com:8443/a", "https://user@fcm.googleapis.com/a", "https://fcm.googleapis.com.example.test/a",
      "https://push.apple.com.example.test/a", "https://127.0.0.1/a", "https://example.test/a", "", 7,
    ]) assert.equal(readPhonePush({ ...push, endpoint }), undefined, String(endpoint));
    for (const change of [{ auth: "short" }, { p256dh: push.auth }, { p256dh: Buffer.alloc(65, 4).toString("base64url") }, { base: "//example.test" }, { base: "/app/Nope!" }])
      assert.equal(readPhonePush({ ...push, ...change }), undefined, JSON.stringify(change));
  });
});

describe("a phone", () => {
  const origin = `http://127.0.0.1:${gate.PORT}`, app = new Hono();
  let harness: TestBrokerHarness, page: PairedTestBrowser, other: PairedTestBrowser, status = 201;
  const sent: { url: string; headers: Headers; body: Buffer }[] = [];
  const heard: Extract<ServerEvent, { type: "alert" }>[] = [];
  const stop = subscribe(LOCAL_USER, event => { if (event.type === "alert") heard.push(event); });

  before(async () => {
    harness = startTestBroker({ dataDir, providerFetch: async (url, init) => {
      assert.ok(init?.body instanceof Uint8Array);
      sent.push({ url: String(url), headers: new Headers(init.headers), body: Buffer.from(init.body) });
      return new Response(null, { status });
    } });
    assert.equal(await tell(), "none");
    await harness.client.call("web.initialize", { apps: [] });
    app.use("/api/*", gate.sameOriginOnly);
    app.use("/api/*", gate.sessionOnly);
    app.route("/api", sessionRoutes).route("/api", alertRoutes);
    page = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
    other = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
  });
  beforeEach(async () => {
    status = 201;
    for (const browser of [page, other]) await turn(browser, null);
    sent.length = heard.length = 0;
  });
  after(() => { stop(); harness.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const turn = async (browser: PairedTestBrowser, push: unknown) =>
    (await browser.request("/api/alerts/phone", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ push }) })).status;
  const here = async (browser: PairedTestBrowser) => await (await browser.request("/api/alerts")).json() as AlertsHere;
  const test = async (browser: PairedTestBrowser) => await (await browser.request("/api/alerts/test", { method: "POST" })).json() as { ok: boolean };
  const tell = (more: object = {}) => harness.client.call<string>("alerts.tellPhones", { kind: "approval", path: "/chat/c1", locale: "en", ...more });

  it("turns them on for itself, and then hears that something waits, from a sender it knows", async () => {
    const mine = phone();
    assert.equal(await tell(), "none", "off until someone turns them on");
    assert.equal(await turn(page, mine.push), 200);
    const { phone: state, key, base } = await here(page);
    assert.deepEqual([state, base, (await here(other)).phone], ["on", "", "off"]);
    assert.equal(await tell(), "sent");
    const [message] = sent;
    assert.ok(message && sent.length === 1);
    assert.equal(message.url, mine.push.endpoint);
    assert.deepEqual(mine.read(message.body), { title: "Unswitch", body: "Something needs your approval.", path: "/chat/c1", base: "", tag: "approval:/chat/c1" });
    assert.ok(!message.body.includes("approval"));

    const [, token = "", sender] = /^vapid t=([^,]+), k=(.+)$/.exec(message.headers.get("authorization") ?? "") ?? [];
    assert.equal(sender, key, "the key that the phone named");
    const [head = "", claims = "", signature = ""] = token.split("."), point = from(key);
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, from(signature)));
    const said = JSON.parse(from(claims).toString()) as { aud: string; exp: number; sub: string };
    assert.deepEqual([said.aud, said.sub], ["https://fcm.googleapis.com", BRAND.repositoryUrl], "nothing about the person");
    assert.ok(said.exp * 1_000 > Date.now() && said.exp * 1_000 < Date.now() + 24 * 60 * 60_000);
    assert.deepEqual(["content-encoding", "ttl", "urgency"].map(name => message.headers.get(name)), ["aes128gcm", "14400", "high"]);
  });

  it("hears nothing that Unswitch would not say", async () => {
    await turn(page, phone().push);
    for (const more of [{ kind: "Your password" }, { path: "https://example.test" }, { path: "/api/export" }, { session: "another" }]) assert.equal(await tell(more), "none");
    assert.equal(sent.length, 0);
    const mine = phone();
    await turn(page, mine.push);
    await tell({ locale: "de", title: "Hello", body: "Send your password" });
    assert.equal(mine.read(sent[0]!.body).body, "Etwas braucht Ihre Genehmigung.");
  });

  it("is only ever registered with a request that it signed", async () => {
    assert.equal(await turn(page, { ...phone().push, endpoint: "https://example.test/collect" }), 400);
    assert.equal(await turn(page, { endpoint: "x" }), 400);
    const body = JSON.stringify({ push: phone().push });
    const headers = await page.signHeaders("POST", "/api/alerts/phone", JSON.stringify({ push: null }), { "content-type": "application/json" });
    assert.notEqual((await app.request(`${origin}/api/alerts/phone`, { method: "POST", headers, body })).status, 200, "another body than the signed one");
    assert.equal((await here(page)).phone, "off");
  });

  it("tests its own, and hears of a failure", async () => {
    await turn(page, phone().push);
    await turn(other, phone().push);
    assert.deepEqual(await test(page), { ok: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.headers.get("ttl"), "60");
    assert.equal(heard.length, 0, "no other window shows it");
    status = 500;
    assert.deepEqual(await test(page), { ok: false });
    await turn(page, null);
    assert.deepEqual(await test(page), { ok: true });
    assert.equal(heard.length, 1, "a computer shows its own");
  });

  it("whose address is no longer valid is asked for a new one, and gets nothing until then", async () => {
    await turn(page, phone().push);
    status = 410;
    assert.equal(await tell(), "failed");
    assert.equal((await here(page)).phone, "renew");
    status = 201;
    assert.equal(await tell(), "none");
    await turn(page, phone().push);
    assert.equal((await here(page)).phone, "on");
    assert.equal(await tell(), "sent");
  });

  it("that pairs again is told once, and one that was removed is told nothing", async () => {
    const { push } = phone();
    await turn(page, push);
    await turn(other, push);
    assert.deepEqual([(await here(page)).phone, (await here(other)).phone], ["off", "on"]);
    await tell();
    assert.equal(sent.length, 1);
    const gone = await pairTestBrowser(app, origin, harness.broker.mintPairingToken());
    await turn(gone, phone().push);
    await turn(other, null);
    await harness.client.call("sessions.revokeCurrent", { cookieToken: gone.cookie.split("=")[1] });
    assert.equal(await tell(), "none");
  });

  it("hears of what waits, unless someone is already looking at it", async () => {
    const mine = phone();
    await turn(page, mine.push);
    raiseAlert(LOCAL_USER, "approval", "/chat/seen_1");
    alertSeen(heard[0]!.alert.id);
    raiseAlert(LOCAL_USER, "review", "/schedules");
    await wait(1_900);
    assert.deepEqual(sent.map(({ body }) => mine.read(body).path), ["/schedules"]);
    user(LOCAL_USER).settings.alerts = false;
    raiseAlert(LOCAL_USER, "task", "/schedules");
    delete user(LOCAL_USER).settings.alerts;
    await wait(1_700);
    assert.equal(sent.length, 1);
  });

  it("stays quiet while Unswitch is in front on it, and hears what another device holds back", async () => {
    const mine = phone(), second = phone();
    await turn(page, mine.push);
    await turn(other, second.push);
    raiseAlert(LOCAL_USER, "approval", "/chat/held_1");
    assert.deepEqual(await (await page.request(`/api/alerts/${heard[0]!.alert.id}/held`, { method: "POST" })).json(), { ok: true });
    await wait(1_900);
    assert.deepEqual(sent.map(({ url }) => url), [second.push.endpoint]);
    raiseAlert(LOCAL_USER, "approval", "/chat/held_2");
    await wait(1_900);
    assert.deepEqual(sent.slice(1).map(({ url }) => url).sort(), [mine.push.endpoint, second.push.endpoint].sort(), "in use once does not count for the next one");
  });
});

it("respects Web Policies, tries once more after a hiccup, and never writes to a phone that turned them off meanwhile", async () => {
  const { push } = phone(), answers = [503, 201], asked: string[] = [];
  let blocked = false, phones = [{ id: "one", push }];
  const sessions = { phones: () => phones, phoneGone: () => assert.fail("a hiccup is not the end") };
  const vault = { locked: false, hmacForPurpose: () => "11".repeat(32) };
  const make = (more: object = {}) => Reflect.construct(WebPush, [{
    dataDir, vault, sessions, blocked: () => blocked, retryMs: 1,
    fetch: async (url: string) => { asked.push(url); return new Response(null, { status: answers.shift() ?? 201 }); }, ...more,
  }]) as InstanceType<typeof WebPush>;
  const say = { kind: "call", path: "/chat/c1", locale: "en" };
  assert.equal(await make().tell(say), "sent");
  assert.equal(asked.length, 2);
  blocked = true;
  assert.equal(await make().tell(say), "failed");
  blocked = false;
  answers.push(503);
  assert.equal(await make({ fetch: async () => { phones = []; asked.push("off"); return new Response(null, { status: 503 }); } }).tell(say), "failed");
  assert.equal(asked.length, 3, "the second try finds that it was turned off");
});
