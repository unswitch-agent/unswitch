import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import type { BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { browserSiteGrants, savedBrowserOrigins } from "../server/store/browser-sites.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { browserRunFixture, origin, sibling } from "./helpers/browser-run.ts";

const fixture = (t: TestContext, overflow = false) => browserRunFixture(t, { overflow });
const site = { origin, permission: "actions" } as const;
const pointer = ["browser_pointer", { action: "click", x: 100, y: 80 }] as const;
const enter = ["browser_press", { key: "Enter" }] as const;
const routine = [
  pointer,
  ["browser_pointer", { action: "drag", x: 100, y: 80, toX: 100, toY: 120 }],
  ["browser_click", { ref: "@e1" }],
  ["browser_type", { ref: "@e2", text: "Peas", pressEnter: true }],
] as const;
const typing = ["browser_type", { ref: "@e2", text: "Carrots" }] as const;

it("offers the same private-link permission on first visits and disclosure-only cards, with click-only reuse and revocation", async t => {
  const { review, perform, commands } = await fixture(t);
  const links = { origin, permission: "links" } as const;
  const offer = { kind: "browser-site", site: links };
  const openLink = (site: string, route = "/#!/reviews/fixture-123456") => ["browser_open", { url: site + route }] as const;
  const once = await review(openLink(origin));
  assert.deepEqual(once.card?.remember, offer);
  assert.equal(once.card?.oneTimeReason, undefined);
  assert.equal(once.card?.browserSession, undefined);
  assert.ok(once.card?.fields.some(field => field.value === openLink(origin)[1].url));
  assert.equal(once.decide({ decision: "approve", via: "voice", always: true }), false);
  assert.equal(once.decide({ decision: "approve", via: "click", browserSession: { actions: true } }), false);
  assert.ok(once.decide({ decision: "approve", via: "voice" }));
  assert.ok(!(await once.execute()).isError);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);

  const saved = await perform(openLink(origin), { via: "click", always: true });
  assert.equal(saved?.savedConsent, true);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), [links]);
  assert.deepEqual(savedBrowserOrigins(LOCAL_USER), [], "direct links do not approve background resources");
  assert.deepEqual(savedBrowserOrigins(LOCAL_USER, "resources"), []);
  await browserBridge.stopAll();
  await perform(openLink(origin, "/other?id=fixture-42"));
  await perform(openLink(origin, "/another-page"));
  const secret = await review(openLink(origin, "/#/form?token=fixture-42"));
  assert.equal(secret.card?.oneTimeReason, "browser-origin-navigation");
  assert.equal(secret.decide({ decision: "approve", via: "click", always: true }), false);
  assert.ok(secret.decide({ decision: "deny", via: "click" }));
  assert.ok(await secret.outcome);
  assert.equal((await perform(pointer, { via: "voice" }))?.remember?.kind, "browser-site");
  await perform(["browser_snapshot", {}]);
  assert.equal((await perform(["browser_type", { ref: "@e2", text: "fixture-123456" }], { via: "voice" }))?.canAlways, false);

  for (const other of [sibling, origin.replace("https:", "http:")]) {
    const visit = await review(openLink(other));
    assert.deepEqual(visit.card?.remember, { kind: "browser-site", site: { ...links, origin: other } });
    assert.ok(visit.decide({ decision: "deny", via: "click" }));
    assert.ok(await visit.outcome);
  }
  const queued = await review(openLink(origin));
  assert.equal(queued.card, undefined);
  const count = commands.length;
  const revoked = await settingsRoutes.request("/settings/browser-sites", {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...links, enabled: false }),
  });
  assert.equal(revoked.status, 200);
  assert.ok((await queued.execute()).isError);
  assert.equal(commands.length, count);
  assert.deepEqual((await perform(openLink(origin), { via: "voice" }))?.remember, offer);
  await browserBridge.stopAll();
  assert.deepEqual((await perform(openLink(origin), { via: "click", always: true }))?.remember, offer);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), [links]);
  await perform(openLink(origin));
});

it("a pointer session choice reaches the broker, covers subsequent controls and ends on revocation", async t => {
  const { broker, chat, commands, review, perform } = await fixture(t);
  const first = await review(pointer);
  assert.equal(first.card?.browserSession?.actions, true);
  const choice = { decision: "approve", via: "click", browserSession: { actions: true } } as const;
  assert.equal(first.decide({ ...choice, via: "voice" }), false);
  assert.equal(first.decide({ ...choice, browserSession: { resources: true } }), false);
  assert.equal(first.decide({ ...choice, browserChatTyping: true }), false);
  assert.ok(first.decide(choice));
  const result = await first.execute();
  assert.ok(!result.isError, result.text);
  assert.deepEqual(first.card?.requestedBrowserSession, { actions: true });
  const snap = browserBridge.getSnapshotForChat(chat.id);
  assert.ok(snap?.sessionActions);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);
  for (const action of [...routine, enter, typing]) await perform(action);
  assert.deepEqual(commands.slice(-8), ["inspect_points", "pointer", "inspect_points", "pointer", "click", "type", "press", "type"]);

  const queued = await review(enter);
  assert.equal(queued.card, undefined);
  browserBridge.updateSnapshot(await broker.client.call<BrowserSessionSnapshot>("browser.setSessionPermission", {
    scopeId: snap.scopeId, controllerSessionId: "sess_owner", kind: "actions", enabled: false,
    revision: snap.permissionRevision, origin,
  }));
  assert.ok((await queued.execute()).isError);
  assert.equal(commands.at(-1), "type");
  assert.equal((await perform(enter, { via: "voice" }))?.browserSession?.actions, true);
});

