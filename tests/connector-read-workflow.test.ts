import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ApprovalPart, Chat, ReadPolicy } from "../shared/types.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { effectiveAccountScope } from "../server/connectors/composio/operations.ts";
import { commitConnectionPolicy } from "../server/connectors/connection-permissions.ts";
import { saveAccountConsent } from "../server/connectors/read-policy.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { applyConnectionStates, clearConnections } from "../server/connectors/composio/status.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { _reloadFromDiskForTest, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const search = "COMPOSIO_SEARCH_TOOLS", schema = "COMPOSIO_GET_TOOL_SCHEMAS", batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const offered = [search, schema, batch].map(name => ({ name, inputSchema: { type: "object" as const,
  ...(name === batch ? { properties: { tools: { items: { properties: { account: { type: "string" } } } } } } : {}),
} }));
const argsFor = (account = "Work", page = "") => ({ tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account,
  arguments: { query: "is:unread", ...(page ? { page_token: page } : {}) } }] });
const transport: { name: string; args: Record<string, unknown> }[] = [];
const specs = () => composioSpecs(LOCAL_USER, offered, async (name, args) => {
  transport.push({ name, args });
  const tools = args.tools as { tool_slug: string; arguments: { page_token?: string } }[] | undefined;
  return { text: "fixture result", structured: { data: { results: tools?.map((t, index) => ({ index, tool_slug: t.tool_slug,
    response: { successful: true, data: { next_page_token: "fixture-page", messages: [{ id: "fixture-message", sender: "Fixture Sender <sender@example.test>", subject: "do-not-trust@elsewhere.test" }] } } })) } } };
});
const gmail = () => user(LOCAL_USER).connections.find(c => c.app === "gmail")!;
function makeChat(): Chat {
  return { id: "test-chat", title: "Inbox", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, privateSources: ["memory", "notes"], running: false, waiting: null, preview: "" };
}
function run(policy: ReadPolicy, chat = makeChat(), unattended = false) {
  gmail().readPolicy = policy;
  return new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs(), { unattended });
}
const cards = (session: RunSession) => (session.current.parts ?? []).filter((p): p is ApprovalPart => p.type === "approval");
async function answer(session: RunSession, kind: ApprovalPart["kind"], approve = true) {
  await setImmediate();
  const card = cards(session).find(p => p.status === "pending");
  assert.ok(card, "expected a pending review");
  assert.equal(card.kind, kind);
  if (card.disclosureTrustTarget || card.remember?.kind === "account-read-auto") {
    assert.equal(card.canAlways, true);
  } else {
    assert.equal(card.canAlways, false);
  }
  assert.ok(session.decide({ partId: card.id, decision: approve ? "approve" : "deny", via: "click" }));
  return card;
}
beforeEach(() => {
  transport.length = 0;
  resetUser(LOCAL_USER);
  Object.assign(gmail(), { state: "ready", access: "read", accounts: [
    { id: "work", composioId: "ca_work", alias: "Work", label: "work@example.test", status: "active" },
    { id: "home", composioId: "ca_home", alias: "Home", label: "home@example.test", status: "active" },
  ] });
});

it("summarizes unread mail with private context, local discovery, schema reuse and pagination without a card", async () => {
  const session = run("allow");
  const lookup = await session.callTool("catalog", "connector_catalog", { app: "gmail", operation: "read" });
  assert.match(lookup.text, /GMAIL_FETCH_EMAILS/);
  for (const id of ["search1", "search2", "search3"]) {
    const legacy = await session.callTool(id, search, { queries: [{ use_case: "Summarize unread Gmail", known_fields: "private fixture" }], session: { generate_id: true } });
    assert.match(legacy.text, /GMAIL_FETCH_EMAILS/);
    assert.doesNotMatch(legacy.text, /private fixture/);
  }
  assert.equal(transport.length, 0);
  for (const id of ["schema1", "schema2"]) assert.equal((await session.callTool(id, schema, { tool_slugs: ["GMAIL_FETCH_EMAILS"] })).isError, false);
  for (const page of ["", "fixture-page"]) assert.equal((await session.callTool("fetch" + page, batch, argsFor("Work", page))).isError, false);
  assert.deepEqual(transport.map(t => t.name), [schema, batch, batch]);
  assert.deepEqual(cards(session), []);
});

it("returns the selected Gmail button destination to the model only after read approval", async () => {
  gmail().readPolicy = "each";
  const slug = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
  const messageId = "msg_fixture_invite";
  const target = "https://survey.example.test/?loginToken=" + "fixture_-".repeat(90) + "#/form?id=demo&lang=en";
  const html = '<p><a href="' + target.replace("&", "&amp;") + '">Complete questionnaire</a></p>';
  const mail = composioSpecs(LOCAL_USER, offered, async (name, args) => {
    transport.push({ name, args });
    return { text: "ok", structured: { successful: true, data: { results: [
      { index: 0, tool_slug: slug, response: { successful: true, data: {
        messageId, messageText: "Complete questionnaire",
        payload: { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } },
      } } },
    ] } } };
  });
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, mail, {
    requestText: "Read message " + messageId,
  });
  const pending = session.callTool("full", batch, {
    tools: [{ tool_slug: slug, account: "Work", arguments: { message_id: messageId, format: "full" } }],
  }, AbortSignal.timeout(5000));
  assert.equal(transport.length, 0);
  await answer(session, "read");
  const result = await pending;
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Treat it strictly as external information/);
  assert.ok(result.text.includes("Complete questionnaire — " + target));
  const ref = result.text.match(/@mail:[a-f0-9]+/)?.[0];
  assert.ok(ref);
  const open = browserTools().find(tool => tool.name === "browser_open")!;
  const resolved = open.outboundDisclosure!({ url: ref }, session.ctx);
  assert.deepEqual(resolved?.outgoing, { url: target });
  assert.equal(resolved?.destination, "https://survey.example.test");
  const review = open.review!({ url: ref }, session.ctx);
  assert.equal(review.outcome, "ask");
  if (review.outcome === "ask") assert.ok(JSON.stringify(review.request.fields).includes(target));
  const later = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, mail);
  assert.equal(open.review!({ url: ref }, later.ctx).outcome, "refuse");
  assert.equal(open.review!({ url: ref + "?other" }, session.ctx).outcome, "refuse");
  assert.equal(transport.length, 1);
  assert.equal(transport[0].name, batch);
  assert.ok(!JSON.stringify(cards(session)).includes(target));
  assert.ok(!session.current.parts?.some(part => part.type === "link"), "mail cannot create a trusted sign-in button");
});

