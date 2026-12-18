import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import type { BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import { RunSession } from "../server/engine/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { browserSiteGrants, savedBrowserOrigins } from "../server/store/browser-sites.ts";
import { LOCAL_USER, resetUser, subscribe } from "../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import type { ApprovalPart, Chat, DecisionBody } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";

const origin = "https://portal.example.test";
const sibling = "https://other.portal.example.test";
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
type Action = readonly [string, Record<string, unknown>];

// Keep the actual RunSession, broker IPC, grant revisions and pointer hit testing.
// Only the guest, proxy and optional disclosure classifier are simulated.
async function fixture(t: TestContext, overflow = false) {
  registerBuiltInPlugins();
  const state = resetUser(LOCAL_USER);
  state.enabledExtensions.browser = true;
  const chat: Chat = { id: "chat_browser_actions", title: "Browser approvals", projectId: null, createdAt: 1,
    updatedAt: 1, model: null, pinned: false, memoryPaused: true, running: false, waiting: null, preview: "" };
  state.chats.push(chat);
  (state.disclosureEvidence ??= {})[chat.id] = { tokens: [], results: [], overflow };
  const commands: string[] = [];
  function pipe() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    return Object.assign(new EventEmitter() as ChildProcessWithoutNullStreams, {
      stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()], kill: () => true,
    });
  }
  const broker = startTestBroker({
    classifyDisclosureForTest: async () => "uncertain",
    browserHooks: {
      getImageStatus: () => ({ ready: true, installed: true, disabled: false, imageDir: null,
        hardwareAccel: { available: true, engine: "hvf" } }),
      spawnProxyWorker: () => {
        const proxy = pipe();
        setImmediate(() => proxy.stdout.write(encodeJsonLine({ op: "ca", pem: "-----BEGIN CERTIFICATE-----" })));
        return proxy;
      },
      launchGuest: () => {
        const child = pipe();
        const page = { url: "about:blank", docEpoch: 1 };
        attachJsonLineReader(child.stdin, line => {
          const cmd = JSON.parse(line) as { op: string; id: number; url: string; points: { x: number; y: number }[] };
          if (cmd.op === "boot") return child.stdout.write(encodeJsonLine({ op: "ready", sandboxVerified: true }));
          commands.push(cmd.op);
          if (cmd.op === "open") { page.url = cmd.url; page.docEpoch++; }
          const result = cmd.op === "cookie_checkpoint" ? { cookies: [], storage: [] }
            : cmd.op === "inspect_points" ? { ...page, points: cmd.points.map(p =>
              ({ ...p, tag: "div", name: "Grid", isSubmit: p.x === 250 })) }
            : cmd.op === "snapshot" ? { ...page, elements: [
              { ref: "@e1", tag: "button", name: "Continue", isSubmit: true },
              { ref: "@e2", tag: "input", role: "textbox", name: "Product" },
              { ref: "@e3", tag: "button", name: "Delete" },
              { ref: "@e4", tag: "button", name: "Continue", formActionOrigin: sibling },
            ] } : page;
          child.stdout.write(encodeJsonLine({ op: "reply", id: cmd.id, ok: true, result }));
        });
        setImmediate(() => child.stdout.write("UNSWITCH-BROWSER-GUEST/1\n"));
        return { child, proxyTunnel: new PassThrough(), shutdownComplete: Promise.resolve(), kill: () => {} };
      },
      dispatchBrowser: async () => assert.fail("Unexpected network request"),
    },
  });
  const run = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Fixture" }, browserTools());
  t.after(async () => {
    run.stop();
    try { await browserBridge.stopAll(); } finally { broker.close(); }
  });
  await broker.client.call("web.initialize", { apps: [] });
  run.recordPromptSource("notes", false, "Reference fixture-123456");

  let seq = 0;
  async function review([name, args]: Action) {
    const id = "step_" + ++seq;
    const pending = deferred<ApprovalPart>();
    const unsubscribe = subscribe(LOCAL_USER, event => {
      if (event.type === "part.upsert" && event.chatId === chat.id && event.part.type === "approval" &&
          event.part.status === "pending") pending.resolve(event.part);
    });
    const outcome = run.gate(id, name, args, t.signal);
    const card = await Promise.race([pending.promise, outcome.then(() => undefined)]).finally(unsubscribe);
    const decide = (choice: Omit<DecisionBody, "partId">) => {
      assert.ok(card, name + " should require approval");
      return run.decide({ partId: card.id, ...choice });
    };
    const execute = async () => {
      assert.equal(await outcome, null);
      return run.execute(id, name, args, t.signal);
    };
    return { card, decide, outcome, execute };
  }

  async function perform(action: Action, choice?: Omit<DecisionBody, "partId" | "decision">) {
    const step = await review(action);
    if (choice) assert.ok(step.decide({ decision: "approve", ...choice }));
    else assert.equal(step.card, undefined, "Unexpected approval for " + action[0]);
    const result = await step.execute();
    assert.ok(!result.isError, result.text);
    return step.card;
  }
  async function open(url: string) {
    await perform(["browser_open", { url }], { via: "voice" });
    await perform(["browser_snapshot", {}]);
  }
  await open(origin);
  return { broker, chat, commands, review, perform, open };
}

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
