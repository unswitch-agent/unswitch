import assert from "node:assert/strict";
import { it } from "node:test";
import type { Chat, ConnectedAccount } from "../shared/types.ts";
import { providerAccountRoute } from "../server/connectors/composio/account-routing.ts";
import { composioSpecs, reviewFor, syncComposioStatusFromBroker } from "../server/connectors/composio/index.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { _reloadFromDiskForTest, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

function mixedSheets(status: "needs-attention" | "inactive") {
  const conn = resetUser(LOCAL_USER).connections.find(c => c.app === "google-sheets")!;
  conn.live = true;
  conn.state = "ready";
  conn.readPolicy = "allow";
  conn.disclosurePolicy = "trust";
  conn.accounts = [
    { id: "ca_sheets_work", composioId: "ca_sheets_work", alias: "Work", label: "work@example.test", status, connectedAt: 1 },
    { id: "ca_sheets_home", composioId: "ca_sheets_home", alias: "Home", label: "home@example.test", status: "active", connectedAt: 2 },
  ];
  return conn;
}

function chat(): Chat {
  return { id: "sheets-chat", title: "Sheets", projectId: null, model: null, pinned: false, memoryPaused: false,
    running: false, waiting: null, preview: "", createdAt: 1, updatedAt: 1 };
}

const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const read = { tool_slug: "GOOGLESHEETS_GET_SHEET_NAMES", arguments: { spreadsheet_id: "fixture-sheet" } };

it("requires an explicit, unambiguous, verified account when a sibling is unavailable", () => {
  for (const status of ["needs-attention", "inactive"] as const) {
    const conn = mixedSheets(status);
    const [work, home] = conn.accounts!;
    for (const selector of ["account", "connected_account_id"] as const) {
      for (const requested of [undefined, "", "   ", work.id, work.label, work.alias]) {
        assert.throws(() => providerAccountRoute(conn, requested, selector));
      }
      assert.equal(providerAccountRoute(conn, home.alias, selector)?.id, home.composioId);
      assert.throws(() => providerAccountRoute(conn, home.id, null));
    }
    home.alias = work.alias;
    assert.throws(() => providerAccountRoute(conn, "Work", "account"));
    assert.equal(providerAccountRoute(conn, home.id, "account")?.id, home.composioId);
    const placeholder: ConnectedAccount = { id: "default:google-sheets", status: "active", label: "Google Sheets account" };
    conn.accounts = [work, placeholder];
    assert.throws(() => providerAccountRoute(conn, undefined, "account"));
    assert.throws(() => providerAccountRoute(conn, placeholder.id, "account"));
    assert.equal(reviewFor(LOCAL_USER, { tools: [{ ...read, account: placeholder.id }] }).outcome, "refuse");
    conn.accounts = [home];
    assert.equal(providerAccountRoute(conn, undefined, "account")?.id, home.composioId);
  }
});

it("blocks the entire batch for missing or stale selectors and dispatches only a confirmed selection", async t => {
  mixedSheets("needs-attention");
  const dispatched: Record<string, unknown>[] = [];
  const specs = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object",
    properties: { tools: { items: { properties: { connected_account_id: { type: "string" } } } } },
  } }], async (_name, args) => {
    dispatched.push(args);
    return confirmedBatch(args);
  });
  const session = new RunSession(LOCAL_USER, chat(), { provider: "test", id: "test", name: "Test" }, specs);
  t.after(() => session.stop());
  const selected = { ...read, account: "Home" };
  const omitted = await session.callTool("omitted", batch, { tools: [selected, read] });
  assert.equal(omitted.isError, true);
  assert.match(omitted.text, /Some Google Sheets accounts are unavailable/);
  const stale = await session.callTool("stale", batch, { tools: [{ ...read, account: "work@example.test" }] });
  assert.equal(stale.isError, true);
  assert.match(stale.text, /Refresh Connections/);
  assert.doesNotMatch(stale.text, /@example\.test|ca_sheets_home|omit account|expired/i);
  assert.deepEqual(dispatched, []);
  const result = await session.callTool("confirmed", batch, { tools: [selected] });
  assert.equal(result.isError, false);
  assert.deepEqual(dispatched, [{ sync_response_to_workbench: false, tools: [{ ...read, connected_account_id: "ca_sheets_home" }] }]);
});

