import assert from "node:assert/strict";
import type { DispatchPermissions, DispatchPermission } from "../shared/dispatch-permissions.ts";
import { it } from "node:test";
import { createHash } from "node:crypto";
import { FileTransfers } from "../server/broker/file-transfers.ts";
import { FILE_CHUNK_BYTES } from "../server/connectors/composio/file-stage.ts";
import { encodeStoredEndpoint } from "../server/connectors/mcp-endpoint.ts";
import { encodeHttpSecret } from "../server/connectors/mcp-secrets.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { BrokerComposio } from "../server/broker/composio.ts";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { checkApplicationData, transactionPreview, TransactionReview } from "../server/broker/transaction.ts";
import { credentialFinding } from "../server/disclosure/precheck.ts";
import { digest } from "../server/broker/read-scopes.ts";

const payload = (text: string, slug = "GMAIL_SEND_EMAIL") => ({
  name: "COMPOSIO_MULTI_EXECUTE_TOOL",
  args: { tools: [{ tool_slug: slug, arguments: { body: text }, connected_account_id: "ca_fixture" }] },
});

it("broker owns the inline decision, consumes the prepared payload once and never asks for unattended sends", async t => {
  const prompts: string[] = [];
  let approve!: () => void, notify!: () => void;
  const decision = new Promise<void>(resolve => { approve = resolve; });
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const broker = startTestBroker({ reviewPermissionForTest: async permission => {
    assert.equal(permission.onceOnly, true);
    prompts.push(permission.category);
    notify();
    await decision;
    return "once";
  } });
  t.after(broker.close);
  const sends = t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "Sent", structured: {} }));
  const call = payload("First draft");
  const prepare = () => broker.client.call<string>("connector.prepare", { method: "composio.callTool", payload: call });
  const id = await prepare();
  call.args.tools[0]!.arguments.body = "Replacement";
  const dispatch = () => broker.client.call("connector.dispatch", { id });
  const pending = dispatch();
  await entered;
  assert.equal(sends.mock.callCount(), 0);
  assert.match(prompts[0]!, /First draft/);
  assert.match(prompts[0]!, /ca_fixture/);
  assert.doesNotMatch(prompts[0]!, /Replacement/);
  await assert.rejects(dispatch(), /fresh authorization/);
  approve();
  await pending;
  assert.equal(sends.mock.callCount(), 1);
  assert.deepEqual(sends.mock.calls[0]!.arguments[1], payload("First draft").args);
  await assert.rejects(withProviderDispatch(() => {}, undefined,
    () => broker.client.call("composio.callTool", call), undefined, true), /requires a person/);
  assert.equal(prompts.length, 1);
  assert.equal(sends.mock.callCount(), 1);
});

it("a catalog read has one scoped inline permission and a mixed batch cannot reuse it", async t => {
  const prompts: string[] = [];
  const broker = startTestBroker({
    reviewPermissionForTest: async p => { prompts.push(JSON.stringify(p)); return p.onceOnly ? "deny" : "always"; },
    confirmHostPermission: async () => assert.fail("Unexpected native prompt"),
  });
  t.after(broker.close);
  const sends = t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "Read", structured: {} }));
  const read = payload("query", "GMAIL_FETCH_EMAILS");
  await broker.client.call("composio.callTool", read);
  await broker.client.call("composio.callTool", read);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /GMAIL_FETCH_EMAILS/);
  read.args.tools.push(...payload("Write").args.tools);
  await assert.rejects(broker.client.call("composio.callTool", read), /declined/);
  assert.equal(sends.mock.callCount(), 2);
});

it("a saved read covers schedules for the enrolled account, unless its card said interactive use only", async t => {
  const prompts: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { prompts.push(JSON.stringify(p)); return "always"; } });
  t.after(broker.close);
  t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "Read", structured: {} }));
  broker.vault.writeBlob("policy:dispatch:v2", []);
  broker.vault.writeBlob("composio:oauth", { enrollment: 1 });
  const read = payload("query", "GMAIL_FETCH_EMAILS");
  const run = (id: string, automatic: boolean) => withScheduledDispatch(id + "." + "1".repeat(64), automatic,
    () => broker.client.call("composio.callTool", read));
  await assert.rejects(run("task", true), /manually/);
  await broker.client.call("composio.callTool", read);
  // Rows from before schedules were part of the choice have no reach. They keep the limit their card showed.
  const { grants } = broker.broker["transactions"];
  const scope = grants.reads.composio({ slug: "GMAIL_FETCH_EMAILS", account: "ca_fixture", args: {} })!;
  const [row] = broker.vault.readBlob<{ digest: string; permission: DispatchPermission }[]>("policy:dispatch:v2")!;
  const old = { ...row!, digest: digest([scope.scope, null, scope.enrollment()]), permission: { ...row!.permission, reach: undefined } };
  broker.vault.writeBlob("policy:dispatch:v2", [old]);
  await broker.client.call("composio.callTool", read);
  assert.equal(prompts.length, 1);
  await assert.rejects(run("task", true), /manually/);
  await run("task", false);
  await run("task", true);
  await run("other", true);
  assert.equal(grants.snapshot().saved.length, 1, "the wider choice replaces the old one");
  read.args.tools[0]!.connected_account_id = "ca_other";
  await assert.rejects(run("task", true), /manually/);
  read.args.tools[0]!.connected_account_id = "ca_fixture";
  broker.vault.writeBlob("composio:oauth", { enrollment: 2 });
  await assert.rejects(run("task", true), /manually/);
  assert.equal(prompts.length, 2);
  const stored = JSON.stringify(broker.vault.readBlob("policy:dispatch:v2"));
  assert.doesNotMatch(stored, /ca_fixture|query/);
  await assert.rejects(broker.client.call("vault.getFlag", { key: "policy:dispatch:v2" }), /not allowed/);
});