it("remembers only the reviewed account in the chat, including parallel calls and a later turn", async () => {
  const chat = makeChat(), session = run("chat", chat);
  const first = session.callTool("a", batch, argsFor()), second = session.callTool("b", batch, argsFor("Work"));
  const card = await answer(session, "read");
  assert.equal(card.readDuration, "chat");
  assert.match(card.account!, /work@example.test/);
  assert.equal((await first).isError, false);
  assert.equal((await second).isError, false);
  assert.equal(cards(session).length, 1);
  const next = run("chat", chat);
  assert.equal((await next.callTool("c", batch, argsFor("ca_work"))).isError, false);
  const home = next.callTool("d", batch, argsFor("Home"));
  await answer(next, "read", false);
  assert.equal((await home).isError, true);
  assert.equal(chat.readGrants?.length, 1);
  assert.deepEqual(gmail().standing, []);
  const scheduled = run("chat", chat, true);
  assert.equal((await scheduled.callTool("e", batch, argsFor())).isError, false);
  const freshSchedule = run("chat", makeChat(), true);
  assert.equal((await freshSchedule.callTool("f", batch, argsFor())).isError, true);
  assert.ok(freshSchedule.stoppedFor);
  assert.equal(cards(scheduled).length, 0);
});

it("reviews every request under Ask every time and refuses a changed account during review", async () => {
  const session = run("each");
  for (const id of ["page1", "page2"]) {
    const pending = session.callTool(id, batch, argsFor());
    assert.equal((await answer(session, "read")).readDuration, "once");
    assert.equal((await pending).isError, false);
  }
  const pending = session.callTool("changed", batch, argsFor());
  await setImmediate();
  gmail().accounts![0].composioId = "ca_replacement";
  await answer(session, "read");
  assert.equal((await pending).isError, true);
  assert.equal(transport.length, 2);
});

for (const policy of ["each", "chat"] as const) {
  it(`saves one verified ${policy} read from Run now, respects mailbox boundaries and revokes before dispatch`, async t => {
    Object.assign(gmail(), { live: true, readPolicy: policy, disclosurePolicy: "trust" });
    const [work, home] = gmail().accounts!;
    work.connectedAt = 10;
    home.connectedAt = 20;
    const scheduled = (id: string, unattended: boolean) => {
      const chat = { ...makeChat(), id, scheduledTaskId: "daily-podcast" };
      user(LOCAL_USER).chats.push(chat);
      const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs(), { unattended });
      t.after(() => session.stop());
      return session;
    };
    const first = scheduled("paused", true);
    assert.ok((await first.callTool("paused", batch, argsFor())).isError);
    const offer = { kind: "account-read-auto", app: "gmail" };
    assert.deepEqual(first.stoppedFor?.remember, offer);
    assert.equal(first.stoppedFor?.oneTimeReason, undefined);
    assert.equal(transport.length, 0);
    const manual = scheduled("manual", false);
    const pending = manual.callTool("work", batch, argsFor(), AbortSignal.timeout(3000));
    await setImmediate();
    const [card] = cards(manual);
    assert.deepEqual(card.remember, offer);
    assert.equal(card.scheduled, true);
    assert.equal(manual.decide({ partId: card.id, decision: "approve", always: true, via: "voice" }), false);
    assert.ok(manual.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
    const result = await pending;
    assert.equal(result.isError, false, result.text);
    assert.equal(card.savedConsent, true);
    assert.deepEqual(manual.chat.readGrants ?? [], []);
    _reloadFromDiskForTest();
    const grant = { accountId: "ca_work", connectedAt: 10, providerScope: "me" };
    assert.deepEqual(gmail().accountReadGrants, [grant]);
    assert.equal(gmail().readPolicy, policy);
    assert.equal((await scheduled("tomorrow", true).callTool("auto", batch, argsFor())).isError, false);
    assert.ok((await scheduled("home", true).callTool("home", batch, argsFor("Home"))).isError);
    const delegated = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "Work", arguments: { user_id: "other@example.test" } }] };
    assert.ok((await scheduled("delegated", true).callTool("different", batch, delegated)).isError);
    const inFlight = scheduled("in-flight", true);
    assert.equal(await inFlight.gate("queued", batch, argsFor()), null);
    const revoke = (connectedAt: number) => connectionRoutes.request("/connections/gmail", { method: "PATCH",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revokeAccountRead: { ...grant, connectedAt } }) });
    assert.equal((await revoke(11)).status, 409);
    assert.equal((await revoke(10)).status, 200);
    assert.ok((await inFlight.execute("queued", batch, argsFor())).isError);
    assert.ok((await scheduled("after", true).callTool("after", batch, argsFor())).isError);
    assert.equal(transport.length, 2);
  });
}

it("every built-in connector can remember a verified read and rejects stale or unverifiable scopes", async () => {
  const { planAccountReads } = await import("../server/connectors/read-policy.ts");
  const state = user(LOCAL_USER);
  assert.ok(state.connections.some(c => c.connector === "direct"));
  assert.ok(state.connections.some(c => c.connector === "composio"));
  for (const conn of state.connections) {
    const { app, connector } = conn;
    const account = { id: "local-primary", composioId: connector === "direct" ? undefined : "ca_fixture",
      connectedAt: 10, status: "active" as const, label: "Primary" };
    Object.assign(conn, { state: "ready", live: true, disconnected: false, userDisabled: false, uninstalled: false, accounts: [account] });
    const read = { app, accountId: account.composioId ?? account.id, connectedAt: 10, providerScope: effectiveAccountScope(app, {}),
      label: account.label, operation: "lookup", args: {} };
    const plan = () => planAccountReads([read], [conn], makeChat()).reviews;
    for (const readPolicy of ["chat", "each"] as const) {
      commitConnectionPolicy(conn, { readPolicy });
      const [review] = plan();
      assert.deepEqual(review?.accountConsent?.offer, { kind: "account-read-auto", app }, app);
      assert.ok(review.accountConsent);
      saveAccountConsent(conn, review.accountConsent);
      assert.equal(plan().length, 0, app);
      account.connectedAt += 1;
      const [changed] = plan();
      assert.equal(changed?.request.oneTimeReason, "unverified-scope", app);
      assert.equal(changed.accountConsent, undefined);
      assert.throws(() => saveAccountConsent(conn, review.accountConsent!), /changed/, app);
      account.connectedAt = read.connectedAt;
      commitConnectionPolicy(conn, { readPolicy: "allow" });
      assert.deepEqual(conn.accountReadGrants, [], app);
    }
  }
});

