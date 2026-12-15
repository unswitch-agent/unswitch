import { withWebPolicyOwner, decideWebFixture } from "./helpers/web-policy-owner.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BUILT_IN_CONNECTORS, BUILT_IN_CONNECTOR_IDS, type BuiltInConnectorId } from "../shared/types.ts";
import { connectionRoutes as connectionHandlers } from "../server/routes/connections.ts";
const connectionRoutes = withWebPolicyOwner(connectionHandlers);
import type { ApprovalPart, Chat, WebPermission } from "../shared/types.ts";
import { RunSession } from "../server/engine/session.ts";
import { builtInPermissionRoutes as builtInHandlers } from "../server/routes/built-in-permissions.ts";
const builtInPermissionRoutes = withWebPolicyOwner(builtInHandlers, "/api/connections/built-in");
import { _reloadFromDiskForTest, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { WEB_TOOLS } from "../server/tools/web.ts";

import { _setBrokerClientForTest, type BrokerClient } from "../server/broker/client.ts";

// These tests exercise deterministic grants with a low-risk assessment. Higher risks have a separate dispatch suite.
process.env.NODE_ENV = "test";
let previous: BrokerClient | null;
let seq = 0;
beforeEach(() => { previous = _setBrokerClientForTest({ call: async (method: string) => {
  assert.equal(method, "disclosure.assess"); return "low";
} } as BrokerClient); });
afterEach(() => { _setBrokerClientForTest(previous); });

const first = "https://news.example/a?q=public", second = "https://docs.example/b";
const snippetUrl = "https://other.example/in-a-snippet", received: string[] = [];
function session(privateChat = false, requestText = "Look up café prices today", unattended = false) {
  const chat: Chat = { id: "web", title: "Research", createdAt: 1, updatedAt: 1, projectId: null,
    pinned: false, preview: "", running: false, waiting: null, model: null, memoryPaused: false,
    privateSources: [] };
  const specs = WEB_TOOLS.map(tool => ({ ...tool, brokeredHttp: false, run: (args: { query?: string; url?: string }) => {
    if (tool.name === "web_search") return { text: "Links in a snippet: " + snippetUrl, summary: "Two results" };
    received.push(args.url!);
    return { text: "Page content: " + snippetUrl, summary: "Read page" };
  } }));
  const run = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs, { requestText, unattended });
  if (privateChat) run.recordPromptSource("memory", false, "Prefer short replies.");
  return run;
}
const fetchPage = (s: RunSession, url: string) => s.callTool("fetch-" + ++seq, "web_fetch", { url }, AbortSignal.timeout(5000));
const search = (s: RunSession, query: string) => s.callTool("search-" + ++seq, "web_search", { query }, AbortSignal.timeout(5000));
const cards = (s: RunSession) => (s.current.parts ?? []).filter((p): p is ApprovalPart => p.type === "approval");
async function answer(s: RunSession, kind: WebPermission["kind"], always: boolean, decision: "approve" | "deny" = "approve") {
  await setImmediate();
  const card = cards(s).find(p => p.status === "pending");
  assert.ok(card, "expected a pending web review");
  assert.equal(card.webPermission?.kind, kind);
  assert.equal(card.canAlways, true);
  assert.ok(decideWebFixture(s, { partId: card.id, always, decision, ...(always ? { webPermissionKind: kind, via: "click" } : {}) }));
  return card;
}
const patch = (body: { kind?: string; forgetSaved?: boolean; [key: string]: unknown }) => body.forgetSaved ?
  builtInPermissionRoutes.request("/saved", { method: "DELETE" }) :
  builtInPermissionRoutes.request("/" + (["query", "searches"].includes(body.kind ?? "") ? "web_search" : "web_fetch") + "/permissions", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
beforeEach(() => { resetUser(LOCAL_USER); received.length = 0; });

it("rejects removed legacy web grant kinds and rechecks revocations before the network request", async () => {
  const s = session(true, "Find “café prices”");
  assert.equal((await patch({ kind: "site", value: "https://other.example", allow: true })).status, 400);
  assert.equal((await patch({ kind: "terms", allow: true })).status, 400);
  assert.equal((await patch({ kind: "results", allow: true })).status, 400);
  const remember = fetchPage(s, first + "&extra=1");
  await answer(s, "page", true);
  assert.equal((await remember).isError, false);
  const args = { url: first + "&extra=1" };
  assert.equal(await s.gate("before-revoke", "web_fetch", args), null);
  assert.equal((await patch({ forgetSaved: true })).status, 200);
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions, []);
  assert.equal((await s.execute("before-revoke", "web_fetch", args)).isError, true);
  assert.deepEqual(received, [first + "&extra=1"]);
  const forgotten = fetchPage(s, first + "&extra=1");
  await answer(s, "page", false, "deny");
  assert.equal((await forgotten).isError, true);
});

async function pendingCard(s: RunSession) {
  await setImmediate();
  const card = cards(s).find(p => p.status === "pending");
  assert.ok(card?.webPermission);
  return { card, offered: [card.webPermission, ...(card.webPermissionAlternatives ?? [])] };
}