it("managed credentials without a recognized format and unknown operations never reach dispatch", async t => {
  const broker = startTestBroker({ confirmHostPermission: async () => assert.fail("Unexpected prompt") });
  t.after(broker.close);
  await broker.vault.writeSecret("fixture", "opaque-fixture-unique-value");
  await assert.rejects(broker.client.call("composio.callTool", payload("opaque-fixture-unique-value")), /managed credential/);
  broker.vault.writeBlob("garmin:auth", { apiKey: "opaque-device-key", region: "global" });
  assert.throws(() => checkApplicationData({ bodyBase64: Buffer.from("opaque-device-key").toString("base64") }, broker.vault), /managed credential/);
  await assert.rejects(broker.client.call("composio.callTool", payload("opaque%252Ddevice%252Dkey")), /managed credential/);
  await assert.rejects(broker.client.call("composio.callTool", payload("text", "UNKNOWN_FIXTURE")), /Unclassified/);
});

it("finds every kind of saved credential in outgoing content", async t => {
  const broker = startTestBroker({ confirmHostPermission: async () => assert.fail("Unexpected prompt") });
  t.after(broker.close);
  const { vault } = broker;
  const opaque = (name: string) => createHash("sha256").update("synthetic " + name).digest("base64url").slice(0, 30);
  const saved = Object.fromEntries(["mcp", "env", "endpoint", "telebeeKey", "telebeeAccess", "telebeeRefresh"].map(name => [name, opaque(name)]));
  const privateUrl = "https://mcp.example.test/connect/" + saved.endpoint;
  const privateEndpoint = encodeStoredEndpoint(privateUrl), publicEndpoint = encodeStoredEndpoint("https://mcp.example.test/mcp");
  await vault.writeSecret("mcp:one", encodeHttpSecret("https://mcp.example.test/mcp", saved.mcp!));
  await vault.writeSecret("mcp_env:one", JSON.stringify({ v: 2, command: "node", args: ["server.js"], env: { SERVICE_LOGIN: saved.env, MODE: "test" } }));
  await vault.writeSecret("mcp_endpoint:one", privateEndpoint.encoded);
  await vault.writeSecret("mcp_endpoint:two", publicEndpoint.encoded);
  await vault.writeSecret("mcp_endpoint:three", encodeStoredEndpoint("https://docs.example.test/v1/docs-server/mcp/").encoded);
  vault.writeBlob("telebee:auth", { mode: "api-key", enrollment: "fixture-enrollment", apiKey: saved.telebeeKey, accessToken: saved.telebeeAccess, refreshToken: saved.telebeeRefresh });
  for (const [name, value] of Object.entries({ ...saved, endpoint: privateUrl })) {
    for (const text of [`Notes: ${value}.`, encodeURIComponent(value)]) {
      assert.throws(() => checkApplicationData({ text }, vault), /managed credential/, name);
    }
    await assert.rejects(broker.client.call("composio.callTool", payload(value)), /managed credential/, name);
  }
  // Addresses, commands and handles are not secrets. Requests to the server itself carry some of them.
  checkApplicationData({ url: "https://mcp.example.test/mcp", endpointKey: privateEndpoint.endpointKey, serverId: "one",
    text: "node server.js in test mode, fixture-enrollment, https://mcp.example.test/ and https://docs.example.test/v1/docs-server/mcp/" }, vault);
});

it("cart changes require inline review and cannot execute unattended", async t => {
  const prompts: string[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => {
    assert.equal(p.onceOnly, true);
    prompts.push(p.category);
    return "deny";
  } });
  t.after(broker.close);
  const request = { name: "create_cart", args: { shop: "merchant.example",
    cart: { line_items: [{ item: { id: "v1" }, quantity: 1 }] } } };
  const call = () => broker.client.call("shop.callTool", request);
  await assert.rejects(withProviderDispatch(() => {}, undefined, call, undefined, true), /requires a person/);
  await assert.rejects(call(), /declined/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /merchant.example/);
});