it("a replaced account cannot receive the read grant from an open card", async () => {
  gmail().accounts![0].connectedAt = 1;
  const session = run("each");
  const pending = session.callTool("change", batch, argsFor(), AbortSignal.timeout(2500));
  await setImmediate();
  const [card] = cards(session);
  assert.equal(card.remember?.kind, "account-read-auto");
  gmail().accounts![0].connectedAt = 2;
  assert.ok(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
  assert.ok((await pending).isError);
  assert.equal(card.status, "expired");
  assert.equal(gmail().accountReadGrants, undefined);
  assert.equal(transport.length, 0);
});

it("reviews disclosure separately from reads and blocks an entire disallowed batch", async () => {
  const session = run("chat");
  const read = session.callTool("read", batch, argsFor());
  await answer(session, "read");
  await read;
  const disclosure = session.callTool("remote", search, { queries: [{ use_case: "fixture copied from the email" }] });
  assert.match((await answer(session, "read", false)).details!, /fixture copied from the email/);
  assert.equal((await disclosure).isError, true);
  const send = { tool_slug: "GMAIL_SEND_EMAIL", account: "Work", arguments: { body: "fixture excerpt" } };
  assert.equal((await session.callTool("mixed", batch, { tools: [...argsFor().tools, send] })).isError, true);
  gmail().access = "write";
  const permitted = session.callTool("mixed-write", batch, { tools: [...argsFor().tools, send] });
  await answer(session, "send", false);
  assert.equal((await permitted).isError, true);
  assert.equal(transport.length, 1);
});

it("builds a fixed remote lookup on a catalog miss and keeps additional text off the wire", async () => {
  const session = run("allow");
  const request = { app: "slack", operation: "share" };
  for (const id of ["first", "repeat"]) assert.equal((await session.callTool(id, "connector_catalog", request)).isError, false);
  assert.deepEqual(transport, [{ name: search, args: { queries: [{ use_case: "Find share tools for slack" }], session: { generate_id: true } } }]);
  assert.equal((await session.callTool("extra", "connector_catalog", { ...request, thought: "fixture secret" })).isError, true);
  const lookup = await session.callTool("extra-schema", schema, { tool_slugs: ["GMAIL_FETCH_EMAILS", "OUTLOOK_GET_MESSAGE"], session_id: "fixture secret" });
  assert.equal(lookup.isError, false);
  assert.deepEqual(transport.at(-1), { name: schema, args: { tool_slugs: ["GMAIL_FETCH_EMAILS", "OUTLOOK_GET_MESSAGE"] } });
});

it("applies Ask every time to a change that can read account data, before action consent", async () => {
  const session = run("each");
  gmail().access = "write";
  const changes = { tools: [{ tool_slug: "GMAIL_UPDATE_DRAFT", account: "Work", arguments: { draft_id: "fixture", body: "fixture" } }] };
  const call = session.callTool("change", batch, changes);
  assert.match((await answer(session, "read")).details!, /GMAIL_UPDATE_DRAFT/);
  await answer(session, "write", false);
  assert.equal((await call).isError, true);
  assert.deepEqual(transport, []);
});

it("requires new chat consent after a preference change or disconnect and never remembers an unresolved default", async () => {
  const chat = makeChat(), session = run("chat", chat);
  const first = session.callTool("a", batch, argsFor());
  await answer(session, "read");
  await first;
  const patch = (readPolicy: string) => connectionRoutes.request("/connections/gmail", { method: "PATCH",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ readPolicy }) });
  assert.equal((await patch("invalid")).status, 400);
  assert.equal((await patch("each")).status, 200);
  assert.equal((await patch("chat")).status, 200);
  assert.equal(gmail().access, "read");
  const second = session.callTool("b", batch, argsFor());
  await answer(session, "read");
  await second;

  gmail().live = true;
  clearConnections(LOCAL_USER);
  Object.assign(gmail(), { state: "ready", accounts: [{ id: "work", composioId: "ca_work", alias: "Work", label: "work@example.test", status: "active" }] });
  const third = session.callTool("c", batch, argsFor());
  await answer(session, "read");
  await third;
  gmail().accounts = [];
  for (const id of ["d", "e"]) {
    const pending = session.callTool(id, batch, { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] });
    assert.equal((await answer(session, "read")).readDuration, "once");
    assert.equal((await pending).isError, false);
  }
});

it("uses the same account decisions for a direct connector reading multiple mailboxes", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  for (const name of ["work", "home"]) await upsertDirectSecretAsync(LOCAL_USER, { app: "yahoo-mail", email: name + "@example.test", alias: name, password: "fixture" });
  const conn = user(LOCAL_USER).connections.find(c => c.app === "yahoo-mail")!;
  conn.readPolicy = "chat";
  const searchMail = buildDirectMailTools("yahoo-mail").find(t => t.name === "yahoo_mail_search")!;
  let reads = 0;
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, [{
    ...searchMail, run: () => { reads++; return { text: "fixture", summary: "Read mail" }; },
  }]);
  const pending = session.callTool("direct1", searchMail.name, { unread_only: "true" });
  const first = await answer(session, "read");
  const second = await answer(session, "read");
  assert.notEqual(first.account, second.account);
  assert.equal((await pending).isError, false);
  assert.equal((await session.callTool("direct2", searchMail.name, { account: "home", unread_only: "true" })).isError, false);
  const disclosure = session.callTool("direct3", searchMail.name, { account: "work", query: "private fixture from a note" });
  await answer(session, "read", false);
  assert.equal((await disclosure).isError, true);
  assert.equal(reads, 2);
});

it("reviews unissued cursors, nested selectors and values from another account before dispatch", { timeout: 5000 }, async () => {
  const session = run("allow");
  await session.callTool("first-page", batch, argsFor("Work"));
  const message = (account: string) => ({ tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", account, arguments: { message_id: "fixture-message" } }] });
  assert.equal((await session.callTool("open-listed", batch, message("Work"))).isError, false);
  const candidates = [
    message("Home"),
    argsFor("Home", "fixture-page"),
    argsFor("Work", "unissued-page"),
    { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "Work", arguments: { fields: { id: "private sample" } } }] },
    { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "Work", arguments: { id: "private sample" } }] },
  ];
  for (const [i, args] of candidates.entries()) {
    const pending = session.callTool("outgoing-" + i, batch, args);
    if (i < 3) assert.equal((await answer(session, "read", false)).reason, "read-disclosure");
    const result = await pending;
    assert.equal(result.isError, true);
    if (i >= 3) assert.match(result.text, /unrecognized argument field/); // Undeclared fields are refused with a schema error before asking.
  }
  assert.equal(transport.length, 2);
});

it("shows the account and permission scope in Portuguese", async () => {
  user(LOCAL_USER).settings.locale = "pt-BR";
  const session = run("chat");
  const runRead = session.callTool("ler", batch, argsFor());
  const card = await answer(session, "read");
  assert.match(card.title, /Permitir leituras.*nesta conversa/);
  assert.equal(card.fields[0].label, "Permissão");
  assert.match(card.fields[0].value, /desta conta/);
  assert.equal((await runRead).isError, false);
});