it("keeps a session choice when pointer hit testing rejects the first gesture without an open event stream", async t => {
  const { chat, commands, review, perform } = await fixture(t);
  const step = await review(["browser_pointer", { action: "click", x: 250, y: 80 }]);
  assert.ok(step.decide({ decision: "approve", via: "click", browserSession: { actions: true } }));
  const result = await step.execute();
  assert.ok(result.isError);
  assert.match(result.text, /submits a form/);
  assert.ok(!commands.includes("pointer"));
  assert.ok(browserBridge.getSnapshotForChat(chat.id)?.sessionActions);
  await perform(pointer);
  await perform(typing);
});

it("routine cards consistently offer the same exact-site grant and honor it across browser sessions", async t => {
  const { chat, commands, review, perform, open } = await fixture(t);
  for (const action of routine) {
    const step = await review(action);
    assert.deepEqual(step.card?.remember, { kind: "browser-site", site }, action[0]);
    assert.equal(step.card?.browserSession?.actions, true);
    assert.equal(step.decide({ decision: "approve", via: "voice", always: true }), false);
    assert.ok(step.decide({ decision: "approve", via: "voice" }));
    const result = await step.execute();
    assert.ok(!result.isError, result.text);
  }
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);
  const card = await perform(pointer, { via: "click", always: true });
  assert.equal(card?.savedConsent, true);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), [site]);
  assert.equal(browserBridge.getSnapshotForChat(chat.id)?.sessionActions, false);
  for (const action of [...routine, typing]) await perform(action);
  const key = await perform(enter, { via: "voice" });
  assert.equal(key?.canAlways, false);
  assert.equal(key?.browserSession?.actions, true);
  assert.equal(key?.oneTimeReason, "browser-key");

  for (const action of [
    ["browser_click", { ref: "@e3" }],
    ["browser_click", { ref: "@e4" }],
    ["browser_type", { ref: "@e2", text: "fixture-123456" }],
  ] as const) {
    const step = await review(action);
    assert.equal(step.card?.canAlways, false);
    assert.equal(step.card?.browserSession, undefined);
    assert.equal(step.decide({ decision: "approve", via: "click", always: true }), false);
    assert.equal(step.decide({ decision: "approve", via: "click", browserSession: { actions: true } }), false);
    assert.ok(step.decide({ decision: "deny", via: "voice" }));
    assert.ok(await step.outcome);
  }
  await browserBridge.stopAll();
  await open(sibling);
  assert.equal((await perform(pointer, { via: "voice" }))?.browserSession?.origin, sibling);
  await open(origin);
  await perform(typing);
  await perform(pointer);

  async function setSiteActions(enabled: boolean) {
    const response = await settingsRoutes.request("/settings/browser-sites", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...site, enabled }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sites: enabled ? [site] : [] });
  }
  const queued = await review(pointer);
  assert.equal(queued.card, undefined);
  const count = commands.length;
  await setSiteActions(false);
  await setSiteActions(true);
  assert.ok((await queued.execute()).isError);
  assert.equal(commands.length, count, "restoring a grant must not revive a revoked queued action");
  await perform(pointer);
  await setSiteActions(false);
  assert.deepEqual((await perform(pointer, { via: "voice" }))?.remember, { kind: "browser-site", site });
});

it("overflow of retained private identifiers keeps outgoing text under review without re-prompting for controls", async t => {
  const { review, perform } = await fixture(t, true);
  await perform(enter, { via: "click", browserSession: { actions: true } });
  await perform(pointer);
  await perform(["browser_click", { ref: "@e1" }]);
  await perform(enter);
  const step = await review(typing);
  assert.equal(step.card?.canAlways, false);
  assert.equal(step.card?.browserSession, undefined);
  assert.ok(step.decide({ decision: "deny", via: "voice" }));
  assert.ok(await step.outcome);
});

it("a pointer card cannot save a grant after a different page replaces its reviewed target", async t => {
  const { broker, chat, commands, review } = await fixture(t);
  const step = await review(pointer);
  const scopeId = step.card?.browserSession?.scopeId;
  assert.ok(scopeId);
  await broker.client.call("browser.action", { scopeId, action: { op: "open", url: origin + "/next" } });
  browserBridge.updateSnapshot(await broker.client.call<BrowserSessionSnapshot>("browser.current", { chatId: chat.id }));
  assert.ok(step.decide({ decision: "approve", via: "click", always: true }));
  assert.ok(await step.outcome);
  assert.deepEqual(browserSiteGrants(LOCAL_USER), []);
  assert.ok(!commands.includes("pointer"));
});