it("each one-use broker action uses only its signed inline queue and cannot save or outlive a cancelled request", async t => {
  const { TransactionReview } = await import("../server/broker/transaction.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const broker = startTestBroker({ confirmHostPermission: async () => assert.fail("Unexpected native popup") });
  t.after(broker.close);
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected network access"));
  const cards: DispatchPermission[] = [];
  const review: InstanceType<typeof TransactionReview> = new TransactionReview({
    revision: 0,
    confirmTransaction: async (message, signal) => {
      assert.ok(signal);
      await review.grants.reviewOnce(message, signal);
    },
  }, broker.vault, { changed: p => { if (p) cards.push(p); } });
  const abort = new AbortController();
  const { signal } = abort;
  const perform = (op: () => Promise<void>) => review.grants.run(
    { type: "req", id: 1, chatId: "review", method: "connector.dispatch" }, channel, signal, op);
  const connector = (method: string, args: Record<string, unknown>) =>
    () => review.connector(method, args, signal, false, Date.now() + 60_000);
  const tasks = [
    ...["imap-mail", "caldav-calendar", "mac-calendar"].map(app =>
      () => review.direct("write", { app, args: { text: "fixture" } }, "owner", signal, false, Date.now() + 60_000)),
    ...["telegram.reply", "slackChannel.reply"].map(label =>
      () => review.confirm(label, { target: "fixture", text: "message" }, signal, false)),
    () => review.browser("https://example.org", { op: "type", text: "fixture" }, signal, { scopeId: "fixture", sessionActions: false, refs: new Map() }),
    connector("composio.callTool", payload("fixture")),
    connector("composio.transferBegin", { session: "fixture", plan: { target: "fixture" } }),
    connector("mcpHttp.op", { action: "callTool", serverId: "fixture" }),
    connector("shop.callTool", { name: "create_cart", args: { shop: "merchant.example",
      cart: { line_items: [{ item: { id: "v1" }, quantity: 1 }] } } }),
  ];
  for (const [index, op] of tasks.entries()) {
    const pending = perform(op);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cards.length, index + 1);
    const permission = cards[index]!;
    assert.equal(permission.chatId, "review");
    assert.equal(permission.onceOnly, true);
    const decide = (action: string) => review.grants.decide({ action, permission });
    assert.equal((await decide("always")).permissionUpdated, false);
    assert.equal((await decide("once")).permissionUpdated, true);
    await pending;
    assert.equal((await decide("once")).permissionUpdated, false);
    assert.equal(review.grants.snapshot().pending, null);
  }
  const cancelled = assert.rejects(perform(tasks[0]!), /declined|abort/i);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cards.length, tasks.length + 1);
  abort.abort();
  await cancelled;
  assert.equal((await review.grants.decide({ action: "once", permission: cards.at(-1) })).permissionUpdated, false);
  assert.equal(review.grants.snapshot().pending, null);
});

it("a changed enrollment during the inline review invalidates the reviewed request", async t => {
  const broker = startTestBroker({ reviewPermissionForTest: async () => {
    broker.vault.writeBlob("composio:oauth", { generation: "replacement" });
    return "once";
  } });
  t.after(broker.close);
  const sends = t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => assert.fail("Unexpected send"));
  broker.vault.writeBlob("composio:oauth", { generation: "initial" });
  await assert.rejects(broker.client.call("composio.callTool", payload("Draft")), /changed|replaced|expired/);
  assert.equal(sends.mock.callCount(), 0);
});

it("encoded credentials stop at the broker even for read operations and without provenance", async t => {
  const broker = startTestBroker({ confirmHostPermission: async () => assert.fail("No credential approval") });
  t.after(broker.close);
  const key = "sk-proj-" + createHash("sha256").update("synthetic broker test").digest("hex");
  const url = "https://api.example.test/?q=" + key.replaceAll("-", "%252D");
  assert.equal(credentialFinding({ url }), "credential");
  assert.throws(() => checkApplicationData({ bodyBase64: Buffer.from(key).toString("base64") }), /credential/);
  assert.throws(() => transactionPreview("Write", { text: "x".repeat(3200) }), /too large/);
  await assert.rejects(broker.client.call("composio.callTool", payload(url, "GMAIL_FETCH_EMAILS")), /credential/);
});

it("neither a forged whole-file digest nor a split credential can upload a single byte", async () => {
  const transfers = new FileTransfers(async () => assert.fail("Attachment left the broker before verification"));
  const digest = (part: Buffer) => createHash("sha256").update(part).digest("hex");
  const signal = new AbortController().signal;
  for (const altered of [true, false]) {
    const chunks = [Buffer.from(" ".repeat(FILE_CHUNK_BYTES - 8) + "sk-proj-"), Buffer.from("1234567890abcdefghijklmnop")];
    const bytes = Buffer.concat(chunks);
    const plan = {
      app: "onedrive", accountId: "ca_fixture", connectedAt: 1, chatId: "fixture", selector: "connected_account_id",
      fields: { folder: "/Documents", conflict_behavior: "fail" },
      files: [{ name: "report.txt", file_id: "art_0000000000000010", mimetype: "text/plain", bytes: bytes.length,
        sha256: digest(altered ? Buffer.from("different") : bytes) }],
    };
    const id = transfers.begin(plan, "upload", [chunks.map(digest)]);
    try {
      for (const [index, chunk] of chunks.entries()) {
        await transfers.advance({ id, action: "write", index: 0, offset: index * FILE_CHUNK_BYTES,
          encoded: chunk.toString("base64") }, signal);
      }
      await assert.rejects(transfers.advance({ id, action: "seal", index: 0 }, signal), altered ? /Invalid/ : /credential/);
      await assert.rejects(transfers.advance({ id, action: "deliver" }, signal), /Invalid/);
    } finally { await transfers.close(id); }
  }
});