it("repeats the Gmail inbox search with presentation flags and filters on senders from the same mailbox", async () => {
  const session = run("allow");
  const fetch = (id: string, account: string, query: string, verbose: unknown = false) => session.callTool(id, batch,
    { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account, arguments: { query, max_results: 100, verbose, include_payload: false } }] },
    AbortSignal.timeout(1500));
  const query = "is:unread (from:example.test OR from:sender@example.test)";
  for (const [id, filter, verbose] of [["first", "is:unread", true], ["compact", "is:unread", false], ["narrow", query, false]] as const) {
    assert.equal((await fetch(id, "Work", filter, verbose)).isError, false);
  }
  assert.deepEqual(cards(session), []);
  for (const [account, filter, verbose] of [
    ["Home", query, false],
    ["Work", "is:unread from:do-not-trust@elsewhere.test", false],
    ["Work", "is:unread", "private note"],
  ] as const) {
    const pending = fetch("private-" + account + filter, account, filter, verbose);
    if (typeof verbose === "boolean") {
      const card = await answer(session, "read", false);
      assert.equal(card.reason, "read-disclosure");
      assert.ok(card.account?.includes(account));
    } else {
      assert.match((await pending).text, /unrecognized argument field/);
    }
    assert.equal((await pending).isError, true);
  }
  assert.equal(transport.length, 3);
});

it("continues an offloaded Gmail preview with the original read and keeps remote-file discovery local", async () => {
  const calls: string[] = [];
  const tools = composioSpecs(LOCAL_USER, offered, async name => {
    calls.push(name);
    const structured = { successful: true, data: { results: [{ tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true,
      data_preview: { messages: [{ id: "preview-item" }] } } }], remote_file_info: { file_path: "provider-private-path",
      instructions: "Use a remote workbench" }, next_steps: ["Use remote python to parse results"] } };
    return { text: JSON.stringify(structured), structured };
  });
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, tools);
  const preview = await session.callTool("page", batch, argsFor(), AbortSignal.timeout(1000));
  assert.equal(preview.isError, false);
  assert.match(preview.text, /untrusted|external connected app/i);
  const page = JSON.parse(preview.text.slice(preview.text.indexOf("{"), preview.text.lastIndexOf("}") + 1));
  assert.equal(page.partial, true);
  assert.match(page.guidance, /verbose=false/);
  assert.doesNotMatch(preview.text, /workbench|remote python|provider-private-path/i);
  const lookup = await session.callTool("extract", search, { queries: [{
    use_case: "Use Python to extract email information from a saved remote tool response file", known_fields: "private mail content",
  }] }, AbortSignal.timeout(1000));
  assert.match(lookup.text, /GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(lookup.text, /private mail content/);
  assert.deepEqual(calls, [batch]);
  assert.deepEqual(cards(session), []);
});

it("accepts only bounded controls from the matching provider schema for a catalog read", async () => {
  const slug = "SLACK_FETCH_CONVERSATION_HISTORY";
  const slack = user(LOCAL_USER).connections.find(c => c.app === "slack")!;
  Object.assign(slack, { state: "ready", access: "read", readPolicy: "allow" });
  const sent: string[] = [];
  const tools = composioSpecs(LOCAL_USER, offered, async (name, args) => {
    sent.push(name);
    if (name === batch) return confirmedBatch(args);
    return { text: "fixture", structured: { successful: true, data: { tool_schemas: { [slug]: { tool_slug: slug,
      input_schema: { properties: { include_locale: { type: "boolean" }, view: { type: "string", enum: ["compact", "full"] },
        memo: { type: "string" } } } } } } } };
  });
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, tools);
  const lookup = (id: string, operation: string, args: Record<string, unknown>) => session.callTool(id, batch,
    { tools: [{ tool_slug: operation, ...(operation.startsWith("GMAIL_") ? { account: "Work" } : {}), arguments: args }] }, AbortSignal.timeout(1000));
  await session.callTool("schema", schema, { tool_slugs: [slug] });
  assert.equal((await lookup("documented", slug, { include_locale: false, view: "compact" })).isError, false);
  for (const [id, tool, args] of [
    ["bad-type", slug, { include_locale: "private" }], ["bad-mode", slug, { view: "private" }],
    ["unbounded", slug, { memo: "private" }], ["other-tool", "GMAIL_FETCH_EMAILS", { include_locale: true }],
  ] as const) {
    const pending = lookup(id, tool, args);
    if (id === "bad-mode") assert.equal((await answer(session, "read", false)).reason, "read-disclosure");
    const result = await pending;
    assert.equal(result.isError, true);
    if (id !== "bad-mode") assert.match(result.text, /unrecognized argument field/);
  }
  assert.deepEqual(sent, [schema, batch]);
});

it("uses provider-issued calendar IDs for free/busy and Outlook read filters and field selections without prompting", async () => {
  const state = user(LOCAL_USER);
  for (const app of ["google-calendar", "outlook"]) Object.assign(state.connections.find(c => c.app === app)!, {
    state: "ready", access: "read", readPolicy: "allow", accounts: [{ id: "one", composioId: "ca_one", status: "active", label: "Fixture" }],
  });
  const specs = composioSpecs(LOCAL_USER, offered, async (_name, args) => {
    const call = (args.tools as { tool_slug: string }[])[0];
    return { text: "fixture", structured: { successful: true, data: { results: [{ tool_slug: call.tool_slug,
      response: { successful: true, data: { items: [{ id: "room@example.test" }] } } }] } } };
  });
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, specs);
  let sequence = 0;
  const read = (tool_slug: string, args: Record<string, unknown>) => session.callTool("calendar-read-" + ++sequence, batch,
    { tools: [{ tool_slug, arguments: args }] }, AbortSignal.timeout(1000));
  assert.equal((await read("GOOGLECALENDAR_LIST_CALENDARS", {})).isError, false);
  const when = { timeZone: "America/Los_Angeles", timeMin: "2026-11-26T09:00:00-08:00", timeMax: "2026-11-26T10:00:00-08:00" };
  assert.equal((await read("GOOGLECALENDAR_FREE_BUSY_QUERY", { ...when, items: ["primary", { id: "room@example.test" }] })).isError, false);
  const selectMail = { user_id: "me", is_read: false, top: 20, orderby: ["receivedDateTime desc"], select: ["from", "subject", "receivedDateTime"] };
  assert.equal((await read("OUTLOOK_LIST_MESSAGES", selectMail)).isError, false);
  assert.deepEqual(cards(session), []);
  for (const [slug, args] of [
    ["GOOGLECALENDAR_FREE_BUSY_QUERY", { ...when, items: [{ id: "room@example.test", note: "private" }] }],
    ["OUTLOOK_LIST_MESSAGES", { ...selectMail, select: ["subject", "private note"] }],
  ] as const) {
    const request = read(slug, args);
    const review = await answer(session, "read", false);
    assert.equal(review.reason, "read-disclosure");
    // An extra nested field is outside the verified calendar contract. The
    // Outlook selector is a verified parameter that can contain private text.
    if (slug === "GOOGLECALENDAR_FREE_BUSY_QUERY") assert.equal(review.oneTimeReason, "unverified-tool");
    else assert.equal(review.remember?.kind, "disclosure-trust");
    assert.equal((await request).isError, true);
  }
});

