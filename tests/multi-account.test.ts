import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Tool } from "@earendil-works/pi-mcp";
import type { ApprovalPart, Chat } from "../shared/types.ts";

const dataDir = mkdtempSync(join(tmpdir(), "unswitch-multi-acct-"));
process.env.UNSWITCH_DATA_DIR = dataDir;

const { applyConnectionStates, clearConnections, manageArgs, observeBuiltInAccountHandles, setAccountAlias, syncConnect } = await import("../server/connectors/composio/status.ts");
const { cleanRequest, composioSpecs, reviewFor } = await import("../server/connectors/composio/index.ts");
const { buildSystemPrompt } = await import("../server/engine/prompt.ts");
const { RunSession } = await import("../server/engine/session.ts");
const { flush, LOCAL_USER, resetUser, user } = await import("../server/store/db.ts");

after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("multi-account connections", () => {
  it("keeps unnamed Calendar accounts distinct across refreshes and prefers profile information when it arrives", async () => {
    resetUser(LOCAL_USER);
    const sync = (accounts: Record<string, unknown>[]) => applyConnectionStates(LOCAL_USER, { googlecalendar: {
      connected_accounts: accounts.map(a => ({ status: "ACTIVE", ...a })),
    } });
    const one = { id: "ca_first", account: "ca_first", alias: "ca_first" }, two = { id: "ca_second" };
    sync([one, two]);
    const conn = user(LOCAL_USER).connections.find(c => c.app === "google-calendar")!;
    const names = () => conn.accounts!.map(a => [a.id, a.label]);
    assert.deepEqual(names(), [["ca_first", "Google Calendar account"], ["ca_second", "Google Calendar account 2"]]);
    const activation = conn.accounts![0].connectedAt!;
    sync([two, one]);
    assert.deepEqual(names(), [["ca_second", "Google Calendar account 2"], ["ca_first", "Google Calendar account"]]);
    assert.equal(setAccountAlias(LOCAL_USER, conn.app, one.id, "Work"), true);
    sync([{ ...one, alias: "Provider alias", current_user_info: {}, currentUserInfo: { displayName: "Alice", email: "alice@example.test" } }, two]);
    sync([one, two]);
    assert.deepEqual(names(), [["ca_first", "alice@example.test"], ["ca_second", "Google Calendar account 2"]]);
    assert.equal(conn.account, "Work (alice@example.test), Google Calendar account 2");
    assert.equal(conn.accounts![0].connectedAt, activation);
    const { settingsRoutes } = await import("../server/routes/settings.ts");
    assert.equal((await settingsRoutes.request("/settings", { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ locale: "pt-BR" }) })).status, 200);
    assert.equal(conn.account, "Work (alice@example.test), Conta Google Calendar 2");
    sync([two, { account: "ca_lookup" }]);
    const indirect = conn.accounts!.find(a => a.id === "acct:ca_lookup")!;
    assert.equal(indirect.label, "Conta Google Calendar 3");
    assert.equal(indirect.composioId, undefined);
  });

  it("repairs a previously saved Calendar ID label at startup without changing routing or consent", () => {
    const state = resetUser(LOCAL_USER);
    const conn = state.connections.find(c => c.app === "google-calendar")!;
    const account = { id: "ca_legacy", composioId: "ca_legacy", label: "ca_legacy", status: "active" as const, connectedAt: 12 };
    const grant = { kind: "write" as const, accountId: account.id, connectedAt: 12 };
    Object.assign(conn, { live: true, state: "ready", account: account.id, accounts: [account], standing: [grant] });
    flush();
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { user } from "./server/store/db.ts";
      process.stdout.write(JSON.stringify(user().connections.find(c => c.app === "google-calendar")));
    `], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dataDir, UNSWITCH_DATA_DIR: dataDir } });
    const restored = JSON.parse(output);
    assert.equal(restored.account, "Google Calendar account");
    assert.deepEqual(restored.accounts, [{ ...account, label: "Google Calendar account", fallbackNumber: 1 }]);
    assert.deepEqual(restored.standing, [grant]);
  });

  it("parses multiple accounts per app from nested connected_accounts arrays and preserves local aliases", () => {
    resetUser(LOCAL_USER);
    const newlyReady = applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            { id: "ca_gmail_work", status: "ACTIVE", alias: "Work", current_user_info: { email: "alice@company.com" } },
            { id: "ca_gmail_home", status: "ACTIVE", current_user_info: { email: "alice@gmail.com" } },
          ],
        },
        googledrive: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            { id: "ca_drive_1", status: "ACTIVE", current_user_info: { email: "alice@company.com" } },
            { id: "ca_drive_2", status: "ACTIVE", current_user_info: { email: "alice@gmail.com" } },
          ],
        },
      },
    });

    assert.deepEqual(newlyReady.sort(), ["gmail", "google-drive"]);
    const gmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    assert.equal(gmail.state, "ready");
    assert.equal(gmail.accounts?.length, 2);
    assert.equal(gmail.accounts?.[0].composioId, "ca_gmail_work");
    assert.equal(gmail.accounts?.[0].alias, "Work");
    assert.equal(gmail.accounts?.[0].label, "alice@company.com");
    assert.equal(gmail.accounts?.[1].composioId, "ca_gmail_home");
    assert.equal(gmail.accounts?.[1].label, "alice@gmail.com");
    assert.equal(gmail.account, "Work (alice@company.com), alice@gmail.com");

    // Set a local alias on the second Gmail account and confirm it survives a subsequent sync.
    assert.equal(setAccountAlias(LOCAL_USER, "gmail", "ca_gmail_home", "Personal"), true);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            { id: "ca_gmail_work", status: "ACTIVE", alias: "Work", current_user_info: { email: "alice@company.com" } },
            { id: "ca_gmail_home", status: "ACTIVE", current_user_info: { email: "alice@gmail.com" } },
          ],
        },
      },
    });
    const syncedGmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    assert.equal(syncedGmail.accounts?.[1].alias, "Personal");
    assert.equal(syncedGmail.account, "Work (alice@company.com), Personal (alice@gmail.com)");

    // Confirm accounts are persisted to state.json.
    flush();
    const saved = JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as { users: Record<string, { connections: { app: string; accounts?: unknown[] }[] }> };
    const persistedGmail = saved.users[LOCAL_USER].connections.find((c) => c.app === "gmail");
    assert.equal(persistedGmail?.accounts?.length, 2);
  });

  it("parses flat v3 item lists and merges single-account updates without dropping existing accounts", () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      items: [
        { id: "ca_out_1", toolkit: { slug: "outlook" }, status: "ACTIVE", email: "alice@corp.com" },
        { id: "ca_out_2", toolkit: { slug: "outlook" }, status: "ACTIVE", email: "alice@outlook.com" },
        { id: "ca_cal_1", toolkit: { slug: "googlecalendar" }, status: "ACTIVE", email: "alice@corp.com" },
        { id: "ca_cal_2", toolkit: { slug: "googlecalendar" }, status: "ACTIVE", email: "alice@gmail.com" },
      ],
    });

    const outlook = user(LOCAL_USER).connections.find((c) => c.app === "outlook")!;
    const calendar = user(LOCAL_USER).connections.find((c) => c.app === "google-calendar")!;
    assert.equal(outlook.accounts?.length, 2);
    assert.equal(calendar.accounts?.length, 2);

    // Non-list single-account snippet adds a 3rd Outlook account without dropping the first 2.
    applyConnectionStates(LOCAL_USER, {
      outlook: {
        status: "ACTIVE",
        connected_account_id: "ca_out_3",
        email: "board@nonprofit.org",
      },
    });
    assert.equal(outlook.accounts?.length, 3);
    assert.deepEqual(
      outlook.accounts?.map((a) => a.composioId),
      ["ca_out_1", "ca_out_2", "ca_out_3"],
    );

    // Explicit disconnect clears accounts cleanly.
    applyConnectionStates(LOCAL_USER, {
      outlook: { has_active_connection: false, connected_accounts: [] },
    });
    assert.equal(outlook.state, "needs-setup");
    assert.equal(outlook.accounts, undefined);
    assert.equal(outlook.account, undefined);
  });

  it("builds multi-account initiation args from Composio tool schemas", () => {
    const toolWithFlags = {
      name: "COMPOSIO_MANAGE_CONNECTIONS",
      inputSchema: {
        type: "object",
        properties: {
          toolkits: { type: "array" },
          reinitiate_all: { type: "boolean" },
          allow_multiple: { type: "boolean" },
          alias: { type: "string" },
        },
      },
    } as unknown as Tool;

    assert.deepEqual(manageArgs(toolWithFlags, ["gmail"]), { toolkits: ["gmail"] });
    assert.deepEqual(manageArgs(toolWithFlags, ["gmail"], { addAnother: true, alias: "Work" }), {
      toolkits: ["gmail"],
      alias: "Work",
      allow_multiple: true,
    });
  });

  it("surfaces resolved account labels on single and multi-action approval cards", () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          connected_accounts: [
            { id: "ca_gmail_work", status: "ACTIVE", alias: "Work", current_user_info: { email: "alice@company.com" } },
            { id: "ca_gmail_home", status: "ACTIVE", alias: "Personal", current_user_info: { email: "alice@gmail.com" } },
          ],
        },
      },
    });

    const single = reviewFor(LOCAL_USER, {
      tools: [
        {
          tool_slug: "GMAIL_SEND_EMAIL",
          account: "ca_gmail_work",
          arguments: { to: "bob@company.com", subject: "Status", body: "On track." },
        },
      ],
    });
    assert.equal(single.outcome, "ask");
    assert.equal(single.request.account, "Work (alice@company.com)");
    assert.ok(single.request.fields.some((f) => f.label === "Account" && f.value === "Work (alice@company.com)"));

    const batch = reviewFor(LOCAL_USER, {
      tools: [
        { tool_slug: "GMAIL_SEND_EMAIL", account: "ca_gmail_work", arguments: { to: "a@company.com", body: "Hi" } },
        { tool_slug: "GMAIL_SEND_EMAIL", account: "ca_gmail_home", arguments: { to: "mom@example.com", body: "Hey" } },
      ],
    });
    assert.equal(batch.outcome, "ask");
    assert.equal(batch.request.account, undefined);
    assert.ok(batch.request.fields.some((f) => f.label === "Gmail (Work (alice@company.com))"));
    assert.ok(batch.request.fields.some((f) => f.label === "Gmail (Personal (alice@gmail.com))"));
  });

  it("lists all connected accounts and account IDs in the system prompt and clears them on sign-out", () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          connected_accounts: [
            { id: "ca_gmail_work", status: "ACTIVE", alias: "Work", current_user_info: { email: "alice@company.com" } },
            { id: "ca_gmail_home", status: "ACTIVE", alias: "Personal", current_user_info: { email: "alice@gmail.com" } },
          ],
        },
      },
    });

    const state = user(LOCAL_USER);
    const chat = {
      id: "c1",
      title: "Test",
      projectId: null,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });

    assert.match(prompt, /Gmail: connected \(2 accounts: Work \[account: ca_gmail_work\]; Personal \[account: ca_gmail_home\]\)/);
    assert.equal(prompt.includes("alice@company.com"), false, "system prompt minimizes raw email addresses");
    assert.equal(prompt.includes("alice@gmail.com"), false, "system prompt minimizes raw email addresses");

    clearConnections(LOCAL_USER);
    const cleared = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    assert.equal(cleared.state, "needs-setup");
    assert.equal(cleared.accounts, undefined);
    assert.equal(cleared.account, undefined);
  });

  it("correlates built-in Composio search handles to verified accounts and dispatches canonical ca_* IDs", { timeout: 15_000 }, async () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            {
              id: "ca_gmail_primary",
              status: "ACTIVE",
              created_at: "2026-01-02T00:00:00.000Z",
              current_user_info: { email: "alice@example.test" },
            },
          ],
        },
        googlesheets: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            {
              id: "ca_sheets_primary",
              status: "ACTIVE",
              created_at: "2026-01-03T00:00:00.000Z",
              current_user_info: { email: "work@example.test" },
            },
          ],
        },
      },
    });

    const dispatched: Record<string, unknown>[] = [];
    const batchSchema = {
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: {
            type: "object",
            properties: {
              tool_slug: { type: "string" },
              account: { type: "string" },
              arguments: { type: "object" },
            },
          },
        },
      },
    };
    const searchPayload = {
      successful: true,
      data: {
        results: [{ index: 1, use_case: "Google Sheets formatting", primary_tool_slugs: ["GOOGLESHEETS_FORMAT_CELL"] }],
        toolkit_connection_statuses: [
          {
            toolkit: "googlesheets",
            has_active_connection: true,
            account_selection: "required",
            accounts: [
              {
                id: "googlesheets_acct1",
                user_info: { email: "work@example.test" },
                status: "ACTIVE",
                created_at: "2026-01-03T00:00:00.000Z",
                is_default: true,
              },
              {
                id: "googlesheets_acct2",
                user_info: { email: "work@example.test" },
                status: "ACTIVE",
                created_at: "2026-01-01T00:00:00.000Z",
                is_default: false,
              },
            ],
          },
          {
            toolkit: "gmail",
            has_active_connection: true,
            account_selection: "required",
            accounts: [
              {
                id: "gmail_acct1",
                user_info: { email: "alice@example.test" },
                status: "ACTIVE",
                created_at: "2026-01-02T00:00:00.000Z",
                is_default: true,
              },
              {
                id: "gmail_acct2",
                user_info: { email: "alice@example.test" },
                status: "ACTIVE",
                created_at: "2026-01-01T12:00:00.000Z",
                is_default: false,
              },
            ],
          },
        ],
      },
    };
    const specs = composioSpecs(
      LOCAL_USER,
      [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: batchSchema },
      ],
      async (name, args) => {
        if (name === "COMPOSIO_SEARCH_TOOLS") {
          return { text: JSON.stringify(searchPayload), structured: searchPayload };
        }
        dispatched.push(args);
        return {
          text: "",
          structured: {
            successful: true,
            data: {
              results: [
                {
                  index: 0,
                  tool_slug: "GMAIL_FETCH_EMAILS",
                  response: { successful: true, data: { messages: [{ messageId: "m1", subject: "Vendor" }] } },
                },
              ],
            },
          },
        };
      },
    );

    user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.disclosurePolicy = "trust";

    const chat: Chat = {
      id: "chat-vendor",
      title: "Vendor",
      projectId: null,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs, {
      requestText: "I received an email from Vendor with an updated portfolio allocation.",
    });
    try {
      const searchPending = session.callTool("call-search", "COMPOSIO_SEARCH_TOOLS", {
        queries: [{ use_case: "Google Sheets formatting" }],
      });
      for (let i = 0; i < 20; i++) {
        await setImmediate();
        if ((session.current.parts ?? []).some((p) => p.type === "approval" && p.status === "pending")) break;
      }
      const searchCard = (session.current.parts ?? []).find(
        (p): p is ApprovalPart => p.type === "approval" && p.status === "pending",
      )!;
      assert.ok(searchCard, "COMPOSIO_SEARCH_TOOLS should prompt for lookup review");
      assert.equal(session.decide({ partId: searchCard.id, decision: "approve", via: "click" }), true);
      assert.equal((await searchPending).isError, false);

      const gmailAcct = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts![0];
      const sheetsAcct = user(LOCAL_USER).connections.find((c) => c.app === "google-sheets")!.accounts![0];
      assert.deepEqual(gmailAcct.providerAliases, ["gmail_acct1"]);
      assert.deepEqual(sheetsAcct.providerAliases, ["googlesheets_acct1"]);

      const execRes = await session.callTool("call-gmail", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [
          {
            tool_slug: "GMAIL_FETCH_EMAILS",
            account: "gmail_acct1",
            arguments: { query: "from:vendor" },
          },
        ],
      });
      assert.equal(execRes.isError, false);
      assert.deepEqual(dispatched, [
        {
          sync_response_to_workbench: false,
          tools: [
            {
              tool_slug: "GMAIL_FETCH_EMAILS",
              account: "ca_gmail_primary",
              arguments: { query: "from:vendor" },
            },
          ],
        },
      ]);
      const gmailActivity = (session.current.parts ?? []).find(
        (p) => p.type === "activity" && p.tool === "COMPOSIO_MULTI_EXECUTE_TOOL",
      );
      assert.equal(gmailActivity?.type === "activity" ? gmailActivity.label : "", "Gmail (alice@example.test): Fetch emails");
      assert.ok(chat.privateSources?.includes("gmail:ca_gmail_primary"));
      assert.equal(
        (session.current.parts ?? []).some((p) => p.type === "approval" && p.status === "pending"),
        false,
      );

      // Unmatched older or attacker-invented handles must fail closed with zero provider dispatches.
      const beforeCount = dispatched.length;
      for (const badHandle of ["gmail_acct2", "gmail_attacker-fake"]) {
        const refused = await session.callTool(`bad-${badHandle}`, "COMPOSIO_MULTI_EXECUTE_TOOL", {
          tools: [
            {
              tool_slug: "GMAIL_FETCH_EMAILS",
              account: badHandle,
              arguments: { query: "from:vendor" },
            },
          ],
        });
        assert.equal(refused.isError, true);
        assert.match(refused.text, /No active connected account matched/);
      }
      assert.equal(dispatched.length, beforeCount);
    } finally {
      session.stop();
    }
  });

  it("revokes a learned Sheets handle when discovery binds it to a different account", () => {
    const conn = resetUser(LOCAL_USER).connections.find(c => c.app === "google-sheets")!;
    const work = "ca_sheets_work", home = "ca_sheets_home";
    applyConnectionStates(LOCAL_USER, { googlesheets: { connected_accounts: [
      { id: work, status: "ACTIVE", alias: "Work" }, { id: home, status: "ACTIVE" },
    ] } });
    const handle = "googlesheets_fixture_work", other = "googlesheets_fixture_other";
    const observe = (...pairs: [string, string][]) => observeBuiltInAccountHandles(LOCAL_USER, {
      data: { toolkit_connection_statuses: [{ toolkit: "googlesheets", accounts: pairs.map(([id, connected_account_id]) =>
        ({ id, connected_account_id, status: "ACTIVE" })) }] },
    });
    const request = (account: string) => cleanRequest(LOCAL_USER, [{ slug: "GOOGLESHEETS_GET_SHEET_NAMES", args: {}, account }]);
    assert.equal(observe([handle, work], [other, work]), true);
    assert.deepEqual(request(handle), request(work));
    const before = conn.accounts!.map(a => [a.id, a.alias, a.connectedAt]);
    assert.equal(observe(["googlesheets_Fixture_work", home]), true);
    assert.throws(() => request(handle));
    assert.deepEqual(request(other), request(work));
    assert.deepEqual(conn.accounts!.map(a => [a.id, a.alias, a.connectedAt]), before);
    assert.equal(conn.accounts![1].providerAliases, undefined);
    for (const [first, second] of [[work, home], [home, work]]) {
      assert.equal(observe([handle, first], [handle, second]), false);
      assert.throws(() => request(handle));
    }
    assert.equal(observe([other, "ca_sheets_unknown"]), true);
    assert.throws(() => request(other));
  });

  it("rejects a different Google identity even on the sole default Sheets handle or a matching email", () => {
    const conn = resetUser(LOCAL_USER).connections.find(c => c.app === "google-sheets")!;
    const email = "work@example.test", handle = "googlesheets_fixture_work";
    applyConnectionStates(LOCAL_USER, { googlesheets: { connected_accounts: [
      { id: "ca_sheets_work", status: "ACTIVE", user_info: { sub: "fixture-work", email } },
    ] } });
    const observe = (sub: string, address?: string) => observeBuiltInAccountHandles(LOCAL_USER, {
      toolkit_connection_statuses: [{ toolkit: "googlesheets", accounts: [
        { id: handle, status: "ACTIVE", is_default: true, user_info: { sub, email: address } },
      ] }],
    });
    const request = () => cleanRequest(LOCAL_USER, [{ slug: "GOOGLESHEETS_GET_SHEET_NAMES", args: {}, account: handle }]);
    assert.equal(observe("fixture-home"), false);
    assert.equal(observe("fixture-home", email), false);
    assert.throws(request);
    assert.equal(observe("fixture-work", email), true);
    assert.deepEqual(conn.accounts![0].providerAliases, [handle]);
    assert.equal(observe("fixture-home"), true);
    assert.equal(conn.accounts![0].providerAliases, undefined);
    assert.throws(request);
  });

  it("clears built-in handles on account replacement or sign-out and isolates multi-account and legacy cases", () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            {
              id: "ca_work",
              status: "ACTIVE",
              created_at: "2026-12-01T00:00:00.000Z",
              current_user_info: { email: "work@company.com" },
            },
            {
              id: "ca_home",
              status: "ACTIVE",
              created_at: "2026-12-02T00:00:00.000Z",
              current_user_info: { email: "home@gmail.com" },
            },
          ],
        },
      },
    });

    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [
              { id: "gmail_work-handle", status: "ACTIVE", created_at: "2026-12-01T00:00:00.000Z", user_info: { email: "work@company.com" } },
              { id: "gmail_home-handle", status: "ACTIVE", created_at: "2026-12-02T00:00:00.000Z", user_info: { email: "home@gmail.com" } },
            ],
          },
        ],
      }),
      true,
    );
    assert.deepEqual(
      reviewFor(LOCAL_USER, {
        tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "gmail_work-handle", arguments: { to: "b@company.com", body: "Hi" } }],
      }).outcome,
      "ask",
    );
    assert.equal(
      reviewFor(LOCAL_USER, {
        tools: [{ tool_slug: "GMAIL_SEND_EMAIL", account: "gmail_home-handle", arguments: { to: "b@company.com", body: "Hi" } }],
      }).outcome,
      "ask",
    );
    // Changing providerConnectedAt / replacing account must drop previously bound providerAliases.
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            {
              id: "ca_work_new",
              status: "ACTIVE",
              created_at: "2026-12-03T00:00:00.000Z",
              current_user_info: { email: "work@company.com" },
            },
          ],
        },
      },
    });
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts![0].providerAliases, undefined);
    assert.equal(
      reviewFor(LOCAL_USER, {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_work-handle", arguments: {} }],
      }).outcome,
      "refuse",
    );

    // ClearConnections also clears bound handles cleanly.
    observeBuiltInAccountHandles(LOCAL_USER, {
      items: [{ id: "gmail_work-rebound", connected_account_id: "ca_work_new", toolkit: "gmail", status: "ACTIVE" }],
    });
    assert.deepEqual(user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts![0].providerAliases, ["gmail_work-rebound"]);
    clearConnections(LOCAL_USER);
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts, undefined);

    // Legacy account without providerConnectedAt: ambiguous same-email records fail closed; unique default binds strictly.
    resetUser(LOCAL_USER);
    const gmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    Object.assign(gmail, {
      live: true,
      state: "ready",
      account: "legacy@example.test",
      accounts: [{ id: "ca_legacy", composioId: "ca_legacy", label: "legacy@example.test", status: "active" as const, connectedAt: 100 }],
    });
    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [
              { id: "gmail_ambig-1", status: "ACTIVE", is_default: false, user_info: { email: "legacy@example.test" } },
              { id: "gmail_ambig-2", status: "ACTIVE", is_default: false, user_info: { email: "legacy@example.test" } },
            ],
          },
        ],
      }),
      false,
    );
    assert.equal(gmail.accounts![0].providerAliases, undefined);
    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [
              { id: "gmail_legacy-def", status: "ACTIVE", is_default: true, user_info: { email: "legacy@example.test" } },
              { id: "gmail_legacy-alt", status: "ACTIVE", is_default: false, user_info: { email: "legacy@example.test" } },
            ],
          },
        ],
      }),
      true,
    );
    assert.deepEqual(gmail.accounts![0].providerAliases, ["gmail_legacy-def"]);

    // Placeholders (default:<app>) without composioId never receive providerAliases.
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, { results: { gmail: { has_active_connection: true, status: "ACTIVE" } } });
    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [{ id: "gmail_placeholder-handle", status: "ACTIVE", is_default: true }],
          },
        ],
      }),
      false,
    );
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts![0].providerAliases, undefined);
  });

  it("preserves provider-issued <toolkit>_<handle> IDs across built-in connectors, active lists, singular connections, and already_active statuses", async () => {
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      result: JSON.stringify({
        results: {
          gmail: {
            status: "already_active",
            accounts: [
              { id: "gmail_work-handle" },
              { id: "gmail_home-handle" },
            ],
          },
          one_drive: {
            status: "ACTIVE",
            active_connections: ["one_drive_work-handle"],
          },
          googlesheets: {
            status: "already_connected",
            active_connection_id: "googlesheets_demo-acct",
          },
          outlook: {
            status: "ACTIVE",
            active_connection: { id: "outlook_home-handle" },
          },
          slack: {
            status: "ACTIVE",
            connected_accounts: [
              { id: "slack", status: "ACTIVE" },
              { id: "GMAIL_FETCH_EMAILS", status: "ACTIVE" },
              { id: "me", status: "ACTIVE" },
            ],
          },
        },
      }),
    });

    const state = user(LOCAL_USER);
    const gmail = state.connections.find((c) => c.app === "gmail")!;
    assert.equal(gmail.state, "ready");
    assert.deepEqual(
      gmail.accounts?.map((a) => [a.id, a.composioId, a.label]),
      [
        ["gmail_work-handle", "gmail_work-handle", "Gmail account"],
        ["gmail_home-handle", "gmail_home-handle", "Gmail account 2"],
      ],
    );
    assert.equal(gmail.account, "Gmail account, Gmail account 2");

    const onedrive = state.connections.find((c) => c.app === "onedrive")!;
    assert.deepEqual(
      onedrive.accounts?.map((a) => [a.id, a.composioId, a.label]),
      [["one_drive_work-handle", "one_drive_work-handle", "OneDrive account"]],
    );

    const sheets = state.connections.find((c) => c.app === "google-sheets")!;
    assert.deepEqual(
      sheets.accounts?.map((a) => [a.id, a.composioId, a.label]),
      [["googlesheets_demo-acct", "googlesheets_demo-acct", "Google Sheets account"]],
    );

    const outlook = state.connections.find((c) => c.app === "outlook")!;
    assert.deepEqual(
      outlook.accounts?.map((a) => [a.id, a.composioId, a.label]),
      [["outlook_home-handle", "outlook_home-handle", "Outlook account"]],
    );

    // Bare toolkit names, ALL-CAPS tool slugs, and generic words ("me") must never become composioId.
    const slack = state.connections.find((c) => c.app === "slack")!;
    assert.equal(slack.accounts?.some((a) => Boolean(a.composioId)), false);

    // Executing GMAIL_GET_PROFILE + GMAIL_FETCH_EMAILS on each <toolkit>_<handle> account must succeed.
    gmail.disclosurePolicy = "trust";
    const dispatched: Record<string, unknown>[] = [];
    const specs = composioSpecs(
      LOCAL_USER,
      [
        {
          name: "COMPOSIO_MULTI_EXECUTE_TOOL",
          inputSchema: {
            type: "object",
            properties: {
              tools: {
                type: "array",
                items: {
                  type: "object",
                  properties: { tool_slug: { type: "string" }, account: { type: "string" }, arguments: { type: "object" } },
                },
              },
            },
          },
        },
      ],
      async (_name, args) => {
        dispatched.push(args);
        return {
          text: "",
          structured: {
            successful: true,
            data: {
              results: [
                { index: 0, tool_slug: "GMAIL_GET_PROFILE", response: { successful: true, data: { emailAddress: "work@example.test" } } },
                { index: 1, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [] } } },
              ],
            },
          },
        };
      },
    );
    const chat: Chat = {
      id: "chat-handles",
      title: "Handles",
      projectId: null,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs, {
      requestText: "Check my recent emails.",
    });
    try {
      for (const handle of ["gmail_work-handle", "gmail_home-handle"]) {
        const res = await session.callTool(`fetch-${handle}`, "COMPOSIO_MULTI_EXECUTE_TOOL", {
          tools: [
            { tool_slug: "GMAIL_GET_PROFILE", account: handle, arguments: {} },
            { tool_slug: "GMAIL_FETCH_EMAILS", account: handle, arguments: { max_results: 5 } },
          ],
        });
        assert.equal(res.isError, false, `expected ${handle} to succeed: ${res.text}`);
      }
      assert.equal(dispatched.length, 2);
      assert.deepEqual(
        dispatched.map((req) => (req.tools as { account?: string }[]).map((t) => t.account)),
        [
          ["gmail_work-handle", "gmail_work-handle"],
          ["gmail_home-handle", "gmail_home-handle"],
        ],
      );
      const labels = (session.current.parts ?? [])
        .filter((p) => p.type === "activity")
        .map((p) => p.label);
      assert.deepEqual(labels, [
        "Gmail (Gmail account): Get profile and 1 more",
        "Gmail (Gmail account 2): Get profile and 1 more",
      ]);
    } finally {
      session.stop();
    }
  });

  it("observes built-in account handles from COMPOSIO_GET_TOOL_SCHEMAS and handles missing/truncated timestamps and fallback labels", { timeout: 15_000 }, async () => {
    resetUser(LOCAL_USER);
    // Simulate a connected Gmail account whose sync response omitted email and created_at (fallback label "Gmail account").
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [{ id: "ca_gmail_primary", status: "ACTIVE" }],
        },
      },
    });
    const gmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    gmail.disclosurePolicy = "trust";
    assert.equal(gmail.accounts?.[0]?.label, "Gmail account");
    assert.equal(gmail.accounts?.[0]?.fallbackNumber, 1);

    const dispatched: Record<string, unknown>[] = [];
    const schemaPayload = {
      successful: true,
      data: {
        tool_schemas: {
          GMAIL_GET_PROFILE: { input_parameters: { type: "object", properties: {} } },
          GMAIL_FETCH_EMAILS: { input_parameters: { type: "object", properties: { max_results: { type: "number" } } } },
        },
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            has_active_connection: true,
            accounts: [
              { id: "gmail_demo-handle", status: "ACTIVE", is_default: true, created_at: "2026-01-02T00:00:00Z" },
              { id: "gmail_alt-handle", status: "ACTIVE", is_default: false, created_at: "2025-12-01T00:00:00Z" },
              { id: "gmail_legacy-handle", status: "ACTIVE", is_default: false, created_at: "2025-11-01T00:00:00Z" },
            ],
          },
        ],
      },
    };
    const specs = composioSpecs(
      LOCAL_USER,
      [
        {
          name: "COMPOSIO_GET_TOOL_SCHEMAS",
          inputSchema: { type: "object", properties: { tool_slugs: { type: "array", items: { type: "string" } } } },
        },
        {
          name: "COMPOSIO_MULTI_EXECUTE_TOOL",
          inputSchema: {
            type: "object",
            properties: {
              tools: {
                type: "array",
                items: {
                  type: "object",
                  properties: { tool_slug: { type: "string" }, account: { type: "string" }, arguments: { type: "object" } },
                },
              },
            },
          },
        },
      ],
      async (name, args) => {
        if (name === "COMPOSIO_GET_TOOL_SCHEMAS") {
          return { text: JSON.stringify(schemaPayload), structured: schemaPayload };
        }
        dispatched.push(args);
        return {
          text: "",
          structured: {
            successful: true,
            data: {
              results: [
                { index: 0, tool_slug: "GMAIL_GET_PROFILE", response: { successful: true, data: { emailAddress: "alice@example.test" } } },
                { index: 1, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [{ messageId: "m_1" }] } } },
              ],
            },
          },
        };
      },
    );
    const chat: Chat = {
      id: "chat-schema-obs",
      title: "Schemas",
      projectId: null,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs, {
      requestText: "Fetch my latest Gmail messages.",
    });
    try {
      const schemaRes = await session.callTool("call-schemas", "COMPOSIO_GET_TOOL_SCHEMAS", {
        tool_slugs: ["GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS"],
      });
      assert.equal(schemaRes.isError, false);
      // Only the unambiguous default handle should bind to the sole verified account.
      assert.deepEqual(gmail.accounts?.[0]?.providerAliases, ["gmail_demo-handle"]);

      const execRes = await session.callTool("call-gmail", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [
          { tool_slug: "GMAIL_GET_PROFILE", account: "gmail_demo-handle", arguments: {} },
          { tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_demo-handle", arguments: { max_results: 5 } },
        ],
      });
      assert.equal(execRes.isError, false);
      assert.equal(dispatched.length, 1);
      assert.deepEqual(
        (dispatched[0].tools as { account?: string }[]).map((t) => t.account),
        ["ca_gmail_primary", "ca_gmail_primary"],
      );

      // Non-default handles stay fail-closed without suggesting a different account.
      const refused = await session.callTool("call-alt", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_alt-handle", arguments: {} }],
      });
      assert.equal(refused.isError, true);
      assert.match(refused.text, /No active connected account matched/);
      assert.match(refused.text, /Refresh Connections/);
      assert.doesNotMatch(refused.text, /ca_gmail_primary|omit account/i);
      assert.equal(dispatched.length, 1);
    } finally {
      session.stop();
    }

    // Millisecond-truncated timestamps match even when the local account still has a fallback label ("Gmail account").
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [{ id: "ca_gmail_ms", status: "ACTIVE", created_at: "2026-01-02T00:00:00.456Z" }],
        },
      },
    });
    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [
              { id: "gmail_test-acct", status: "ACTIVE", created_at: "2026-01-02T00:00:00Z", user_info: { email: "alice@example.test" } },
            ],
          },
        ],
      }),
      true,
    );
    assert.deepEqual(
      user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts?.[0]?.providerAliases,
      ["gmail_test-acct"],
    );

    // Conflicting emails must still fail closed even on a single local account without providerConnectedAt.
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [{ id: "ca_gmail_alice", status: "ACTIVE", current_user_info: { email: "alice@example.test" } }],
        },
      },
    });
    assert.equal(
      observeBuiltInAccountHandles(LOCAL_USER, {
        toolkit_connection_statuses: [
          {
            toolkit: "gmail",
            accounts: [
              { id: "gmail_fake-handle", status: "ACTIVE", is_default: true, user_info: { email: "bob@example.test" } },
            ],
          },
        ],
      }),
      false,
    );
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.accounts?.[0]?.providerAliases, undefined);
  });

  it("gives retryable, PII-free account ID guidance on omitted read selectors and unmatched handles while failing closed", async () => {
    const batchSchema = {
      type: "object",
      properties: {
        tools: {
          type: "array",
          items: {
            type: "object",
            properties: { tool_slug: { type: "string" }, account: { type: "string" }, arguments: { type: "object" } },
          },
        },
      },
    };
    const makeSession = (onDispatch: (args: Record<string, unknown>) => void) => {
      const specs = composioSpecs(
        LOCAL_USER,
        [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: batchSchema }],
        async (_name, args) => {
          onDispatch(args);
          return {
            text: "",
            structured: {
              successful: true,
              data: { results: [{ index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [] } } }] },
            },
          };
        },
      );
      const chat: Chat = {
        id: "chat-guidance",
        title: "Guidance",
        projectId: null,
        model: null,
        pinned: false,
        memoryPaused: false,
        running: false,
        waiting: null,
        preview: "",
        createdAt: 1,
        updatedAt: 1,
      };
      return new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, specs, {
        requestText: "Check my inbox.",
      });
    };

    // 1. Multi-account Gmail: omitted read selector AND unmatched handle are retryable and PII-free.
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, {
      results: {
        gmail: {
          has_active_connection: true,
          status: "ACTIVE",
          connected_accounts: [
            { id: "ca_gmail_work", status: "ACTIVE", current_user_info: { email: "work@example.test" } },
            { id: "ca_gmail_home", status: "ACTIVE", current_user_info: { email: "home@example.test" } },
          ],
        },
      },
    });
    user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.disclosurePolicy = "trust";
    const dispatched: Record<string, unknown>[] = [];
    const multiSession = makeSession((args) => dispatched.push(args));
    try {
      const omittedRead = await multiSession.callTool("read-omit", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { max_results: 5 } }],
      });
      assert.equal(omittedRead.isError, true);
      assert.match(omittedRead.text, /Multiple Gmail accounts are connected/);
      assert.match(omittedRead.text, /ca_gmail_work, ca_gmail_home/);
      assert.equal(omittedRead.text.includes("work@example.test"), false);
      assert.equal(omittedRead.text.includes("home@example.test"), false);
      assert.doesNotMatch(omittedRead.text, /Do not retry/);
      const omittedActivity = (multiSession.current.parts ?? []).findLast((p) => p.type === "activity");
      assert.equal(omittedActivity?.type === "activity" ? omittedActivity.summary : "", "Needs different parameters");

      const badMulti = await multiSession.callTool("read-bad", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_fake-handle", arguments: { max_results: 5 } }],
      });
      assert.equal(badMulti.isError, true);
      assert.match(badMulti.text, /No active connected account matched/);
      assert.match(badMulti.text, /ca_gmail_work, ca_gmail_home/);
      assert.equal(badMulti.text.includes("work@example.test"), false);
      const badActivity = (multiSession.current.parts ?? []).findLast((p) => p.type === "activity");
      assert.equal(badActivity?.type === "activity" ? badActivity.summary : "", "Needs different parameters");
      assert.equal(dispatched.length, 0);

      // Following the guidance with an active composioId succeeds.
      const recovered = await multiSession.callTool("read-ok", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "ca_gmail_work", arguments: { max_results: 5 } }],
      });
      assert.equal(recovered.isError, false);
      assert.equal(dispatched.length, 1);
    } finally {
      multiSession.stop();
    }

    // 2. A default account supports an unqualified request but is never suggested for a failed selector.
    resetUser(LOCAL_USER);
    applyConnectionStates(LOCAL_USER, { results: { gmail: { has_active_connection: true, status: "ACTIVE" } } });
    user(LOCAL_USER).connections.find((c) => c.app === "gmail")!.disclosurePolicy = "trust";
    const defaultDispatched: Record<string, unknown>[] = [];
    const defaultSession = makeSession((args) => defaultDispatched.push(args));
    try {
      const badPlaceholder = await defaultSession.callTool("def-bad", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_demo-handle", arguments: {} }],
      });
      assert.equal(badPlaceholder.isError, true);
      assert.match(badPlaceholder.text, /Refresh Connections/);
      assert.doesNotMatch(badPlaceholder.text, /Omit the account parameter|use the default/i);
      assert.equal(defaultDispatched.length, 0);

      const okDefault = await defaultSession.callTool("def-ok", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }],
      });
      assert.equal(okDefault.isError, false);
      assert.equal(defaultDispatched.length, 1);
    } finally {
      defaultSession.stop();
    }

    // 3. Named account without composioId (acct:...): non-retryable refusal asking to refresh Connections (never suggests omitting account).
    resetUser(LOCAL_USER);
    const brokenGmail = user(LOCAL_USER).connections.find((c) => c.app === "gmail")!;
    Object.assign(brokenGmail, {
      live: true,
      state: "ready",
      accounts: [{ id: "acct:alice@example.test", label: "alice@example.test", status: "active" as const, connectedAt: 10 }],
    });
    const brokenReview = reviewFor(LOCAL_USER, {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", account: "gmail_demo-handle", arguments: {} }],
    });
    assert.equal(brokenReview.outcome, "refuse");
    assert.equal(brokenReview.retryable, undefined);
    assert.match(brokenReview.reason, /Refresh Connections to sync your Gmail account ID/);
    assert.doesNotMatch(brokenReview.reason, /Omit the account parameter/);
  });

  it("syncConnect self-heals already-connected built-in apps with read-only list schemas without initiating OAuth", async () => {
    resetUser(LOCAL_USER);
    const state = user(LOCAL_USER);
    const gmail = state.connections.find((c) => c.app === "gmail")!;
    const outlook = state.connections.find((c) => c.app === "outlook")!;
    const slack = state.connections.find((c) => c.app === "slack")!;
    const notion = state.connections.find((c) => c.app === "notion")!;
    const drive = state.connections.find((c) => c.app === "google-drive")!;

    Object.assign(gmail, {
      live: true,
      state: "ready",
      account: "Gmail account",
      accounts: [{ id: "default:gmail", label: "Gmail account", status: "active" as const, connectedAt: 10 }],
    });
    Object.assign(outlook, { live: true, state: "needs-attention" });
    Object.assign(slack, { live: true, state: "needs-setup" });
    Object.assign(notion, { live: true, state: "ready", disconnected: true });
    Object.assign(drive, { live: true, state: "ready", uninstalled: true });

    const calls: { name: string; args: Record<string, unknown> }[] = [];
    await syncConnect(
      LOCAL_USER,
      { force: true },
      {
        listTools: async () => [
          { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { action: { enum: ["list"] }, toolkits: { type: "array" } } } } as unknown as Tool,
        ],
        callTool: async (name, args) => {
          calls.push({ name, args });
          return {
            text: "",
            structured: {
              results: {
                gmail: {
                  status: "ACTIVE",
                  connected_accounts: [
                    { id: "gmail_work-handle", status: "ACTIVE" },
                    { id: "gmail_home-handle", status: "ACTIVE" },
                  ],
                },
                outlook: {
                  status: "ACTIVE",
                  connected_accounts: [{ id: "outlook_work-handle", status: "ACTIVE" }],
                },
              },
            },
          };
        },
        protectConnectors: async () => undefined,
      },
    );

    assert.deepEqual(calls, [{ name: "COMPOSIO_MANAGE_CONNECTIONS", args: { action: "list", toolkits: ["gmail", "outlook"] } }]);
    assert.deepEqual(
      gmail.accounts?.map((a) => a.composioId),
      ["gmail_work-handle", "gmail_home-handle"],
    );
    assert.deepEqual(
      outlook.accounts?.map((a) => a.composioId),
      ["outlook_work-handle"],
    );
    assert.equal(slack.state, "needs-setup");

    // Singular `toolkit` schema also refreshes each already-connected built-in app individually.
    const singularCalls: Record<string, unknown>[] = [];
    await syncConnect(
      LOCAL_USER,
      { force: true },
      {
        listTools: async () => [
          { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { action: { enum: ["status"] }, toolkit: { type: "string" } } } } as unknown as Tool,
        ],
        callTool: async (_name, args) => {
          singularCalls.push(args);
          return { text: "", structured: { results: {} } };
        },
        protectConnectors: async () => undefined,
      },
    );
    assert.deepEqual(singularCalls, [{ action: "status", toolkit: "gmail" }, { action: "status", toolkit: "outlook" }]);
  });
});