it("legacy trust is cleared once and reauthorized model categories belong to one provider", async () => {
  const { LOCAL_USER, resetUser, user, _reloadFromDiskForTest, flush } = await import("../server/store/db.ts");
  const { modelDisclosureRules, setModelDisclosureSensitive } = await import("../server/store/model-context.ts");
  const state = resetUser(LOCAL_USER);
  delete state.disclosureVersion;
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  state.settings.composioDisclosure = { policy: "trust", scheduledPolicy: "trust" };
  state.connections[0]!.disclosurePolicy = "trust";
  flush();
  _reloadFromDiskForTest();
  const migrated = user(LOCAL_USER);
  assert.equal(migrated.disclosureVersion, 2);
  assert.equal(migrated.settings.modelDisclosure, undefined);
  assert.equal(migrated.settings.composioDisclosure?.scheduledPolicy, "ask");
  assert.ok(migrated.connections.every(connection => connection.disclosurePolicy !== "trust"));
  setModelDisclosureSensitive(LOCAL_USER, "trust", "fixture");
  _reloadFromDiskForTest();
  assert.equal(modelDisclosureRules(user(LOCAL_USER), "fixture").sensitive, "trust");
  assert.equal(modelDisclosureRules(user(LOCAL_USER), "other").sensitive, "ask");
});

it("broker model permissions ask once per model and credential enrollment", async t => {
  const { TransactionReview } = await import("../server/broker/transaction.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const broker = startTestBroker();
  t.after(broker.close);
  const prompts: string[] = [];
  const start = () => new TransactionReview({ revision: 0, confirmTransaction: async () => assert.fail("No native popup") }, broker.vault, {
    changed() {}, reviewForTest: async p => { prompts.push(JSON.stringify(p)); return "always"; },
  });
  let review = start();
  const channel = new ProviderCheckChannel(() => assert.fail("No runtime authority requested"));
  const signal = new AbortController().signal;
  const request = (purpose?: "memory" | "schedule-draft", image = false) =>
    review.grants.run({ type: "req", id: 1, method: purpose ? "llm.completeSimple" : "llm.streamSimple", purpose }, channel, signal,
      () => review.model("google", "fixture", { messages: [{ type: image ? "image" : "text" }] }, signal, purpose ? "completion" : "chat"));
  await broker.vault.writeSecret("google", "synthetic-model-enrollment");
  await request();
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 365 * 86_400_000);
  review = start();
  await request();
  clock.mock.restore();
  assert.equal(prompts.length, 1, "a saved grant survives a fresh broker instance and a year of inactivity");
  await request("memory");
  await request("schedule-draft");
  await request(undefined, true);
  assert.equal(prompts.length, 1);
  await broker.vault.writeSecret("google", "synthetic-model-replacement");
  await request();
  assert.equal(prompts.length, 2);
  assert.equal(review.grants.snapshot().saved.filter(row => row.model).length, 1);
});

