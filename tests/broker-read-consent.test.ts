import assert from "node:assert/strict";
import { it } from "node:test";
import { withScheduledDispatch } from "../server/broker/client.ts";
import { pairedReadFixture as fixture } from "./helpers/paired-read.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { user, LOCAL_USER } from "../server/store/db.ts";

it("signed IMAP Always allow in Connections covers search, read and batch reads across chats", { timeout: 10000 }, async t => {
  const { broker, change, calls, read, prompts, list, other, enroll } = await fixture(t);
  await change("allow");
  await Promise.all([read(), read("read"), read("readBatch", "second"), read("search", "third", other)]);
  assert.equal(prompts.length, 0);
  assert.equal(calls.mock.callCount(), 4);
  assert.equal((await list()).saved.length, 2);
  await withScheduledDispatch("job." + "1".repeat(64), true, () => read());
  const replacement = await enroll("reader@example.test");
  await assert.rejects(read("search", "first", replacement), /declined/);
  await read("read", "first", other);
  await change("each");
  assert.deepEqual(await broker.client.call("permissions.list"), { pending: null, saved: [] });
  await assert.rejects(read("search", "second", other), /declined/);
});

it("one signed inline Always allow covers concurrent IMAP reads, persists, and can be revoked", { timeout: 10000 }, async t => {
  const { read, list, broker, sign, calls, account, conn } = await fixture(t, true);
  const waiting = new Promise<void>(resolve => {
    const off = broker.client.onHostEvent(event => { if (event === "permissions_changed") { off(); resolve(); } });
  });
  const first = read();
  await waiting;
  const permission = (await list()).pending!;
  assert.equal(permission.chatId, "first");
  assert.equal(permission.category, "Account data");
  const concurrent = Promise.all([first, read("read"), read("readBatch"), read("search", "other")]);
  await sign("permissions/dispatch", { action: "always", permission });
  await concurrent;
  await read("listFolders", "next");
  assert.equal(calls.mock.callCount(), 5);
  const snapshot = await list();
  assert.equal(snapshot.saved.length, 1);
  assert.equal(snapshot.saved[0]?.chatId, undefined);
  assert.deepEqual(conn.accountReadGrants, [{ accountId: account.id, connectedAt: account.connectedAt }]);
  await sign("permissions/dispatch", { action: "revoke", permission: snapshot.saved[0] });
  assert.deepEqual(await list(), { pending: null, saved: [] });
  assert.deepEqual(conn.accountReadGrants, []);
});

it("chat and single-use choices never become Always allow, even across retries and parallel calls", async t => {
  const { account, read, sign, list } = await fixture(t);
  const { createHash } = await import("node:crypto");
  const fingerprint = createHash("sha256").update(JSON.stringify(account.id)).digest("hex");
  const choose = (duration: string, extra = {}) => sign("chats/first/decisions", {
    decision: "approve", via: "click", partId: "read", ...extra,
    readAccess: { app: "imap-mail", fingerprint, connectedAt: account.connectedAt, duration },
  });
  await choose("once", { via: "voice", always: true });
  await assert.rejects(read(), /declined/);
  await choose("once");
  assert.equal((await Promise.allSettled([read(), read()])).filter(r => r.status === "fulfilled").length, 1);
  await choose("chat");
  await read();
  await read("readBatch");
  await assert.rejects(read("search", "second"), /declined/);
  assert.deepEqual((await list()).saved, []);
  const revoke = (id: string) => sign("connections/chat-reads", { kind: "connector", chatId: "first",
    grantKey: JSON.stringify(["imap-mail", id, account.connectedAt, 0, "chat"]) }, "DELETE");
  await revoke("other");
  await read();
  await revoke(account.id);
  await assert.rejects(read(), /declined/);
});