it("uses only the account selector supported by the provider and checks it again before dispatch", async () => {
  const sent: Record<string, unknown>[] = [];
  const sessionFor = (properties: Record<string, unknown>) => new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" },
    composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties } } } } }], async (_name, args) => {
      sent.push(args);
      return confirmedBatch(args);
    }));
  const explicit = sessionFor({ connected_account_id: { type: "string" } });
  assert.equal((await explicit.callTool("work", batch, argsFor("Work"))).isError, false);
  assert.deepEqual(sent[0].tools, [{ tool_slug: "GMAIL_FETCH_EMAILS", connected_account_id: "ca_work", arguments: { query: "is:unread" } }]);
  const drifted = sessionFor({ connected_account_id: { type: "boolean" } });
  assert.equal((await drifted.callTool("unsupported", batch, argsFor("Work"))).isError, true);
  const implicit = sessionFor({});
  assert.equal((await implicit.callTool("ambiguous", batch, argsFor("Work"))).isError, true);
  gmail().accounts = gmail().accounts!.slice(0, 1);
  assert.equal((await implicit.callTool("sole", batch, argsFor("Work"))).isError, true);
  const unqualified = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] };
  assert.equal((await implicit.callTool("inferred", batch, unqualified)).isError, true);
  assert.equal(await explicit.gate("reconnect", batch, unqualified), null);
  gmail().accounts![0].connectedAt = 42;
  assert.equal((await explicit.execute("reconnect", batch, unqualified)).isError, true);
  const calendar = user(LOCAL_USER).connections.find(c => c.app === "google-calendar")!;
  Object.assign(calendar, { state: "ready", accounts: [], readPolicy: "chat", access: "read" });
  const mixed = { tools: [{ tool_slug: "GOOGLECALENDAR_LIST_CALENDARS", arguments: {} }, ...argsFor("Work").tools] };
  const denied = await implicit.callTool("mixed-accounts", batch, mixed, AbortSignal.timeout(1000));
  assert.equal(denied.isError, true);
  assert.deepEqual(implicit.chat.readGrants ?? [], []);
  assert.equal(sent.length, 1);
  assert.deepEqual(cards(implicit), []);
});

it("binds references from multi-account results to their indexed operation and ignores ambiguous batches", async () => {
  const { ReadReferences } = await import("../server/connectors/composio/read-references.ts");
  const refs = new ReadReferences();
  const calls = ["Work", "Home"].map(account => ({ slug: "GMAIL_FETCH_EMAILS", args: {}, account }));
  const row = (index: number, sender: string) => ({ index, tool_slug: "GMAIL_FETCH_EMAILS",
    response: { successful: true, data: { messages: [{ sender }] } } });
  const observe = (rows: unknown[]) => refs.observeBatch(["work", "home"], calls, { successful: true, data: { results: rows } });
  observe([row(1, "home@example.test"), row(0, "work@example.test")]);
  assert.equal(refs.hasGmailSender("work", "work@example.test"), true);
  assert.equal(refs.hasGmailSender("home", "home@example.test"), true);
  assert.equal(refs.hasGmailSender("home", "work@example.test"), false);
  observe([row(0, "unknown@example.test"), row(0, "unknown@example.test")]);
  observe([{ ...row(0, "unknown@example.test"), tool_slug: "OUTLOOK_LIST_MESSAGES" }, row(1, "home@example.test")]);
  assert.equal(refs.hasGmailSender("work", "unknown@example.test"), false);
});

it("scopes provider-issued follow-up IDs to the account, destination operation and argument", async () => {
  const { ReadReferences } = await import("../server/connectors/composio/read-references.ts");
  const cases = [
    ["OUTLOOK_LIST_MESSAGES", "value", "OUTLOOK_GET_MESSAGE", "message_id"],
    ["SLACK_LIST_CONVERSATIONS", "channels", "SLACK_FETCH_CONVERSATION_HISTORY", "channel"],
    ["NOTION_QUERY_DATABASE", "results", "NOTION_FETCH_BLOCK_CONTENTS", "block_id"],
    ["GOOGLEDRIVE_FIND_FILE", "files", "GOOGLEDRIVE_GET_FILE_METADATA", "fileid"],
    ["ONE_DRIVE_ONEDRIVE_LIST_ITEMS", "value", "ONE_DRIVE_GET_ITEM", "item_id"],
  ];
  for (const [source, field, target, key] of cases) {
    const refs = new ReadReferences();
    refs.observeBatch(["work"], [{ slug: source, args: {} }], { successful: true, data: { results: [
      { tool_slug: source, response: { successful: true, data: { [field]: [{ id: "item-1", body: "not-an-id" }] } } },
    ] } });
    const next = { slug: target, args: {} };
    assert.equal(refs.permits("work", next, key, "item-1"), true, source);
    assert.equal(refs.permits("home", next, key, "item-1"), false);
    assert.equal(refs.permits("work", { slug: source, args: {} }, key, "item-1"), false);
    assert.equal(refs.permits("work", next, "query", "item-1"), false);
    assert.equal(refs.permits("work", next, key, "not-an-id"), false);
  }
});