it("revoking broker grants while a confirmation is open prevents persistence and sending", async t => {
  const { BrokerGrants } = await import("../server/broker/grants.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const broker = startTestBroker();
  t.after(broker.close);
  const host = { revision: 0, confirmTransaction: async () => {} };
  const grants = new BrokerGrants(broker.vault, host, {
    changed() {}, reviewForTest: async () => { await host.confirmTransaction(); return "always"; },
  });
  const channel = new ProviderCheckChannel(() => assert.fail("No runtime authority requested"));
  const scope = { provider: "fixture", purpose: "read", category: "mail" };
  const signal = new AbortController().signal;
  t.mock.method(host, "confirmTransaction", async () => {
    await grants.run({ type: "req", id: 2, method: "sessions.verifyRequest" }, channel, signal, async () => grants.revoke());
  });
  await assert.rejects(grants.run({ type: "req", id: 1, method: "connector.dispatch" }, channel, signal, () =>
    grants.require(scope, () => "enrollment", signal)), /changed/);
  assert.ok(!broker.vault.readBlob<unknown[]>("policy:dispatch:v2")?.length);
});

it("paired inline consent binds the visible scope, survives Settings edits and can be individually revoked", { timeout: 15000 }, async t => {
  const { Hono } = await import("hono");
  const { announcePermission, sessionRoutes } = await import("../server/routes/session.ts");
  const { settingsRoutes } = await import("../server/routes/settings.ts");
  const { PORT, sameOriginOnly, sessionOnly } = await import("../server/security/gate.ts");
  const { pairTestBrowser } = await import("./helpers/signed-request.ts");
  const broker = startTestBroker({ interactivePermissions: true, confirmHostPermission: async () => assert.fail("No native popup") });
  t.after(broker.close);
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", settingsRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  t.after(broker.client.onHostEvent((event, payload) => {
    if (event === "permissions_changed") announcePermission(payload?.permission as DispatchPermission | null);
  }));
  const openStream = async () => {
    const ticket = await (await browser.request("/api/events/ticket", { method: "POST" })).json() as { ticket: string };
    const res = await app.request(browser.origin + "/api/events?ticket=" + ticket.ticket, {
      headers: { host: browser.host, origin: browser.origin, cookie: browser.cookie },
    });
    assert.equal(res.status, 200);
    const stream = res.body!.getReader();
    t.after(async () => { await stream.cancel(); });
    return async () => {
      const { value } = await stream.read();
      return JSON.parse(new TextDecoder().decode(value).replace(/^data:\s*/, ""));
    };
  };
  const events = await openStream();
  assert.equal((await events()).pendingPermission, null);
  const path = "/api/permissions/dispatch";
  const list = async () => (await browser.request(path)).json() as Promise<DispatchPermissions>;
  const decide = (action: string, permission: DispatchPermission) => browser.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, permission }),
  });
  const changed = () => new Promise<void>(resolve => {
    const off = broker.client.onHostEvent(event => { if (event === "permissions_changed") { off(); resolve(); } });
  });
  const sends = t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "Read", structured: {} }));
  const read = () => broker.client.call("composio.callTool", payload("private query", "GMAIL_FETCH_EMAILS"));
  const ready = changed();
  const first = read();
  await ready;
  const permission = (await list()).pending!;
  assert.deepEqual(await events(), { type: "permissions.changed", pendingPermission: permission });
  const reconnect = await openStream();
  assert.deepEqual((await reconnect()).pendingPermission, permission);
  assert.match(permission.account!, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(JSON.stringify(permission), /private query|ca_fixture/);
  assert.equal((await decide("always", { ...permission, category: "different" })).status, 409);
  assert.equal((await decide("invalid", permission)).status, 409);
  assert.equal(sends.mock.callCount(), 0);
  assert.equal((await decide("once", permission)).status, 200);
  await first;
  assert.deepEqual(await reconnect(), { type: "permissions.changed", pendingPermission: null });
  assert.deepEqual(await list(), { pending: null, saved: [], unconfirmed: { chats: [], schedules: [], edits: [] } });
  const next = changed();
  const concurrent = Promise.all([read(), read()]);
  await next;
  const second = (await list()).pending!;
  assert.notEqual(second.id, permission.id);
  assert.equal((await decide("always", permission)).status, 409);
  assert.equal((await decide("always", second)).status, 200);
  await concurrent;
  // The saved row names the account it covers, not the one operation that happened to ask.
  const [kept] = (await list()).saved;
  const { chatId: _chat, ...shown } = second;
  assert.deepEqual(kept, { ...shown, app: "gmail", account: second.account!.replace(" · GMAIL_FETCH_EMAILS", "") });
  const run = (automatic: boolean) => withScheduledDispatch("fixture." + "a".repeat(64), automatic, read);
  await run(false);
  assert.equal((await browser.request("/api/settings", { method: "PATCH", body: JSON.stringify({ theme: "dark" }),
    headers: { "content-type": "application/json" } })).status, 200);
  assert.deepEqual((await list()).saved, [kept]);
  await read();
  await run(true);
  assert.equal(sends.mock.callCount(), 6);
  assert.equal((await decide("revoke", kept!)).status, 200);
  assert.deepEqual(await list(), { pending: null, saved: [], unconfirmed: { chats: [], schedules: [], edits: [] } });
  await assert.rejects(run(true), /manually/);
  const last = changed();
  const rejected = assert.rejects(read(), /declined/);
  await last;
  assert.equal((await decide("deny", (await list()).pending!)).status, 200);
  await rejected;
  assert.equal(sends.mock.callCount(), 6);

  const readyWrite = changed();
  const send = withChatDispatch("first", () => broker.client.call("composio.callTool", payload("Send draft")));
  await readyWrite;
  const review = (await list()).pending!;
  assert.equal(review.onceOnly, true);
  assert.equal(review.chatId, "first");
  assert.match(review.category, /Send draft/);
  assert.equal((await decide("always", review)).status, 409);
  assert.equal((await decide("once", { ...review, category: "Other draft" })).status, 409);
  assert.equal(sends.mock.callCount(), 6);
  assert.equal((await decide("once", review)).status, 200);
  await send;
  assert.equal((await decide("once", review)).status, 409);
  assert.deepEqual(await list(), { pending: null, saved: [], unconfirmed: { chats: [], schedules: [], edits: [] } });
  assert.equal(sends.mock.callCount(), 7);
});