it("shows the active selector and distinguishes file denials from disconnections in text and voice prompts", async t => {
  mixedSheets("inactive");
  const broker = startTestBroker();
  t.after(() => broker.close());
  broker.vault.writeBlob("composio:oauth", { tokens: { access_token: "fixture-token" } });
  await syncComposioStatusFromBroker();
  for (const voice of [false, true]) {
    const prompt = buildSystemPrompt(user(LOCAL_USER), LOCAL_USER, chat(), { always: [], relevant: [] }, { voice });
    assert.match(prompt, /Google Sheets: some accounts are unavailable.*Home \[account: ca_sheets_home\]/);
    assert.doesNotMatch(prompt, /ca_sheets_work|@example\.test/);
    assert.match(prompt, /403 or PERMISSION_DENIED can be specific to one file or action/);
    assert.match(prompt, /Never drop the selector or switch accounts/);
  }
});

it("checks the provider before offering a chat sign-in link on another machine", async () => {
  const session = resetUser(LOCAL_USER);
  const search = "COMPOSIO_SEARCH_TOOLS", manage = "COMPOSIO_MANAGE_CONNECTIONS";
  const offered = [search, manage].map(name => ({ name, inputSchema: { type: "object", properties: { toolkits: { type: "array" } } } }));
  const calls: string[] = [];
  const specs = composioSpecs(LOCAL_USER, offered, async (name, args) => {
    calls.push(name);
    if (name === manage) {
      assert.deepEqual(args, { toolkits: ["gmail"] });
      return { text: "", structured: { gmail: { status: "INITIATED", redirect_url: "https://connect.composio.dev/link/fixture" } } };
    }
    return { text: "", structured: { data: { toolkit_connection_statuses: [
      { toolkit: "googlesheets", has_active_connection: true, accounts: [{ id: "googlesheets_fixture_account", status: "ACTIVE" }] },
      { toolkit: "gmail", has_active_connection: false, accounts: [] },
    ] } } };
  });
  const tool = specs.find(s => s.name === manage)!;
  const ctx = { userId: LOCAL_USER, chatId: "fixture", chatTitle: "", projectId: null, memoryAllowed: false };
  const result = await tool.run({ toolkits: ["googlesheets", "gmail"], reinitiate_all: true }, ctx);
  assert.match(result.text, /googlesheets: active/);
  assert.match(result.text, /active account IDs: googlesheets_fixture_account/);
  assert.equal(session.connections.find(c => c.app === "google-sheets")?.state, "ready");
  assert.deepEqual(calls, [search]);
  await tool.run({ toolkits: ["gmail"], force_new: true }, ctx);
  assert.deepEqual(calls, [search, search, manage]);
});