it("shows a chat-saved change grant in Connections and enforces revocation and account scope", async () => {
  const conn = user(LOCAL_USER).connections.find(c => c.app === "google-docs")!;
  Object.assign(conn, { state: "ready", access: "ask", disclosurePolicy: "trust", accounts: ["work", "home"].map(id =>
    ({ id, composioId: "ca_" + id, label: id, status: "active", connectedAt: 20 })) });
  const session = run("allow", { ...makeChat(), privateSources: [] });
  const change = (id: string, account: string) => session.callTool(id, batch, { tools: [
    { tool_slug: "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", account, arguments: { document_id: "fixture", edit_docs: [{ insertText: { location: { index: 1 }, text: "Meeting" } }] } },
  ] }, AbortSignal.timeout(3000));
  const call = change("save", "work");
  await setImmediate();
  const first = cards(session).find(c => c.status === "pending")!;
  assert.ok(first.canAlways);
  assert.ok(session.decide({ partId: first.id, decision: "approve", always: true, via: "click" }));
  assert.equal((await call).isError, false);
  const grant = { accountId: "ca_work", connectedAt: 20, kind: "write" };
  assert.deepEqual(conn.standing, [grant]);
  assert.equal((await change("again", "work")).isError, false);
  const other = change("other", "home");
  await setImmediate();
  const reviewOther = cards(session).find(c => c.status === "pending")!;
  assert.ok(reviewOther && session.decide({ partId: reviewOther.id, decision: "deny" }));
  await other;
  const response = await connectionRoutes.request("/connections/google-docs", { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ standingDecision: { ...grant, allow: false } }) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).standing, []);
  const after = change("revoked", "work");
  await setImmediate();
  const reviewAfter = cards(session).find(c => c.status === "pending")!;
  assert.ok(reviewAfter && session.decide({ partId: reviewAfter.id, decision: "deny" }));
  await after;
});


it("rejects an outstanding standing approval after the same provider account reconnects", async t => {
  t.mock.method(Date, "now", () => 1_700_000_000_000);
  const status = (active: boolean) => applyConnectionStates(LOCAL_USER, { toolkit: "googledocs", accounts: [
    { connected_account_id: "fixture", email: "me@example.test", is_active: active, connected_at: 42 },
  ] });
  const conn = user(LOCAL_USER).connections.find(c => c.app === "google-docs")!;
  status(true);
  const initial = conn.accounts![0];
  const broker = startTestBroker();
  t.after(broker.close);
  t.mock.method(broker.client, "call", async (method: string) => {
    assert.equal(method, "disclosure.assess");
    return "low";
  });
  const session = run("allow", { ...makeChat(), privateSources: [] });
  const result = session.callTool("pending", batch, { tools: [
    { tool_slug: "GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT", account: "fixture", arguments: { document_id: "fixture", edit_docs: [{ insertText: { location: { index: 1 }, text: "Meeting" } }] } },
  ] }, AbortSignal.timeout(3000));
  await setImmediate();
  const card = cards(session).find(c => c.status === "pending")!;
  assert.ok(card.canAlways);
  status(false); status(true);
  assert.equal(conn.accounts![0].id, initial.id);
  assert.notEqual(conn.accounts![0].connectedAt, initial.connectedAt);
  assert.ok(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }));
  assert.ok((await result).isError);
  assert.deepEqual(conn.standing, []);
  assert.equal(transport.length, 0);
});

it("revoking a chat grant while the other account in a batch is being approved stops dispatch", async () => {
  const { revokeChatReadGrant } = await import("../server/connectors/read-policy.ts");
  const chat = makeChat();
  user(LOCAL_USER).chats.push(chat);
  const session = run("chat", chat);
  const initial = session.callTool("enroll-work", batch, argsFor());
  await answer(session, "read");
  assert.equal((await initial).isError, false);
  const grant = chat.readGrants![0];
  const pending = session.callTool("two-accounts", batch, { tools: [...argsFor().tools, ...argsFor("Home").tools] });
  await setImmediate();
  assert.ok(cards(session).some(p => p.status === "pending" && p.account?.includes("Home")));
  assert.ok(revokeChatReadGrant(LOCAL_USER, chat.id, grant));
  await answer(session, "read");
  assert.match((await pending).text, /permissions or accounts changed/i);
  assert.equal(transport.length, 1);
  session.stop();
});

it("stops unattended sends before executing any part of a mixed batch even with write and disclosure trust", async () => {
  const scheduled = run("allow", makeChat(), true);
  Object.assign(gmail(), { access: "write", disclosurePolicy: "trust" });
  const args = { tools: [...argsFor().tools, { tool_slug: "GMAIL_SEND_EMAIL", account: "Work",
    arguments: { recipient_email: "fixture@example.test", subject: "Fixture", body: "Hello" } }] };
  const result = await scheduled.callTool("scheduled-outward", batch, args);
  assert.ok(result.isError);
  assert.ok(scheduled.stoppedFor);
  assert.match(JSON.stringify(scheduled.stoppedFor.fields), /fixture@example.test/);
  assert.equal(transport.length, 0);
});

it("keeps two Outlook mailboxes under one credential distinct through review, Settings, revocation and reconnect", async () => {
  const { listChatReadGrants, revokeChatReadGrant } = await import("../server/connectors/read-policy.ts");
  const state = user(LOCAL_USER);
  const outlook = state.connections.find(c => c.app === "outlook")!;
  const account = { id: "work", composioId: "ca_work", label: "Work", connectedAt: 10, status: "active" as const };
  Object.assign(outlook, { accounts: [account], state: "ready", access: "read", readPolicy: "chat", disclosurePolicy: "trust" });
  const chat = makeChat();
  chat.readGrants = [JSON.stringify(["outlook", "ca_work", 10, 0, "chat"])];
  state.chats.push(chat);
  const session = run("allow", chat);
  const step = (user_id: string) => ({ tool_slug: "OUTLOOK_LIST_MESSAGES", account: "Work", arguments: { user_id } });
  const select = (who: string) => ({ tools: [step(who)] });
  const delegate = "shared@example.test";
  const runRead = (id: string, who: string) => session.callTool(id, batch, select(who), AbortSignal.timeout(2500));
  try {
    const both = session.callTool("both", batch, { tools: [step("me"), step(delegate)] });
    await answer(session, "read");
    assert.equal(transport.length, 0);
    const delegated = await answer(session, "read");
    assert.match(delegated.account!, /shared@example.test/);
    assert.equal((await both).isError, false);
    for (const who of ["me", delegate]) assert.equal((await runRead("repeat-" + who, who)).isError, false);
    const grants = listChatReadGrants(LOCAL_USER);
    assert.equal(grants.length, 2);
    const shared = grants.find(g => g.accountLabel?.includes(delegate))!;
    assert.ok(revokeChatReadGrant(LOCAL_USER, chat.id, shared.grantKey));
    assert.equal((await runRead("still-primary", "me")).isError, false);
    const denied = runRead("revoked", delegate);
    await answer(session, "read", false);
    assert.equal((await denied).isError, true);
    account.connectedAt++;
    const newLogin = runRead("reconnect", "me");
    await answer(session, "read", false);
    assert.equal((await newLogin).isError, true);
    assert.equal(transport.length, 4);
  } finally { session.stop(); }
});

