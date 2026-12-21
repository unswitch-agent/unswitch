import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { mkdtempSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import type { ApprovalPart, Chat, DecisionBody, WebPermission } from "../shared/types.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { commitSignedBrokerAction, PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { exactWebPermission } from "../server/security/web-policy-ops.ts";
import { DATA_DIR, LOCAL_USER, resetUser } from "../server/store/db.ts";
import { WEB_TOOLS } from "../server/tools/web.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { pairTestBrowser, sha256Hex } from "./helpers/signed-request.ts";

const url = "https://markets.example/us-markets/";
const domain = { kind: "domain", value: new URL(url).origin } as const;
const quote = domain.value + "/quote/EXMP/";
const offer = (address: string) => ({ kind: "web-scope", primary: exactWebPermission("page", address), alternatives: [domain] });
const page = exactWebPermission("page", url);
const evidence = [
  { label: "overflow and incomplete evidence", overflow: true, incomplete: true },
  { label: "incomplete evidence", overflow: false, incomplete: true },
  { label: "a high classifier verdict", overflow: false, incomplete: false },
];

async function fixture(t: TestContext, context: typeof evidence[number]) {
  const state = resetUser(LOCAL_USER);
  const classified: string[] = [];
  let verdict: "high" | "medium" | "uncertain" | "low" = "high";
  const broker = startTestBroker({ dataDir: mkdtempSync(join(DATA_DIR, "web-broker-")), classifyDisclosureForTest: async input => {
    classified.push(input);
    return verdict;
  } });
  const runs: RunSession[] = [];
  t.after(() => {
    for (const run of runs) run.stop();
    broker.close();
  });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  // Exercise broker scope checks independently of the session's own validation.
  app.post("/api/chats/:id/decisions", async c => {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const policy = () => broker.client.call<{ webPermissions: WebPermission[]; webDisclosure?: { web_fetch?: string } }>("web.initialize", { apps: [] });
  assert.deepEqual((await policy()).webPermissions, []);
  const signed = async (chat: string, body: DecisionBody) => {
    const response = await browser.request("/api/chats/" + chat + "/decisions", { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  const delivered: string[] = [];
  const search = WEB_TOOLS.find(tool => tool.name === "web_search")!;
  const spec = WEB_TOOLS.find(tool => tool.name === "web_fetch")!;
  assert.equal(spec.brokeredHttp, true);
  const session = (id: string, unattended = false, retainedToken = "account-456789") => {
    const chat: Chat = { id, title: "Market briefing", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
      preview: "", memoryPaused: true, waiting: null, running: false, model: null, privateSources: ["openbudget"] };
    state.chats.push(chat);
    (state.disclosureEvidence ??= {})[id] = { tokens: [[retainedToken, "openbudget"]], results: [],
      incomplete: context.incomplete, overflow: context.overflow };
    const run = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Test" },
      [{ ...search, run: args => {
        delivered.push(args.query);
        return { text: "Search results", summary: "Search" };
      } }, { ...spec, run: args => {
        delivered.push(args.url);
        return { text: "Public prices", summary: "Read page" };
      } }], { unattended, requestText: "Read the public markets page" });
    runs.push(run);
    return run;
  };
  return { state, session, classified, signed, browser, policy, delivered, client: broker.client,
    setVerdict(next: typeof verdict) { verdict = next; } };
}

async function pending(run: RunSession) {
  for (let i = 0; i < 400; i++) {
    const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    if (card) return card;
    await delay(5);
  }
  assert.fail("Expected a pending website review");
}

for (const context of evidence) {
  test("once, page and domain are consistent across paths with " + context.label, async t => {
    const { session, signed, browser, policy, delivered } = await fixture(t, context);
    const run = session("domain");
    const addresses = [url, domain.value + "/topic/stock-market-news/", domain.value + "/2026EventsOfTheYear/",
      domain.value + "/data/?s=^abc+^def&format=csv", domain.value + "/news/?q=prices", quote];
    for (const [i, address] of addresses.entries()) {
      const call = run.callTool("page-" + i, "web_fetch", { url: address }, t.signal);
      const card = await pending(run);
      assert.deepEqual(card.remember, offer(address), address);
      assert.equal(card.oneTimeReason, undefined);
      assert.equal(JSON.parse(card.details!).url, address);
      if (address !== quote) {
        assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
        assert.ok((await call).isError);
        continue;
      }
      const decision: DecisionBody = { partId: card.id, decision: "approve", via: "click", always: true,
        webPermissionKind: "domain", displayedHash: sha256Hex(card.details!) };
      assert.equal(run.canDecide({ ...decision, via: "voice" }), false);
      const reservation = run.reserveDecision(decision);
      assert.ok(reservation);
      await signed(run.chat.id, decision);
      assert.ok(reservation.commit());
      assert.equal((await call).isError, false);
      assert.equal(card.savedConsent, true);
      assert.deepEqual(card.remember, { kind: "web-scope", primary: domain, alternatives: [] });
    }
    assert.deepEqual((await policy()).webPermissions, [domain]);
    assert.equal((await policy()).webDisclosure?.web_fetch, undefined);
    for (const [i, address] of addresses.entries()) {
      const replay = session("replay-" + i, true);
      const result = await replay.callTool("again", "web_fetch", { url: address }, t.signal);
      assert.equal(result.isError, false, address + " " + result.text);
      assert.equal(replay.stoppedFor, undefined);
    }
    for (const [i, address] of ["https://other.example/news/", "https://sub.markets.example/", "https://markets.example:8443/",
        "http://markets.example/", url + "?id=account-456789"].entries()) {
      const other = session("outside-" + i, true);
      assert.ok((await other.callTool("outside", "web_fetch", { url: address }, t.signal)).isError, address);
      assert.ok(other.stoppedFor?.remember, address);
    }
    const revoke = await browser.request("/api/connections/built-in/web_fetch/permissions", {
      method: "PATCH", body: JSON.stringify({ ...domain, allow: false }),
    });
    assert.equal(revoke.status, 200);
    const revoked = session("revoked", true);
    assert.ok((await revoked.callTool("after", "web_fetch", { url: quote }, t.signal)).isError);
    assert.deepEqual(revoked.stoppedFor?.remember, offer(quote));
    assert.deepEqual(delivered, [quote, ...addresses]);
  });

  test("an exact page grant remains confined to the selected page in a private chat with " + context.label, async t => {
    const { state, session, classified, signed, browser, policy, delivered } = await fixture(t, context);
    const run = session("manual");
    const call = run.callTool("first", "web_fetch", { url }, t.signal);
    const card = await pending(run);
    assert.equal(card.verifyDisplayedRequest, true);
    assert.equal(JSON.parse(card.details!).method, "GET");
    assert.equal(JSON.parse(card.details!).url, url);
    if (!context.incomplete) assert.ok(classified.some(input => input.includes("openbudget") && input.includes(url)));
    assert.deepEqual(card.remember, offer(url));
    assert.equal(card.oneTimeReason, undefined);
    const decision: DecisionBody = { partId: card.id, decision: "approve", via: "click", always: true,
      webPermissionKind: "page", displayedHash: sha256Hex(card.details!) };
    assert.equal(run.canDecide({ ...decision, via: "voice" }), false);
    assert.equal(run.canDecide({ ...decision, webPermissionKind: undefined }), false);
    const wider: DecisionBody = { ...decision, webPermissionKind: "searches" };
    assert.equal(run.canDecide(wider), false);
    await signed(run.chat.id, wider);
    assert.deepEqual((await policy()).webPermissions, [], "a signed request cannot widen the offered scope");
    assert.deepEqual(delivered, []);
    const reservation = run.reserveDecision(decision);
    assert.ok(reservation);
    await signed(run.chat.id, decision);
    assert.ok(reservation.commit());
    const result = await call;
    assert.equal(result.isError, false, result.text);
    assert.equal(card.savedConsent, true);
    assert.deepEqual((await policy()).webPermissions, [page]);
    assert.equal((await policy()).webDisclosure?.web_fetch, undefined);
    assert.deepEqual(state.settings.webPermissions, [page]);
    const replay = session("tomorrow", true);
    const again = await replay.callTool("again", "web_fetch", { url }, t.signal);
    assert.equal(again.isError, false, again.text);
    assert.equal(replay.stoppedFor, undefined);
    const nowPrivate = session("new-private-evidence", true, "us-markets");
    assert.equal((await nowPrivate.callTool("match", "web_fetch", { url }, t.signal)).isError, true);
    assert.ok(nowPrivate.stoppedFor, "a matching private value still requires a fresh disclosure review");
    const other = session("different-page", true);
    const sibling = quote;
    assert.equal((await other.callTool("different", "web_fetch", { url: sibling }, t.signal)).isError, true);
    assert.deepEqual(other.stoppedFor?.remember, offer(sibling));
    const revoke = await browser.request("/api/connections/built-in/web_fetch/permissions", {
      method: "PATCH", body: JSON.stringify({ ...page, allow: false }),
    });
    assert.equal(revoke.status, 200);
    const revoked = session("revoked", true);
    assert.equal((await revoked.callTool("after", "web_fetch", { url }, t.signal)).isError, true);
    assert.deepEqual(revoked.stoppedFor?.remember, offer(url));
    assert.deepEqual(delivered, [url, url]);
  });
}

test("private search terms stay out of saved queries while search access can be saved separately", async t => {
  const { session, signed, policy, delivered } = await fixture(t, evidence[0]);
  const run = session("search");
  const query = "account-456789";
  const call = run.callTool("private-terms", "web_search", { query }, t.signal);
  const card = await pending(run);
  assert.deepEqual(card.remember, { kind: "web-scope", primary: { kind: "searches" }, alternatives: [] });
  const decision: DecisionBody = { partId: card.id, decision: "approve", via: "click", always: true,
    webPermissionKind: "searches", displayedHash: sha256Hex(card.details!) };
  await signed(run.chat.id, { ...decision, webPermissionKind: "query" });
  assert.deepEqual((await policy()).webPermissions, []);
  const reservation = run.reserveDecision(decision);
  assert.ok(reservation);
  await signed(run.chat.id, decision);
  assert.ok(reservation.commit());
  assert.equal((await call).isError, false);
  assert.deepEqual((await policy()).webPermissions, [{ kind: "searches" }]);
  const replay = session("private-again", true);
  assert.ok((await replay.callTool("again", "web_search", { query }, t.signal)).isError);
  assert.equal(replay.stoppedFor?.remember?.kind, "disclosure-trust");
  assert.deepEqual(delivered, [query]);
});

test("a saved static page stays usable when the private chat reviewer changes its verdict", async t => {
  const { session, browser, setVerdict, delivered } = await fixture(t, evidence[2]);
  const response = await browser.request("/api/connections/built-in/web_fetch/permissions", {
    method: "PATCH", body: JSON.stringify({ kind: "page", value: url, allow: true }),
  });
  assert.equal(response.status, 200, await response.text());
  for (const verdict of ["high", "uncertain", "medium", "low"] as const) {
    setVerdict(verdict);
    const run = session("replay-" + verdict, true);
    const result = await run.callTool("approved", "web_fetch", { url }, t.signal);
    assert.equal(result.isError, false, verdict + " " + result.text);
    assert.equal(run.stoppedFor, undefined);
  }
  assert.equal(delivered.length, 4);
});

test("private values never become a saved URL or bypass sensitive checks on a trusted domain", async t => {
  const { session, signed, policy, delivered } = await fixture(t, evidence[0]);
  const run = session("sensitive");
  const addresses = ["https://64be4ca3ae57bc2e2ac374dd.markets.example/news/",
    "https://account-456789.markets.example/news/", url + "?token=sk-proj-" + "fixture".repeat(4),
    url + "u/64be4ca3ae57bc2e2ac374dd", url + "?email=alice%40example.test",
    url + "?%74oken=example", url + "account-456789/"];
  for (const [i, address] of addresses.entries()) {
    const call = run.callTool("private-" + i, "web_fetch", { url: address }, t.signal);
    if (address.includes("sk-proj-")) {
      assert.equal((await call).isError, true);
      assert.deepEqual((await policy()).webPermissions, []);
      continue;
    }
    const card = await pending(run);
    const privateOrigin = new URL(address).origin !== domain.value;
    assert.equal(card.canAlways, !privateOrigin, address);
    if (privateOrigin) assert.equal(card.oneTimeReason, "high-risk-disclosure");
    else assert.deepEqual(card.remember, { kind: "web-scope", primary: domain, alternatives: [] });
    const decision: DecisionBody = { partId: card.id, decision: "approve", via: "click", always: true,
      webPermissionKind: "domain", displayedHash: sha256Hex(card.details!) };
    await signed(run.chat.id, { ...decision, webPermissionKind: "page" });
    if (privateOrigin) await signed(run.chat.id, decision);
    assert.deepEqual((await policy()).webPermissions, []);
    if (i === addresses.length - 1) {
      const reservation = run.reserveDecision(decision);
      assert.ok(reservation);
      await signed(run.chat.id, decision);
      assert.ok(reservation.commit());
      assert.equal((await call).isError, false);
      assert.deepEqual((await policy()).webPermissions, [domain]);
      const replay = session("sensitive-replay", true);
      assert.ok((await replay.callTool("again", "web_fetch", { url: address }, t.signal)).isError);
      assert.equal(replay.stoppedFor?.remember?.kind, "disclosure-trust");
    } else {
      assert.ok(run.decide({ partId: card.id, decision: "deny", via: "click" }));
      assert.equal((await call).isError, true);
    }
  }
  assert.deepEqual(delivered, [addresses.at(-1)]);
});

for (const grant of [page, domain]) test("revoking the " + grant.kind + " invalidates a pending GET even when a site policy remains", async t => {
  const { client, browser, signed, policy } = await fixture(t, evidence[2]);
  const patch = async (endpoint: string, body: object) => {
    const response = await browser.request("/api/connections/built-in/web_fetch/" + endpoint, {
      method: "PATCH", body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  const chat = "pending-page";
  const stage = () => client.call<{ id: string; automatic: boolean; details: string }>("web.stage", {
    chat, operation: "web_fetch", request: { url }, sources: ["openbudget"],
  });
  const origin = new URL(url).origin;
  await patch("policies", { scope: "site", access: "read", decision: "allow", target: origin, remove: false });
  const broad = await stage();
  assert.equal(broad.automatic, false, "a generic site policy cannot authorize an elevated-risk GET");
  await signed(chat, { partId: broad.id, decision: "approve", via: "click", always: true,
    displayedHash: sha256Hex(broad.details) });
  assert.equal((await policy()).webDisclosure?.web_fetch, undefined, "a page decision cannot grant global disclosure trust");
  await patch("permissions", { kind: grant.kind, value: grant.kind === "page" ? url : origin, allow: true });
  const permit = await stage();
  assert.equal(permit.automatic, true);
  await patch("permissions", { ...grant, allow: false });
  assert.equal((await stage()).automatic, false);
  const lookup = t.mock.method(dns, "lookup", async () => { throw new Error("Unexpected network lookup"); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => client.call("web.send", { id: permit.id, chat, url }), /authorization changed/i);
    assert.equal(lookup.mock.callCount(), 0);
  } finally {
    lookup.mock.restore();
    syncBuiltinESMExports();
  }
});