it("provider-specific settings survive switching, restarting and revoking another provider", async () => {
  const { LOCAL_USER, resetUser, user, _reloadFromDiskForTest, flush } = await import("../server/store/db.ts");
  const { modelDisclosureRules, clearModelDisclosureRules } = await import("../server/store/model-context.ts");
  const { connectionRoutes } = await import("../server/routes/connections.ts");
  const state = resetUser(LOCAL_USER);
  state.settings.defaultModel = { provider: "fixture-a", id: "small" };
  const path = "/connections/model-context";
  const pinned = path + "?provider=fixture-b";
  const put = async (target: string, category: string, policy: string) => {
    const response = await connectionRoutes.request(target, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ category, policy }) });
    assert.equal(response.status, 200);
  };
  await put(path, "memory", "allow");
  await put(path, "sensitive", "trust");
  await put(pinned, "files", "allow");
  const a = { memory: "allow", tools: "ask", files: "ask", images: "ask", sensitive: "trust" };
  const b = { memory: "ask", tools: "ask", files: "allow", images: "ask", sensitive: "ask" };
  assert.deepEqual(await (await connectionRoutes.request(path)).json(), a);
  assert.deepEqual(await (await connectionRoutes.request(pinned)).json(), b);
  state.settings.defaultModel = { provider: "fixture-b", id: "large" };
  flush();
  _reloadFromDiskForTest();
  assert.deepEqual(modelDisclosureRules(user(LOCAL_USER)), b);
  assert.deepEqual(modelDisclosureRules(user(LOCAL_USER), "fixture-a"), a);
  clearModelDisclosureRules(LOCAL_USER, "fixture-a");
  assert.deepEqual(modelDisclosureRules(user(LOCAL_USER)), b);
  assert.equal(modelDisclosureRules(user(LOCAL_USER), "fixture-a").sensitive, "ask");
  assert.equal((await connectionRoutes.request(pinned, { method: "DELETE" })).status, 200);
  assert.equal(modelDisclosureRules(user(LOCAL_USER)).files, "ask");
});

it("paired Send and OpenBudget choices reach the broker once and preserve read boundaries", { timeout: 15000 }, async t => {
  const { Hono } = await import("hono");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { PORT, sameOriginOnly, sessionOnly, commitSignedBrokerAction } = await import("../server/security/gate.ts");
  const { pairTestBrowser } = await import("./helpers/signed-request.ts");
  const { BrokerOpenBudget } = await import("../server/broker/openbudget.ts");
  const { normalizeContext } = await import("@earendil-works/pi-ai");
  const prompts: DispatchPermission[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { prompts.push(p); return "deny"; } });
  t.after(broker.close);
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  for (const path of ["/api/chats/:id/messages", "/api/chats/:id/decisions", "/api/plugins/openbudget/permissions"]) {
    app.on(["POST", "PATCH"], path, async c => { await commitSignedBrokerAction(c, true); return c.json({ ok: true }); });
  }
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const signed = async (path: string, body: object) => {
    const result = await browser.request("/api/" + path, { method: path.startsWith("plugins") ? "PATCH" : "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(result.status, 200, await result.text());
  };
  const chatId = "chat-fixture";
  const pi = broker.broker["piModels"];
  t.mock.method(pi, "getModel", (provider: string, id: string) => ({ provider, id }));
  const calls = t.mock.method(pi, "streamSimple", () => ({
    async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "ok" }; },
    async result() { return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }; },
  }));
  await broker.vault.writeSecret("google", "synthetic-model-key");
  const destination = { provider: "google", id: "test-model" };
  const text = "Summarize this conversation";
  const send = (extra = {}) => signed("chats/" + chatId + "/messages", { text, destination, ...extra });
  const model = (chat = chatId, message = text, modelId = destination.id, history: object[] = []) =>
    withChatDispatch(chat, () => broker.client.call("llm.streamSimple", {
      providerId: "google", modelId, context: { messages: [...history, ...normalizeContext({
        systemPrompt: "Fixture", messages: [{ role: "user", content: "Local time\n\n" + message, timestamp: 0 }],
      }).messages] },
    }));
  await send();
  await model();
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(prompts.length, 0);
  await assert.rejects(model(), /declined/);
  assert.equal(prompts[0]?.chatId, chatId);
  await send();
  await assert.rejects(model("different"), /declined/);
  await assert.rejects(model(chatId, "changed"), /declined/);
  await send();
  await assert.rejects(model(chatId, text, "other-model"), /declined/);
  await send();
  await assert.rejects(model(chatId, text, destination.id, [{ role: "toolResult", content: "result" }]), /declined/);
  await send({ attachments: [{ name: "example.txt" }] });
  await assert.rejects(model(), /declined/);
  await send();
  await broker.vault.writeSecret("google", "new-synthetic-model-key");
  await assert.rejects(model(), /declined/);
  assert.equal(calls.mock.callCount(), 1);
  assert.deepEqual(await broker.client.call("permissions.list"), { pending: null, saved: [] });

  const enrollment = "synthetic-enrollment";
  broker.vault.writeBlob("openbudget:oauth", { enrollment });
  const reads = t.mock.method(BrokerOpenBudget.prototype, "callTool", async () => "fixture");
  const holdings = "search_investment_holdings";
  const read = (name: string, args = {}, chat = chatId, account = enrollment) => withChatDispatch(chat,
    () => broker.client.call("openbudget.callTool", { name, args, enrollment: account }));
  const decide = (always: boolean) => signed("chats/" + chatId + "/decisions", {
    partId: "fixture", decision: "approve", via: "click", always,
    openBudgetRead: { operation: holdings, arguments: { ticker: "EXMP" }, policyKey: "investmentReadPolicy" },
  });
  await decide(false);
  await assert.rejects(read(holdings, { ticker: "OTHER" }), /declined/);
  await read(holdings, { ticker: "EXMP" });
  await assert.rejects(read(holdings, { ticker: "EXMP" }), /declined/);
  await decide(true);
  await Promise.all([read(holdings), read(holdings, { ticker: "EXMP" }), read("search_investment_transactions"),
    read("list_available_investment_categories", {}, "second-chat")]);
  await assert.rejects(read("list_accounts"), /declined/);
  const scheduled = (name: string) => withScheduledDispatch("job." + "a".repeat(64), true, () => read(name));
  await scheduled(holdings);
  await assert.rejects(scheduled("list_accounts"), /manually/);
  const settings = (values: object) => signed("plugins/openbudget/permissions", { readVersion: "fixture", ...values });
  await settings({ readPolicy: "allow" });
  await read("list_accounts");
  await read("search_transactions");
  await settings({ investmentReadPolicy: "each" });
  await assert.rejects(read(holdings), /declined/);
  await read("list_accounts");
  await settings({ investmentReadPolicy: "allow" });
  await read(holdings);
  const snapshot = await broker.client.call<DispatchPermissions>("permissions.list");
  assert.deepEqual(snapshot.saved.map(row => row.category), ["Bank records", "Investment records"]);
  assert.ok(snapshot.saved.every(row => !row.chatId));
  broker.vault.writeBlob("openbudget:oauth", { enrollment: "replacement" });
  await assert.rejects(read(holdings, {}, chatId, "replacement"), /declined/);
  assert.equal(reads.mock.callCount(), 10);
});