it("offers an exact address and a domain on every page review and an exact query and all searches on every search review", async () => {
  for (const privateChat of [false, true]) {
    const s = session(privateChat);
    for (const url of [second, first, "http://docs.example/file?version=3"]) {
      const pending = fetchPage(s, url);
      const { card, offered } = await pendingCard(s);
      assert.equal(offered.filter(p => p.kind === "page").length, 1);
      assert.deepEqual(offered.find(p => p.kind === "domain"), { kind: "domain", value: new URL(url).origin });
      assert.ok(decideWebFixture(s, { partId: card.id, decision: "deny", always: true, webPermissionKind: "domain", via: "click" }));
      assert.equal((await pending).isError, true);
    }
  }
  for (const privateChat of [false, true]) {
    for (const query of ["café prices", "query generated by assistant"]) {
      const s = session(privateChat);
      const pending = search(s, query);
      const { card, offered } = await pendingCard(s);
      assert.equal(offered.filter(p => p.kind === "query").length, 1);
      assert.ok(offered.some(p => p.kind === "searches"));
      assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve" }));
      assert.equal((await pending).isError, false);
    }
  }
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions ?? [], []);
});

it("remembers all paths and query strings on the selected origin across chats and rechecks individual revocation", async () => {
  const s = session(true);
  const pending = fetchPage(s, first);
  const { card } = await pendingCard(s);
  assert.equal(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: "searches", via: "click" }), false);
  assert.equal(decideWebFixture(s, { partId: card.id, decision: "approve", webPermissionKind: "domain", via: "click" }), false);
  assert.equal(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: "domain" }), false, "permanent web grant requires explicit via: 'click'");
  assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: "domain", via: "click" }));
  assert.equal((await pending).isError, false);
  const next = session(true);
  const later = "https://NEWS.example:443/elsewhere?other=1";
  assert.equal((await fetchPage(next, later)).isError, false);
  assert.deepEqual(cards(next), []);
  for (const other of ["https://sub.news.example/", "https://news.example.other.example/", "https://news.example:8443/", "http://news.example/"]) {
    const pending = fetchPage(next, other);
    await answer(next, "page", false, "deny");
    assert.equal((await pending).isError, true);
  }
  assert.equal((await fetchPage(session(true, "Research", true), first)).isError, false);
  assert.equal(await next.gate("revoked", "web_fetch", { url: later }), null);
  const grant = { kind: "domain", value: "https://news.example" };
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions, [grant]);
  assert.equal((await patch({ ...grant, allow: false })).status, 200);
  assert.equal((await next.execute("revoked", "web_fetch", { url: later })).isError, true);
  assert.equal((await patch({ ...grant, allow: true })).status, 200, "Connections can explicitly enable the displayed origin");
  assert.deepEqual(received, [first, later, first]);
});

it("applies saved search consent to chats and schedules while page reads keep their own permissions", async () => {
  const s = session(true);
  const pending = search(s, "first private query");
  const queued = search(s, "second query in the same turn");
  const { card } = await pendingCard(s);
  assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: "searches", via: "click" }));
  assert.equal((await pending).isError, false);
  assert.equal((await queued).isError, false);
  assert.equal(cards(s).length, 1);
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions, [{ kind: "searches" }]);
  const later = session(true);
  assert.equal((await search(later, "different private query")).isError, false);
  assert.equal((await search(later, "café prices")).isError, false);
  assert.deepEqual(cards(later), []);
  const link = fetchPage(later, first);
  await answer(later, "page", false, "deny");
  assert.equal((await link).isError, true);
  assert.equal((await search(session(true, "Research", true), "private query")).isError, false);
  assert.equal(await later.gate("revoked", "web_search", { query: "changed" }), null);
  await patch({ forgetSaved: true });
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions, [{ kind: "searches" }]);
  assert.equal((await patch({ kind: "searches", allow: false })).status, 200);
  assert.equal((await later.execute("revoked", "web_search", { query: "changed" })).isError, true);
});

it("saves only the chosen exact scope when broader choices appear on the same card", async () => {
  const s = session();
  const page = fetchPage(s, second);
  const { card } = await pendingCard(s);
  assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: "page", via: "click" }));
  assert.equal((await page).isError, false);
  const other = fetchPage(s, second + "/other");
  await answer(s, "page", false, "deny");
  assert.equal((await other).isError, true);
  const privateChat = session(true);
  const pending = search(privateChat, "café prices");
  const { card: searchCard } = await pendingCard(privateChat);
  assert.ok(decideWebFixture(privateChat, { partId: searchCard.id, decision: "approve", always: true, webPermissionKind: "query", via: "click" }));
  assert.equal((await pending).isError, false);
  const different = search(privateChat, "prices today");
  await answer(privateChat, "query", false, "deny");
  assert.equal((await different).isError, true);
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions?.map(p => p.kind), ["page", "query"]);
});