it("all registered account connectors use the same signed Settings, card, reuse and revoke contract", async t => {
  const { broker, sign, prompts, list } = await fixture(t);
  const { APP_IDS, isDirectApp } = await import("../shared/types/policy-primitives.ts");
  const { CATALOG_READ_TOOLS } = await import("../shared/connector-policy-tables.mjs");
  const { effectiveAccountScope } = await import("../server/connectors/composio/operations.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const { createHash } = await import("node:crypto");
  const { planAccountReads, saveAccountConsent } = await import("../server/connectors/read-policy.ts");
  const { commitConnectionPolicy } = await import("../server/connectors/connection-permissions.ts");
  const tx = broker.broker["transactions"];
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected provider challenge"));
  const signal = AbortSignal.timeout(25000);
  const chat = { id: "first", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null,
    running: false, waiting: null, pinned: false, memoryPaused: true, preview: "" };
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  const covered = new Set<string>();
  for (const app of APP_IDS) {
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    const accountId = isDirectApp(app) ? "local_primary" : "ca_fixture_primary";
    const connectedAt = 128;
    const email = "primary@example.test";
    const providerScope = effectiveAccountScope(app, {});
    const account = { app, id: "local_primary", connectedAt, email, status: "active", label: "Primary",
      composioId: isDirectApp(app) ? undefined : accountId };
    Object.assign(conn, { accounts: [account], state: "ready", connectedAt, userDisabled: false,
      live: true, disconnected: false, uninstalled: false, readPolicy: "each", accountReadGrants: [] });
    if (isDirectApp(app)) broker.vault.writeBlob("direct:accounts", [account]);
    const plan = () => planAccountReads([{ app, accountId, connectedAt, providerScope, label: email, operation: "read", args: {} }], [conn], chat);
    const review = plan().reviews[0];
    assert.ok(review?.accountConsent, app);
    const grant = review.accountConsent.grant;
    const route = "connections/" + app;
    const patch = (values: object) => sign(route, values, "PATCH");
    const ask = async () => {
      const fingerprint = createHash("sha256").update(JSON.stringify(accountId)).digest("hex");
      await sign("chats/first/decisions", { decision: "approve", via: "click", always: true, partId: "fixture",
        readAccess: { app, fingerprint, connectedAt, providerScope, duration: "once" } });
      saveAccountConsent(conn, review.accountConsent!);
      assert.equal(plan().reviews.length, 0, app);
    };
    const hosted = !isDirectApp(app);
    const operations = hosted ? CATALOG_READ_TOOLS[app] :
      app === "dropbox" ? ["list", "search", "read", "inspect", "versions", "sharing"] : app.includes("calendar") ? ["PROPFIND", "REPORT", "GET"] : ["search", "read", "readBatch", "listFolders", "attachment"];
    assert.ok(operations.length, app);
    const dispatch = (op: string, another = false) => tx.grants.run({ type: "req", id: 1, method: "connector.dispatch", chatId: "other" },
      channel, signal, () => hosted ? tx.connector("composio.callTool", {
        name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { tools: [{ tool_slug: op, connected_account_id: accountId,
          arguments: { ...(op === "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS" ? { response_detail: "minimal" } : {}), ...(another ? { user_id: "other@example.test" } : {}) } }] },
      }, signal, false, Date.now() + 5000) : tx.direct("read", { app, accountId, connectedAt, op }, email, signal, false, Date.now() + 5000));
    await ask();
    covered.add(app);
    // Drive's filesystem worker enforces its own host folder enrollment. It has no account RPC.
    if (app !== "icloud-drive") {
      assert.equal((await list()).saved.length, 1, app);
      for (const op of operations) {
        if (op === "GMAIL_GET_ATTACHMENT" || op === "GOOGLEDRIVE_DOWNLOAD_FILE") {
          await assert.rejects(dispatch(op), /read_attachments|read_files/, op);
        } else await dispatch(op);
      }
      if (providerScope) await assert.rejects(dispatch(operations[0]!, true), /declined/, app);
    } else assert.equal((await list()).saved.length, 0);
    await patch({ revokeAccountRead: grant });
    assert.equal(plan().reviews.length, 1, app);
    assert.equal((await list()).saved.length, 0, app);
    if (app !== "icloud-drive") await assert.rejects(dispatch(operations[0]!), /declined/, app);
    await patch({ readPolicy: "allow", readAccounts: hosted ? [accountId] : [] });
    assert.equal(plan().reviews.length, 0, app);
    const before = prompts.length;
    if (app !== "icloud-drive") {
      await dispatch(operations[0]!);
      await dispatch(operations[1]!);
    }
    assert.equal(prompts.length, before, app);
    await patch({ readPolicy: "chat" });
    assert.equal((await list()).saved.length, 0, app);
    if (app !== "icloud-drive") await assert.rejects(dispatch(operations[0]!), /declined/, app);
    commitConnectionPolicy(conn, { readPolicy: "each" });
  }
  assert.deepEqual([...covered], [...APP_IDS]);
});

it("all health providers share their signed choices across endpoints and schedules, and revoke at source", async t => {
  const { broker, sign, list, prompts } = await fixture(t);
  const { HEALTH_PROVIDERS } = await import("../shared/types/connections.ts");
  const { registerHealthConnectionProbe } = await import("../server/connectors/health-consent.ts");
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  registerBuiltInPlugins();
  const tx = broker.broker["transactions"];
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected provider challenge"));
  const signal = AbortSignal.timeout(10000);
  for (const app of HEALTH_PROVIDERS) {
    const state = user(LOCAL_USER);
    state.enabledExtensions[app] = true;
    state.pluginSettings[app] = {};
    registerHealthConnectionProbe(app, async () => true);
    const enroll = (id: string) => app === "garmin"
      ? broker.vault.writeBlob("garmin:auth", { apiKey: id, region: "global" })
      : broker.vault.writeBlob("oura:oauth", { accessToken: id, enrollment: id });
    enroll("fixture-enrollment");
    const route = "connections/health/" + app + "/policy";
    const read = (path: string, chatId = "second", unattended = false) =>
      tx.grants.run({ type: "req", id: 1, method: "connector.dispatch", chatId, unattended,
        ...(unattended ? { task: "job." + "2".repeat(64) } : {}) }, channel, signal,
      () => tx.connector("http." + app, { path }, signal, unattended, Date.now() + 5000));
    const decision = (always: boolean) => sign("chats/first/decisions", { decision: "approve", via: "click",
      always, partId: "fixture", readAccess: { app, duration: "chat" } });
    await decision(false);
    await read("/sleep", "first");
    await assert.rejects(read("/sleep"), /declined/, app);
    await decision(true);
    const before = prompts.length;
    await Promise.all([read("/sleep?day=1"), read("/activity"), read("/sleep?day=2")]);
    assert.equal(prompts.length, before, app);
    assert.equal((await list()).saved.length, 1, app);
    await read("/sleep", "first", true);
    await sign(route, { readPolicy: "chat" }, "PATCH");
    await assert.rejects(read("/activity"), /declined/, app);
    // A choice for schedules only never opens chats, and removing it stops automatic runs.
    setScheduledAccess(state, app, true);
    await sign(route, { scheduledReadPolicy: "allow" }, "PATCH");
    await read("/activity", "first", true);
    await assert.rejects(read("/activity"), /declined/, app);
    await sign(route, { scheduledReadPolicy: "inherit" }, "PATCH");
    await assert.rejects(read("/activity", "first", true), /manually/, app);
    await sign(route, { readPolicy: "allow" }, "PATCH");
    await read("/activity");
    enroll("replacement-enrollment");
    await assert.rejects(read("/sleep"), /declined/, app);
    await sign(route + "?scope=chat", {}, "DELETE");
    assert.deepEqual((await list()).saved, []);
  }
});

it("a signed Settings choice settles the matching open card and only revokes the selected account", { timeout: 15000 }, async t => {
  const { conn, read, list, change, broker, sign, other } = await fixture(t, true);
  const event = new Promise<void>(resolve => {
    const off = broker.client.onHostEvent(e => { if (e === "permissions_changed") { off(); resolve(); } });
  });
  const pending = read();
  await event;
  const card = (await list()).pending!;
  assert.equal(card.provider, "imap-mail");
  await change("allow");
  await pending;
  await read("readBatch", "next");
  const snapshot = await list();
  assert.equal(snapshot.pending, null);
  assert.equal(snapshot.saved.length, 2);
  const first = snapshot.saved.find(p => p.account?.startsWith("reader@"));
  assert.ok(first);
  await sign("permissions/dispatch", { permission: first, action: "revoke" });
  assert.equal((await list()).saved.length, 1);
  assert.equal(conn.readPolicy, "chat");
  assert.deepEqual(conn.accountReadGrants, [{ accountId: other.id, connectedAt: other.connectedAt }]);
  await read("search", "next", other);
});

it("covered Composio reads never ask again when reordered, duplicated or combined with verified search", async t => {
  const { broker, sign, prompts } = await fixture(t);
  const { VERIFIED_SEARCH_READS_LIST } = await import("../shared/connector-policy-tables.mjs");
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const deliveries = t.mock.method(BrokerComposio.prototype, "composioCallTool", async () => ({ text: "Read", structured: {} }));
  broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  const account = "ca_fixture_primary";
  const conn = user(LOCAL_USER).connections.find(c => c.app === "gmail")!;
  Object.assign(conn, { state: "ready", live: true, readPolicy: "each", accounts: [
    { id: "fixture", composioId: account, connectedAt: 123, status: "active", label: "Primary" },
  ] });
  await sign("connections/gmail", { readPolicy: "allow", readAccounts: [account] }, "PATCH");
  const gmail = { tool_slug: "GMAIL_FETCH_EMAILS", arguments: {}, connected_account_id: account };
  const dispatch = (tools: object[]) => broker.client.call("composio.callTool", { name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { tools } });
  await dispatch([gmail]);
  const tx = broker.broker["transactions"];
  const { TransactionReview } = await import("../server/broker/transaction.ts");
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const channel = new ProviderCheckChannel(() => assert.fail("Unexpected runtime check"));
  const signal = AbortSignal.timeout(10000);
  const reviews: string[] = [];
  const approval = new TransactionReview({ revision: 0, confirmTransaction: async () => assert.fail("Native confirmation") }, broker.vault, {
    changed() {}, reviewForTest: async p => { reviews.push(p.account ?? ""); return "always"; },
  });
  for (const slug of VERIFIED_SEARCH_READS_LIST) {
    const search = { tool_slug: slug, arguments: {} };
    await approval.grants.run({ type: "req", id: 1, method: "connector.dispatch" }, channel, signal, () =>
      approval.connector("composio.callTool", { name: "COMPOSIO_MULTI_EXECUTE_TOOL", args: { tools: [search] } }, signal, false, Date.now() + 3000));
    for (const batch of [[gmail, search], [search, gmail], [search, search, gmail], [gmail, search, gmail]]) {
      const result = await Promise.allSettled([dispatch(batch)]);
      assert.deepEqual(prompts, [], slug);
      assert.equal(result[0]?.status, "fulfilled");
    }
  }
  assert.equal(deliveries.mock.callCount(), 1 + VERIFIED_SEARCH_READS_LIST.length * 4);
  assert.equal(reviews.length, VERIFIED_SEARCH_READS_LIST.length);
  assert.equal(tx.grants.snapshot().saved.filter(p => p.provider === "Composio").length, 1 + VERIFIED_SEARCH_READS_LIST.length);
  await sign("connections/gmail", { readPolicy: "each" }, "PATCH");
  await assert.rejects(dispatch([gmail, { tool_slug: VERIFIED_SEARCH_READS_LIST[0], arguments: {} }]), /declined/);
});

it("both OpenBudget broker choices update only the matching Settings scope and survive the next chat", async t => {
  const { broker, sign, list } = await fixture(t, true);
  const { BrokerOpenBudget } = await import("../server/broker/openbudget.ts");
  const { withChatDispatch } = await import("../server/broker/client.ts");
  const { pluginReadPolicy } = await import("../server/connectors/plugin-consent.ts");
  const enrollment = "fixture-budget-account";
  const state = user(LOCAL_USER);
  state.enabledExtensions.openbudget = true;
  state.pluginSettings.openbudget = { enrollment };
  broker.vault.writeBlob("openbudget:oauth", { enrollment });
  const calls = t.mock.method(BrokerOpenBudget.prototype, "callTool", async () => "fixture");
  const read = (chat: string, name: string) => withChatDispatch(chat,
    () => broker.client.call("openbudget.callTool", { name, args: {}, enrollment }, { signal: AbortSignal.timeout(2500) }));
  for (const [key, name] of [["readPolicy", "list_accounts"], ["investmentReadPolicy", "search_investment_holdings"]] as const) {
    const waiting = new Promise<void>(resolve => {
      const off = broker.client.onHostEvent((event, data) => {
        if (event === "permissions_changed" && data?.permission) { off(); resolve(); }
      });
    });
    const pending = read("first", name);
    await Promise.race([waiting, pending.then(() => assert.fail("Missing initial review"))]);
    const permission = (await list()).pending!;
    await sign("permissions/dispatch", { action: "always", permission });
    await pending;
    assert.equal(pluginReadPolicy(LOCAL_USER, "openbudget", key), "allow");
    assert.equal(pluginReadPolicy(LOCAL_USER, "openbudget", key === "readPolicy" ? "investmentReadPolicy" : "readPolicy"), "each");
    await read("next", name);
    const saved = (await list()).saved.find(item => item.id === permission.id);
    assert.ok(saved);
    await sign("permissions/dispatch", { action: "revoke", permission: saved });
    assert.equal(pluginReadPolicy(LOCAL_USER, "openbudget", key), "each");
  }
  assert.equal(calls.mock.callCount(), 4);
});