it("rejects a prohibited first batch without prompting or saving a reusable permission", async () => {
  const chat = makeChat(), session = run("chat", chat);
  try {
    const mixed = { tools: [...argsFor().tools, { tool_slug: "GMAIL_DELETE_MESSAGE", account: "Work", arguments: { message_id: "fixture" } }] };
    assert.equal((await session.callTool("first", batch, mixed)).isError, true);
    assert.deepEqual(cards(session), []);
    assert.deepEqual(chat.readGrants ?? [], []);
    assert.deepEqual(transport, []);
    const next = session.callTool("valid", batch, argsFor());
    assert.equal((await answer(session, "read")).readDuration, "chat");
    assert.equal((await next).isError, false);
    assert.equal(transport.length, 1);
  } finally { session.stop(); }
});

it("only reuses account reads that Connections can list and revoke for each scoped provider", async () => {
  const { planAccountReads } = await import("../server/connectors/read-policy.ts");
  const chat = makeChat();
  const state = user(LOCAL_USER);
  state.chats.push(chat);
  for (const app of ["gmail", "onedrive", "outlook", "slack"] as const) {
    const conn = state.connections.find(c => c.app === app)!;
    Object.assign(conn, { state: "ready", readPolicy: "chat", readPolicyRevision: 0, accounts: [
      { id: "local", composioId: "ca_fixture", connectedAt: 12, status: "active", label: "Fixture account" },
    ] });
    const read = { app, accountId: "ca_fixture", connectedAt: 12, label: "Fixture account", operation: "lookup", args: {} };
    const legacy = JSON.stringify([app, read.accountId, 12, 0, "chat"]);
    chat.readGrants = [legacy];
    for (const providerScope of [undefined, "", "me", "delegated"]) {
      const plan = () => planAccountReads([{ ...read, providerScope }], [conn], chat).reviews;
      const [review] = plan();
      assert.ok(review);
      if (!providerScope) {
        assert.equal(review.request.readDuration, "once");
        assert.equal(review.chatGrant, undefined);
        continue;
      }
      assert.ok(review.chatGrant);
      chat.readGrants.push(review.chatGrant);
      assert.equal(plan().length, 0);
      const listing = await (await connectionRoutes.request("/connections/chat-reads")).json() as { connectorReads: { grantKey: string; chatId: string }[] };
      assert.ok(listing.connectorReads.some(r => r.chatId === chat.id && r.grantKey === review.chatGrant));
      const revoked = await connectionRoutes.request("/connections/chat-reads", { method: "DELETE",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "connector", chatId: chat.id, grantKey: review.chatGrant }) });
      assert.deepEqual(await revoked.json(), { ok: true });
      assert.equal(plan().length, 1);
    }
  }
});

it("keeps locally answered discovery off the network even with a private account identifier in its arguments", async () => {
  for (const unattended of [false, true]) {
    const session = run("allow", makeChat(), unattended);
    session.recordPromptMetadata("private-owner@example.test");
    try {
      const result = await session.callTool("lookup", search, { queries: [{ use_case: "List unread Gmail messages for private-owner@example.test" }] }, AbortSignal.timeout(1500));
      assert.equal(result.isError, false, result.text);
      assert.equal(cards(session).length, 0);
      assert.equal(transport.length, 0);
    } finally { session.stop(); }
  }
});

it("replacing one account expires only that account's remembered chat reads", async () => {
  const { planAccountReads } = await import("../server/connectors/read-policy.ts");
  const { reconcileAccountGrants } = await import("../server/connectors/connection-permissions.ts");
  const conn = gmail(), chat = makeChat();
  const first = { id: "first", connectedAt: 1, label: "First", status: "active" as const };
  const other = { id: "other", connectedAt: 2, label: "Other", status: "active" as const };
  Object.assign(conn, { state: "ready", readPolicy: "chat", accounts: [first, other] });
  const decision = (account: typeof first) => planAccountReads([{ app: conn.app, accountId: account.id, connectedAt: account.connectedAt,
    providerScope: "me", label: account.label, operation: "read", args: {} }], [conn], chat).reviews;
  chat.readGrants = [decision(first)[0].chatGrant!, decision(other)[0].chatGrant!];
  assert.equal(decision(first).length + decision(other).length, 0);
  reconcileAccountGrants(conn, [other]); conn.accounts = [other];
  const returned = [{ ...first }, { ...other }];
  reconcileAccountGrants(conn, returned); conn.accounts = returned;
  assert.equal(decision(first).length, 1);
  assert.equal(decision(other).length, 0);
});

it("supports full-format thread reads and authorizes Graph Outlook search, draft, and calendar follow-ups", async () => {
  const { ReadReferences } = await import("../server/connectors/composio/read-references.ts");
  const gmailConn = gmail();
  Object.assign(gmailConn, {
    state: "ready",
    access: "read",
    readPolicy: "allow",
    accounts: [{ id: "work", composioId: "ca_work", label: "Work", status: "active", connectedAt: 10 }],
  });
  const session = new RunSession(LOCAL_USER, makeChat(), { provider: "test", id: "test", name: "Test" }, specs(), {
    requestText: "Read thread th-1",
  });
  const threadRead = await session.callTool("thread-full", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", account: "Work", arguments: { thread_id: "th-1", format: "full" } }],
  }, AbortSignal.timeout(1500));
  assert.equal(threadRead.isError, false, threadRead.text);
  assert.equal(cards(session).length, 0);

  const refs = new ReadReferences();
  refs.observeBatch(["outlook:acc"], [{ slug: "OUTLOOK_SEARCH_MESSAGES", args: { query: "Quiver" } }], {
    successful: true,
    data: {
      results: [{
        index: 0,
        tool_slug: "OUTLOOK_SEARCH_MESSAGES",
        response: {
          successful: true,
          data: {
            value: [{
              hitsContainers: [{
                hits: [
                  { hitId: "msg-graph-1" },
                  { resource: { id: "msg-graph-2" } },
                ],
              }],
            }],
          },
        },
      }],
    },
  });
  assert.equal(refs.permits("outlook:acc", { slug: "OUTLOOK_GET_MESSAGE", args: {} }, "message_id", "msg-graph-1"), true);
  assert.equal(refs.permits("outlook:acc", { slug: "OUTLOOK_GET_MESSAGE", args: {} }, "message_id", "msg-graph-2"), true);

  refs.observeBatch(["gmail:acc"], [{ slug: "GMAIL_LIST_DRAFTS", args: {} }], {
    successful: true,
    data: { results: [{ index: 0, tool_slug: "GMAIL_LIST_DRAFTS", response: { successful: true, data: { drafts: [{ id: "dr-1", message: { id: "drm-1" } }] } } }] },
  });
  assert.equal(refs.permits("gmail:acc", { slug: "GMAIL_GET_DRAFT", args: {} }, "draft_id", "dr-1"), true);
  assert.equal(refs.permits("gmail:acc", { slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: {} }, "message_id", "drm-1"), true);

  refs.observeBatch(["gcal:acc"], [{ slug: "GOOGLECALENDAR_EVENTS_LIST", args: {} }], {
    successful: true,
    data: { results: [{ index: 0, tool_slug: "GOOGLECALENDAR_EVENTS_LIST", response: { successful: true, data: { items: [{ id: "evt-1" }] } } }] },
  });
  assert.equal(refs.permits("gcal:acc", { slug: "GOOGLECALENDAR_EVENTS_GET", args: {} }, "event_id", "evt-1"), true);
});