const configure = (id: BuiltInConnectorId, body: object) => connectionRoutes.request(`/connections/built-in/${id}/permissions`, {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

it("round-trips every conversational scope through its own connector and rechecks the next tool call", async () => {
  assert.deepEqual([...BUILT_IN_CONNECTOR_IDS].sort(), WEB_TOOLS.map(tool => tool.name).sort());
  for (const id of BUILT_IN_CONNECTOR_IDS) {
    for (const kind of BUILT_IN_CONNECTORS[id]) {
      const s = session(true);
      s.begin();
      const target = id === "web_search" ? "café prices" : first;
      const call = () => id === "web_search" ? search(s, target) : fetchPage(s, target);
      const pending = call();
      const { card, offered } = await pendingCard(s);
      const grant = offered.find(p => p.kind === kind);
      assert.ok(grant, kind);
      assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, webPermissionKind: kind, via: "click" }));
      assert.equal((await pending).isError, false);
      assert.deepEqual(user(LOCAL_USER).settings.webPermissions, [grant]);
      if (grant.kind === "query" || grant.kind === "page") {
        const labels = await connectionRoutes.request(`/connections/built-in/${id}/permissions`);
        assert.deepEqual(await labels.json(), { [grant.value]: target });
      }
      const removal = { kind, allow: false, ...("value" in grant ? { value: grant.value } : {}) };
      const revoked = await configure(id, removal);
      assert.equal(revoked.status, 200);
      assert.deepEqual((await revoked.json()).webPermissions, []);
      const again = call();
      const { card: next } = await pendingCard(s);
      assert.ok(decideWebFixture(s, { partId: next.id, decision: "deny" }));
      assert.equal((await again).isError, true);

      const value = grant.kind === "domain" ? grant.value : target;
      const configured = await configure(id, { kind, allow: true, ...("value" in grant ? { value } : {}) });
      assert.equal(configured.status, 200);
      assert.equal((await call()).isError, false);
      assert.equal((await configure(id, removal)).status, 200);
    }
  }
});

it("keeps built-in connectors always available and rejects invalid scopes and ambiguous domains", async () => {
  for (const id of BUILT_IN_CONNECTOR_IDS) {
    for (const action of ["connect", "enabled", "disconnect"]) {
      const res = await connectionRoutes.request(`/connections/${id}/${action}`, { method: "POST" });
      assert.equal(res.status, 409);
    }
    const other = id === "web_search" ? "web_fetch" : "web_search";
    for (const kind of BUILT_IN_CONNECTORS[id]) {
      assert.equal((await configure(other, { kind, allow: true, value: "example.org" })).status, 400);
    }
  }
  for (const value of ["https://example.org/path", "https://example.org/?q=somewhere", "https://person@example.org", "ftp://example.org"]) {
    assert.equal((await configure("web_fetch", { kind: "domain", allow: true, value })).status, 400);
  }
  assert.equal((await configure("web_fetch", { kind: "site", allow: true, value: "https://example.org" })).status, 400);
  assert.equal((await configure("web_fetch", { kind: "results", allow: true })).status, 400);
  assert.equal((await configure("web_search", { kind: "terms", allow: true })).status, 400);
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions ?? [], []);
  await configure("web_fetch", { kind: "domain", allow: true, value: "Example.org:8443" });
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions, [{ kind: "domain", value: "https://example.org:8443" }]);
});

it("keeps explicitly saved exact targets recognizable after deleting their chat and removes their labels on revocation", async () => {
  const s = session(true);
  s.begin();
  const query = "private exact words";
  const pending = search(s, query);
  const card = await answer(s, "query", true);
  await pending;
  const exact = card.webPermission;
  assert.ok(exact?.kind === "query");
  const labels = async (id: BuiltInConnectorId) => (await connectionRoutes.request(`/connections/built-in/${id}/permissions`)).json();
  flush();
  _reloadFromDiskForTest();
  assert.deepEqual(await labels("web_search"), { [exact.value]: query });
  delete user(LOCAL_USER).messages[s.chatId];
  assert.deepEqual(await labels("web_search"), { [exact.value]: query });
  assert.deepEqual(await labels("web_fetch"), {});
  assert.ok(!JSON.stringify(user(LOCAL_USER).settings).includes(query));
  await configure("web_search", { kind: "query", value: exact.value, allow: false });
  assert.deepEqual(await labels("web_search"), {});
  assert.equal(user(LOCAL_USER).webPermissionLabels, undefined);
  await configure("web_search", { kind: "query", value: query, allow: true });
  await patch({ forgetSaved: true });
  assert.deepEqual(await labels("web_search"), {});
  assert.equal(user(LOCAL_USER).webPermissionLabels, undefined);
});


it("requires an explicit scope before accepting a permanent web choice", async () => {
  const s = session();
  const pending = fetchPage(s, second);
  const { card } = await pendingCard(s);
  assert.equal(decideWebFixture(s, { partId: card.id, decision: "approve", always: true, via: "click" }), false);
  assert.equal(card.status, "pending");
  assert.ok(decideWebFixture(s, { partId: card.id, decision: "approve", via: "click" }));
  assert.equal((await pending).isError, false);
  assert.deepEqual(user(LOCAL_USER).settings.webPermissions ?? [], []);
});