it("one interactive Always allow covers concurrent OpenBudget investment reads across chats and token rotation", async t => {
  const { BrokerOpenBudget } = await import("../server/broker/openbudget.ts");
  const prompts: DispatchPermission[] = [];
  const broker = startTestBroker({ reviewPermissionForTest: async p => { prompts.push(p); return "always"; } });
  t.after(broker.close);
  const enrollment = "fixture-account";
  broker.vault.writeBlob("openbudget:oauth", { enrollment });
  t.mock.method(BrokerOpenBudget.prototype, "callTool", async () => "fixture");
  const read = (chatId: string, name: string) => withChatDispatch(chatId,
    () => broker.client.call("openbudget.callTool", { name, args: {}, enrollment }));
  await Promise.all([read("one", "search_investment_holdings"), read("one", "search_investment_transactions")]);
  broker.vault.writeBlob("openbudget:oauth", { enrollment, accessToken: "rotated-fixture" });
  await read("two", "list_available_investment_categories");
  await read("two", "search_investment_holdings");
  assert.deepEqual(prompts.map(p => [p.chatId, p.category]), [["one", "Investment records"]]);
  await read("two", "list_accounts");
  assert.equal(prompts[1]?.category, "Bank records");
});

it("a signed page, domain, query, search or trust choice never asks for a second confirmation", async t => {
  const { pairedReadFixture } = await import("./helpers/paired-read.ts");
  const { broker, sign, prompts, list } = await pairedReadFixture(t);
  const initial = await list();
  assert.equal(initial.pending, null);
  const state = () => broker.client.call<{ webPermissions: { kind: string; value?: string }[] }>("web.initialize", { apps: [] });
  await state();
  for (const kind of ["domain", "page", "searches", "query"]) {
    const page = kind === "page" || kind === "domain";
    const operation = page ? "web_fetch" : "web_search";
    const route = "connections/built-in/" + operation + "/permissions";
    const url = "https://docs.example.org/guide";
    const stage = (chat: string, other = false) => broker.client.call<{ id: string; details: string; automatic: boolean }>("web.stage", {
      operation, chat, request: page ? { url: other ? url + "/next" : url } : { query: other ? "oranges" : "orchards" },
    });
    const first = await stage("first");
    assert.equal(first.automatic, false);
    const click = { partId: first.id, decision: "approve", via: "click", always: true,
      webPermissionKind: kind, displayedHash: createHash("sha256").update(first.details).digest("hex") };
    for (const invalid of [{ ...click, via: "voice" }, { ...click, displayedHash: "0".repeat(64) },
      { ...click, webPermissionKind: page ? "searches" : "domain" }]) {
      await sign("chats/first/decisions", invalid);
      assert.deepEqual((await state()).webPermissions, []);
    }
    await sign("chats/first/decisions", click);
    const grants = (await state()).webPermissions;
    assert.deepEqual(grants.map(entry => entry.kind), [kind]);
    if (kind === "domain") assert.equal(grants[0]?.value, new URL(url).origin);
    await sign(route, { disclosurePolicy: "trust" }, "PATCH");
    assert.equal((await stage("next")).automatic, true, kind);
    assert.equal((await stage("next", true)).automatic, kind === "domain" || kind === "searches", kind);
    await sign(route, { kind, allow: false, value: grants[0]?.value }, "PATCH");
    await sign("chats/first/decisions", click);
    assert.deepEqual((await state()).webPermissions, [], "stale click must not restore revoked access");
    assert.equal((await stage("next")).automatic, false);
    await sign(route, { kind, allow: true, value: page ? kind === "domain" ? new URL(url).origin : url : "orchards" }, "PATCH");
    assert.equal((await stage("next")).automatic, true);
    await sign(route, { kind, allow: false, value: grants[0]?.value }, "PATCH");
    await sign(route, { disclosurePolicy: "ask" }, "PATCH");
  }
  assert.deepEqual(prompts, []);
  assert.deepEqual(await list(), initial);
});