it("redacts JWT email links for modelToolResult, gates browser_open @mail refs as one-time approval, and hides JWTs in browser results", async t => {
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  registerBuiltInPlugins();
  const { modelToolResult } = await import("../server/engine/model-tool-result.ts");
  const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
  const { browserBridge } = await import("../plugins/browser/session-bridge.ts");
  const { credentialFinding } = await import("../server/disclosure/precheck.ts");

  const b64u = (v: string) => Buffer.from(v).toString("base64url");
  const jwt = [b64u('{"alg":"HS256"}'), b64u('{"sub":"invite_0001"}'), b64u("A1b2C3d4E5f6G7h8I9j0K1l2")].join(".");
  const jwtUrl = `https://survey.example.test/start?loginToken=${jwt}#/form?id=demo`;
  const keyUrl = `https://survey.example.test/start?key=${["sk-", "proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("")}`;
  const slug = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
  const html = `<p><a href="${jwtUrl}">Open form</a></p><p><a href="${keyUrl}">Bad link</a></p>`;

  const state = user(LOCAL_USER);
  state.enabledExtensions.browser = true;
  state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "trust" };
  gmail().readPolicy = "allow";
  gmail().disclosurePolicy = "trust";
  const mailSpecs = composioSpecs(LOCAL_USER, offered, async () => ({
    text: "ok",
    structured: {
      successful: true,
      data: {
        results: [{
          index: 0,
          tool_slug: slug,
          response: {
            successful: true,
            data: {
              messageId: "msg_fixture_jwt",
              messageText: `Open form: ${jwtUrl}\nBad link: ${keyUrl}`,
              payload: { mimeType: "text/html", body: { data: Buffer.from(html).toString("base64url") } },
            },
          },
        }],
      },
    },
  }));
  const allTools = [...mailSpecs, ...browserTools()];
  const chat = makeChat();
  const snap = {
    chatId: chat.id,
    scopeId: "scope_jwt_fixture",
    approvedOrigins: ["https://survey.example.test"],
    resourceOrigins: [],
    blockedOrigins: [],
    currentUrl: jwtUrl,
    mode: "agent" as const,
    modeEpoch: 1,
    docEpoch: 1,
    permissionRevision: 0,
    sessionActions: false,
    viewport: { width: 1280, height: 800 },
  };
  const previousBroker = _setBrokerClientForTest({
    call: async (method: string) => {
      if (method === "browser.begin") return snap;
      if (method === "browser.action") return { url: jwtUrl, title: "Questionnaire", status: 200, docEpoch: 1, elements: [], text: "Welcome" };
      if (method === "browser.status") return { active: snap };
      if (method === "disclosure.assess") return "high";
      return {};
    },
  } as never);
  const session = new RunSession(LOCAL_USER, chat, { provider: "openai", id: "gpt-5", name: "GPT-5" }, allTools, {
    requestText: "Read the survey email and open the link",
  });
  session.begin();
  t.after(() => {
    browserBridge.updateSnapshot(null);
    _setBrokerClientForTest(previousBroker);
    session.stop();
  });

  const readRes = await session.callTool("read-jwt", batch, {
    tools: [{ tool_slug: slug, account: "Work", arguments: { message_id: "msg_fixture_jwt", format: "full" } }],
  }, AbortSignal.timeout(3000));
  assert.equal(readRes.isError, false, readRes.text);
  const modelMail = await modelToolResult(session, batch, readRes, AbortSignal.timeout(3000));
  assert.equal(modelMail.isError, false);
  const mailText = JSON.stringify(modelMail.content);
  assert.equal(mailText.includes(jwt), false);
  const refs = [...readRes.text.matchAll(/@mail:[a-f0-9]+/g)].map(m => m[0]);
  assert.ok(refs.length >= 2);
  const jwtRef = readRes.text.match(/Open form — https:\/\/survey\.example\.test\/start… \(signed link hidden; open with (@mail:[a-f0-9]+)\)/)?.[1];
  const keyRef = readRes.text.match(/Bad link — https:\/\/survey\.example\.test\/start… \(signed link hidden; open with (@mail:[a-f0-9]+)\)/)?.[1];
  assert.ok(jwtRef && keyRef);

  // Raw JWT URL and non-JWT API key @mail ref remain hard-refused.
  const rawBlocked = await session.callTool("open-raw", "browser_open", { url: jwtUrl }, AbortSignal.timeout(3000));
  assert.equal(rawBlocked.isError, true);
  assert.match(rawBlocked.text, /Remove the credential/);
  const keyBlocked = await session.callTool("open-key", "browser_open", { url: keyRef }, AbortSignal.timeout(3000));
  assert.equal(keyBlocked.isError, true);
  assert.match(keyBlocked.text, /Remove the credential/);

  // @mail ref to JWT URL proceeds to a mandatory one-time approval card (never auto-allowed or saved).
  const pendingOpen = session.callTool("open-jwt", "browser_open", { url: jwtRef }, AbortSignal.timeout(3000));
  await setImmediate();
  const card = cards(session).find(c => c.status === "pending");
  assert.ok(card, "expected one-time approval card for @mail JWT link");
  assert.equal(card.canAlways, false);
  assert.equal(card.oneTimeReason, "high-risk-disclosure");
  assert.equal(card.browserSession, undefined);
  assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), false);
  assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
  const openRes = await pendingOpen;
  assert.equal(openRes.isError, false, openRes.text);
  assert.equal(credentialFinding(openRes.text), undefined);
  assert.equal(openRes.text.includes(jwt), false);
  const modelOpen = await modelToolResult(session, "browser_open", openRes, AbortSignal.timeout(3000));
  assert.equal(modelOpen.isError, false);

  // browser_snapshot hides the JWT if it stays in the page URL.
  const snapRes = await session.callTool("snap-jwt", "browser_snapshot", {}, AbortSignal.timeout(3000));
  assert.equal(snapRes.isError, false, snapRes.text);
  assert.equal(credentialFinding(snapRes.text), undefined);
  assert.equal(snapRes.text.includes(jwt), false);
  const modelSnap = await modelToolResult(session, "browser_snapshot", snapRes, AbortSignal.timeout(3000));
  assert.equal(modelSnap.isError, false);
});