it("blocks an implicit change of Google identity on the same workbook and chat through a restart", async t => {
  const conn = mixedSheets("inactive");
  const [work, home] = conn.accounts!;
  work.status = "active";
  work.providerIdentity = "fixture-work-identity";
  home.providerIdentity = "fixture-home-identity";
  conn.accounts = [work];
  const thread = chat();
  user(LOCAL_USER).chats.push(thread);
  const sent: unknown[] = [];
  let deny = false;
  const specs = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object",
    properties: { tools: { items: { properties: { account: { type: "string" } } } } },
  } }], async (_name, args) => {
    sent.push(args.tools);
    return deny ? { text: "Denied", structured: { successful: false, data: { results: [
      { index: 0, tool_slug: read.tool_slug, error: { code: 403 } },
    ] } } } : confirmedBatch(args);
  });
  const first = new RunSession(LOCAL_USER, thread, { provider: "test", id: "test", name: "Test" }, specs);
  const opened = await first.callTool("opened", batch, { tools: [read] });
  assert.equal(opened.isError, false);
  assert.deepEqual(sent, [[{ ...read, account: work.id }]]);
  assert.equal(Object.keys(thread.sheetAccounts ?? {}).length, 1);
  assert.doesNotMatch(JSON.stringify(thread.sheetAccounts), /fixture|sheets|work|@/);
  first.stop();
  flush();
  _reloadFromDiskForTest();
  const state = user(LOCAL_USER);
  const current = state.connections.find(c => c.app === "google-sheets")!;
  current.accounts = [home];
  const resumed = state.chats.find(c => c.id === thread.id)!;
  const session = new RunSession(LOCAL_USER, resumed, { provider: "test", id: "test", name: "Test" }, specs);
  t.after(() => session.stop());
  const other = { ...read, arguments: { spreadsheet_id: "other-workbook" } };
  const rejected = await session.callTool("wrong-default", batch, { tools: [other, read] });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /previous Google Sheets account/);
  assert.doesNotMatch(rejected.text, /ca_sheets_home|@example\.test/);
  assert.equal(sent.length, 1);
  const opts = { chatId: thread.id };
  const check = () => reviewFor(LOCAL_USER, { tools: [read] }, opts, "account");
  assert.notEqual(reviewFor(LOCAL_USER, { tools: [read] }, { chatId: "different" }, "account").outcome, "refuse");
  assert.notEqual(reviewFor(LOCAL_USER, { tools: [other] }, opts, "account").outcome, "refuse");
  deny = true;
  const denied = await session.callTool("denied", batch, { tools: [{ ...read, account: home.id }] });
  assert.equal(denied.isError, true);
  assert.equal(sent.length, 2);
  assert.equal(check().outcome, "refuse");
  const restored = { ...work, id: "ca_sheets_restored", composioId: "ca_sheets_restored", connectedAt: 3 };
  current.accounts = [home, restored];
  const choice = check();
  assert.equal(choice.outcome, "refuse");
  assert.match(choice.reason, /previously opened with Google Sheets account ca_sheets_restored/);
  assert.doesNotMatch(choice.reason, /ca_sheets_home/);
  current.accounts = [restored];
  assert.notEqual(check().outcome, "refuse");
  current.accounts = [{ ...work, providerIdentity: home.providerIdentity }];
  assert.equal(check().outcome, "refuse");
});

it("uses only completed structured Sheets history when an older chat has no saved workbook digest", () => {
  const conn = mixedSheets("inactive");
  const home = conn.accounts![1];
  conn.accounts = [home];
  const thread = chat();
  const state = user(LOCAL_USER);
  state.chats.push(thread);
  const earlier = "googlesheets_fixture_previous";
  const approval = (id: string) => ({
    type: "approval" as const, id, app: "google-sheets" as const, status: "approved" as const, title: "Read", fields: [], kind: "read" as const,
    details: JSON.stringify([{ action: read.tool_slug, with: read.arguments, accountId: id }]),
  });
  const activity = { type: "activity" as const, id: "done", tool: batch, label: "Sheets", status: "done" as const };
  state.messages[thread.id] = [{ id: "earlier", role: "assistant", createdAt: 1, chatId: thread.id, parts: [
    activity, approval(earlier),
    { ...activity, id: "failed", status: "error" }, approval(home.id),
    { type: "text", id: "text", text: "Use " + home.id },
  ] }];
  const check = () => reviewFor(LOCAL_USER, { tools: [read] }, { chatId: thread.id }, "account");
  assert.equal(check().outcome, "refuse");
  home.providerAliases = [earlier];
  assert.notEqual(check().outcome, "refuse");
  delete home.providerAliases;
  state.messages[thread.id][0].parts?.push({ ...activity, id: "latest", trace: { args: { tools: [{ ...read, account: home.id }] } } });
  assert.notEqual(check().outcome, "refuse");
});