it("exhaustive trust graph for signed web access and disclosure", async t => {
  const { BUILT_IN_CONNECTORS } = await import("../shared/types/settings.ts");
  const { pairedReadFixture } = await import("./helpers/paired-read.ts");
  const { broker, sign, prompts } = await pairedReadFixture(t);
  assert.deepEqual(BUILT_IN_CONNECTORS, { web_search: ["searches", "query"], web_fetch: ["domain", "page"] });
  await broker.client.call("web.initialize", { apps: [] });
  let edges = 0;
  for (const operation of ["web_fetch", "web_search"] as const) {
    const fetch = operation === "web_fetch";
    const route = "connections/built-in/" + operation + "/permissions";
    const origin = "https://docs.example.org";
    const url = origin + "/guide";
    const set = async (bit: number, allow: boolean) => {
      if (bit === 2) return sign(route, { disclosurePolicy: allow ? "trust" : "ask" }, "PATCH");
      const kind = BUILT_IN_CONNECTORS[operation][bit];
      // The UI revokes a saved page/query by its opaque ID, never its private text.
      const saved = await broker.client.call<{ webPermissions: { kind: string; value?: string }[] }>("web.initialize", { apps: [] });
      const value = allow ? bit === 0 ? fetch ? origin : undefined : fetch ? url : "orchards"
        : saved.webPermissions.find(entry => entry.kind === kind)?.value;
      return sign(route, { kind, allow, value }, "PATCH");
    };
    for (let mask = 0; mask < 8; mask++) {
      for (let i = 0; i < 3; i++) await set(i, !!(mask & (1 << i)));
      for (let i = 0; i < 3; i++) {
        for (const allow of [true, false]) {
          const next = allow ? mask | (1 << i) : mask & ~(1 << i);
          await set(i, allow);
          for (const exact of [true, false]) {
            const request = fetch ? { url: exact ? url : url + "/other" } : { query: exact ? "orchards" : "oranges" };
            // Known private text always needs both disclosure and access.
            const staged = await broker.client.call<{ automatic: boolean; id: string }>("web.stage", {
              operation, request, chat: "next", sensitiveMatch: true,
            });
            const access = !!(next & 1) || (exact && !!(next & 2));
            assert.equal(staged.automatic, access && !!(next & 4), JSON.stringify({ operation, mask, i, allow, exact }));
            await broker.client.call("web.discard", { id: staged.id });
          }
          edges++;
          if (mask !== next) await set(i, !allow);
        }
      }
    }
    for (let i = 0; i < 3; i++) await set(i, false);
  }
  assert.equal(edges, 96);
  assert.deepEqual(prompts, []);
  t.diagnostic("2 web tools, 8 states each, 96 signed edits, 192 staged requests");
});

it("broker browser open asks once with a redacted preview for JWT-only URLs and hard-refuses non-JWT or vault secrets", async t => {
  const b64u = (v: string) => Buffer.from(v).toString("base64url");
  const jwt = [b64u('{"alg":"HS256"}'), b64u('{"sub":"fixture_0001"}'), b64u("A1b2C3d4E5f6G7h8I9j0K1l2")].join(".");
  const jwtUrl = `https://survey.example.test/respond?token=${jwt}#form`;
  const apiKey = ["sk-", "proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("");
  const broker = startTestBroker();
  t.after(broker.close);

  const previews: string[] = [];
  const review = new TransactionReview(
    {
      revision: 0,
      confirmTransaction: async (message) => {
        previews.push(message);
      },
    },
    broker.vault,
    { changed() {} },
  );
  const page = { scopeId: "scope_fixture", sessionActions: false, refs: new Map() };
  const signal = AbortSignal.timeout(2000);

  await review.browser(jwtUrl, { op: "open", url: jwtUrl }, signal, page);
  assert.equal(previews.length, 1);
  assert.match(previews[0]!, /Open signed link in browser/);
  assert.match(previews[0]!, /https:\/\/survey\.example\.test\/respond/);
  assert.match(previews[0]!, /JWT redacted/);
  assert.equal(previews[0]!.includes(jwt), false);

  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected network access"));
  await assert.rejects(
    review.grants.run(
      { type: "req", id: 2, chatId: "review", method: "connector.dispatch", unattended: true },
      channel,
      signal,
      () => review.browser(jwtUrl, { op: "open", url: jwtUrl }, signal, page),
    ),
    /person/i,
  );

  await assert.rejects(
    review.browser("https://survey.example.test", { op: "open", url: `https://survey.example.test/?key=${apiKey}` }, signal, page),
    /Remove the credential/,
  );
  await broker.vault.writeSecret("openai", apiKey);
  await assert.rejects(
    review.browser(jwtUrl, { op: "open", url: `${jwtUrl}&k=${apiKey}` }, signal, page),
    /credential/i,
  );
  assert.equal(previews.length, 1);
});
