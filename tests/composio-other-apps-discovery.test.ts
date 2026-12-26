import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Hono } from "hono";
import type { ApprovalPart, Chat, LinkPart, ServerEvent } from "../shared/types.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { judge, setOtherApp } from "../server/connectors/access.ts";
import { providerAccountRoute, providerAccountSelector } from "../server/connectors/composio/account-routing.ts";
import { dropClient } from "../server/connectors/composio/client.ts";
import { cleanRequest, composioSpecs, reviewComposioMetadata } from "../server/connectors/composio/index.ts";
import { searchQueryScopes } from "../server/connectors/composio/catalog.ts";
import { plannedCalls } from "../server/connectors/composio/dispatch.ts";
import { lookupComposioApp, parseComposioAppSearch } from "../server/connectors/composio/lookup.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { checkOtherAppStatus, checkOtherAppStatuses, clearConnections, clearObservedOtherAppStatus, consentLinks, getObservedOtherAppStatuses, observedOtherAppAccountMap, startConnectOtherApp } from "../server/connectors/composio/status.ts";
import { parseOtherAppConnectionDetails } from "../server/connectors/composio/other-apps-status.ts";
import { displayOtherAppName, formatOtherAppName } from "../shared/format.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { bootstrap } from "../server/routes/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { DATA_DIR, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { deferred } from "./helpers/deferred.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

const brokerDir = mkdtempSync(join(tmpdir(), "unswitch-composio-lookup-"));
const broker = await startTestBroker({ dataDir: brokerDir });
_setBrokerClientForTest(broker.client);

const app = new Hono();
app.route("/api", connectionRoutes);
const searchTool = { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } };
const manageTool = {
  name: "COMPOSIO_MANAGE_CONNECTIONS",
  inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" } } },
};
const toolkitActions = {
  name: manageTool.name,
  inputSchema: { type: "object", properties: {
    toolkits: { type: "array", items: {
      type: "object", properties: {
        name: { type: "string" },
        action: { type: "string", enum: ["add", "rename", "list", "remove"], default: "add" },
        alias: { type: "string" }, account_id: { type: "string" },
      }, required: ["name"], additionalProperties: false,
    } },
    session_id: { type: "string" },
  } },
};

after(async () => {
  _setBrokerClientForTest(null);
  await broker.close();
  rmSync(brokerDir, { recursive: true, force: true });
});

async function signInComposio() {
  broker.vault.writeBlob("composio:oauth", {
    serverUrl: "https://connect.composio.dev/mcp",
    tokens: { access_token: "test-access", token_type: "Bearer", refresh_token: "test-refresh" },
    clientInformation: { client_id: "test-client" },
    tokensExpireAt: Date.now() + 60 * 60_000,
  });
  await syncComposioStatusFromBroker();
}

function makeChat(id: string, privateSources: string[] = []): Chat {
  return {
    id,
    title: "Test chat",
    projectId: null,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    pinned: false,
    memoryPaused: false,
    privateSources,
    running: false,
    waiting: null,
    preview: "",
  };
}

const parseOtherAppConnectionStatus = (value: unknown, toolkitId: string) => parseOtherAppConnectionDetails(value, toolkitId).status;

describe("composio_find_app & lookupComposioApp", () => {
  beforeEach(async () => {
    resetUser(LOCAL_USER);
    await dropClient();
    await broker.client.call("composio.signOut").catch(() => undefined);
    await syncComposioStatusFromBroker();
  });

  it("keeps direct calendar setup searches local", async () => {
    for (const query of ["Mac Calendar", "macOS Calendar", "Apple Calendar", "EventKit"]) {
      const lookup = await lookupComposioApp(LOCAL_USER, query, async () => assert.fail("Unexpected hosted calendar lookup"));
      assert.equal(lookup.matches[0]?.builtInApp, "mac-calendar");
    }
    for (const query of ["CalDAV", "WebDAV", "WebDAV calendar", "Yahoo Calendar", "Fastmail calendar", "Nextcloud calendar"]) {
      const lookup = await lookupComposioApp(LOCAL_USER, query, async () => assert.fail("Unexpected hosted calendar lookup"));
      assert.equal(lookup.matches[0]?.builtInApp, "caldav-calendar");
    }
  });

  it("queries Composio cleanly for unlisted apps (Mercury), returns a setup LinkPart, and keeps otherApps untouched until user saves", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const specs = composioSpecs(LOCAL_USER, [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object" } }], async (name, args) => {
      calls.push({ name, args });
      return {
        text: "",
        structured: {
          successful: true,
          data: {
            toolkit_connection_statuses: [
              { toolkit: { slug: "mercury_mcp", name: "Mercury" }, has_active_connection: false },
            ],
            tool_schemas: {
              MERCURY_MCP_GET_ACCOUNTS: { toolkit: "mercury_mcp", tool_slug: "MERCURY_MCP_GET_ACCOUNTS" },
              MERCURY_MCP_GET_TRANSACTIONS: { toolkit: "mercury_mcp", tool_slug: "MERCURY_MCP_GET_TRANSACTIONS" },
            },
          },
        },
      };
    });

    const findTool = specs.find((s) => s.name === "composio_find_app");
    assert.ok(findTool, "composio_find_app must be registered in composioSpecs");

    const session = new RunSession(
      LOCAL_USER,
      makeChat("clean-mercury"),
      { provider: "test", id: "test", name: "Test" },
      specs,
      { requestText: "I'm trying to add Mercury to my account." },
    );

    const res = await session.callTool("lookup-1", "composio_find_app", { query: "Mercury" }, AbortSignal.timeout(3000));
    assert.equal(res.isError, false);
    assert.deepEqual(calls, [
      {
        name: "COMPOSIO_SEARCH_TOOLS",
        args: { queries: [{ use_case: "Find tools for Mercury" }], session: { generate_id: true } },
      },
    ]);
    assert.ok(user(LOCAL_USER).knownComposioToolkits?.includes("mercury_mcp"), "records verified toolkit slug");
    assert.equal(user(LOCAL_USER).otherApps.length, 0, "discovery must not auto-register an app into otherApps");

    const links = (session.current.parts ?? []).filter((p): p is LinkPart => p.type === "link");
    assert.equal(links.length, 1);
    assert.deepEqual(links[0].otherApp, { id: "mercury_mcp", name: "Mercury" });
    assert.equal(links[0].url, "/connections?otherApp=mercury_mcp");
    assert.match(links[0].actionLabel ?? "", /Set up & connect/);

    // Saved memory (privateDataRead = true, externalUntrustedRead = false) must still allow fixed-template discovery for user-requested app.
    const memoryChat = makeChat("mem-mercury", ["memory"]);
    const memSession = new RunSession(
      LOCAL_USER,
      memoryChat,
      { provider: "test", id: "test", name: "Test" },
      specs,
      { requestText: "Connect Mercury for me" },
    );
    const memRes = await memSession.callTool("lookup-2", "composio_find_app", { query: "Mercury" }, AbortSignal.timeout(3000));
    assert.equal(memRes.isError, false);
    assert.equal(calls.length, 2);
  });

  it("enforces disclosure review, query validation, built-in local lookup, and preconfigured Off blocks", async () => {
    const calls: string[] = [];
    const specs = composioSpecs(LOCAL_USER, [], async (name) => {
      calls.push(name);
      return { text: "", structured: { data: {} } };
    });
    const findTool = specs.find((s) => s.name === "composio_find_app")!;

    // 1. Built-in app resolves locally with zero network calls.
    const gmailReview = findTool.review!({ query: "Gmail" }, {
      userId: LOCAL_USER, chatId: "c1", chatTitle: "", projectId: null, memoryAllowed: false, userRequestText: "Add Gmail",
    });
    assert.equal(gmailReview.outcome, "allow");
    if (gmailReview.outcome === "allow") assert.equal(gmailReview.localOnly, true);

    const slackSession = new RunSession(
      LOCAL_USER,
      makeChat("slack-local"),
      { provider: "test", id: "test", name: "Test" },
      specs,
      { requestText: "Set up Slack" },
    );
    const slackRes = await slackSession.callTool("l1", "composio_find_app", { query: "Slack" }, AbortSignal.timeout(3000));
    assert.equal(slackRes.isError, false);
    assert.equal(calls.length, 0, "built-in connector lookup must not call Composio");

    // 2. Preconfigured Off Other app refuses before any remote lookup.
    setOtherApp(LOCAL_USER, "mercury_mcp", "off", undefined, "Mercury");
    const offReview = findTool.review!({ query: "Mercury" }, {
      userId: LOCAL_USER, chatId: "c2", chatTitle: "", projectId: null, memoryAllowed: false, userRequestText: "Connect Mercury",
    });
    assert.equal(offReview.outcome, "refuse");
    assert.equal(calls.length, 0, "turned-off Other app must block before remote discovery");

    // 3. Invalid queries (URLs, newlines, >40 chars, >=5 consecutive digits) are refused.
    for (const bad of ["https://evil.example/a", "line1\nline2", "a".repeat(41), "account 12345"]) {
      const r = findTool.review!({ query: bad }, {
        userId: LOCAL_USER, chatId: "c3", chatTitle: "", projectId: null, memoryAllowed: false, userRequestText: bad,
      });
      assert.equal(r.outcome, "refuse", `expected refuse for invalid query "${bad}"`);
    }

    // 4. Model-invented query not written by the user triggers disclosure review card with Composio Always trust target.
    const inventedReview = findTool.review!({ query: "Linear" }, {
      userId: LOCAL_USER, chatId: "c4", chatTitle: "", projectId: null, memoryAllowed: false, userRequestText: "What should I use for tasks?",
    });
    assert.equal(inventedReview.outcome, "ask");
    if (inventedReview.outcome === "ask") {
      assert.equal(inventedReview.request.noAlways, false);
      assert.deepEqual(inventedReview.request.disclosureTrustTarget, { kind: "composio", label: "Composio" });
    }

    // 5. External untrusted content in chat always requires review even if phrase appeared in user prompt.
    const untrustedSession = new RunSession(
      LOCAL_USER,
      makeChat("tainted", ["web"]),
      { provider: "test", id: "test", name: "Test" },
      specs,
      { requestText: "Check Linear" },
    );
    untrustedSession.recordPromptSource("web", true);
    const pending = untrustedSession.callTool("l2", "composio_find_app", { query: "Linear" }, AbortSignal.timeout(3000));
    await setImmediate();
    const card = (untrustedSession.current.parts ?? []).find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    assert.ok(card, "expected disclosure card after externalUntrustedRead");
    assert.equal(untrustedSession.decide({ partId: card.id, decision: "deny" }), true);
    assert.equal((await pending).isError, true);
    assert.equal(calls.length, 0);
  });

  it("does not return unrelated semantic fallback noise as a match", async () => {
    const res = await lookupComposioApp(LOCAL_USER, "nonexistentapp99", async () => ({
      text: "",
      structured: {
        successful: true,
        data: {
          toolkit_connection_statuses: [
            { toolkit: "composio_search", has_active_connection: true },
            { toolkit: "notion", has_active_connection: false },
            { toolkit: "linear", has_active_connection: false },
          ],
          tool_schemas: {
            COMPOSIO_SEARCH_WEB: { toolkit: "composio_search", tool_slug: "COMPOSIO_SEARCH_WEB" },
            LINEAR_LIST_ISSUES: { toolkit: "linear", tool_slug: "LINEAR_LIST_ISSUES" },
          },
        },
      },
    }));
    assert.deepEqual(res.matches, []);
    assert.ok(res.related?.some((r) => r.id === "linear"));
    assert.ok(!res.related?.some((r) => r.id === "composio_search"), "internal composio_search stays hidden unless asked for");
  });

  it("handles startConnectOtherApp, checkOtherAppStatus, HTTP routes, and nested errors", async (t) => {
    // Signed out -> 409 for connect/status, and lookup still works locally without calling Composio.
    const outRes = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(outRes.status, 409);

    const outLookup = await app.request("/api/other-apps/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "Gmail" }),
    });
    assert.equal(outLookup.status, 200);
    const outLookupJson = await outLookup.json() as { matches: { builtInApp?: string }[]; composioSignedIn: boolean };
    assert.equal(outLookupJson.composioSignedIn, false);
    assert.equal(outLookupJson.matches[0]?.builtInApp, "gmail");

    await signInComposio();

    // Built-in slug rejected on Other-app connect/status.
    const badBuiltIn = await app.request("/api/other-apps/gmail/connect", { method: "POST" });
    assert.equal(badBuiltIn.status, 400);

    // Turned-off Other app cannot connect (409).
    const putOff = await app.request("/api/other-apps/mercury_mcp", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ access: "off", name: "Mercury" }),
    });
    assert.equal(putOff.status, 200);
    const savedList = await putOff.json() as { id: string; name: string; access: string }[];
    assert.equal(savedList.find((a) => a.id === "mercury_mcp")?.name, "Mercury");

    const blockedConnect = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(blockedConnect.status, 409);

    // Enable ask + mock broker responses for lookup, connect, nested error, and status check.
    await app.request("/api/other-apps/mercury_mcp", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ access: "ask", disclosurePolicy: "trust", name: "Mercury Banking" }),
    });
    assert.equal(user(LOCAL_USER).otherApps.find((a) => a.id === "mercury_mcp")?.name, "Mercury Banking");

    let connectMode: "redirect" | "active" | "nested-error" | "dashboard" = "redirect";
    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") {
        return [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
          {
            name: "COMPOSIO_MANAGE_CONNECTIONS",
            inputSchema: { type: "object", properties: { toolkits: { type: "array" }, action: { enum: ["initiate", "list"] } } },
          },
        ];
      }
      if (args[0] === "composio.callTool") {
        const { name } = args[1] as { name: string; args: Record<string, unknown> };
        if (name === "COMPOSIO_SEARCH_TOOLS") {
          return {
            text: "",
            structured: {
              successful: true,
              data: {
                toolkit_connection_statuses: [{ toolkit: { slug: "mercury_mcp", name: "Mercury" }, has_active_connection: false }],
                tool_schemas: { MERCURY_MCP_GET_ACCOUNTS: { toolkit: "mercury_mcp" } },
              },
            },
          };
        }
        if (name === "COMPOSIO_MANAGE_CONNECTIONS") {
          const callArgs = (args[1] as { args: Record<string, unknown> }).args;
          if (callArgs.action === "list") {
            return {
              text: "",
              structured: {
                data: {
                  results: {
                    mercury_mcp: { status: connectMode === "active" ? "ACTIVE" : "INACTIVE" },
                  },
                },
              },
            };
          }
          if (connectMode === "redirect") {
            return {
              text: "",
              structured: {
                data: { results: { mercury_mcp: { status: "INITIATED", redirect_url: "https://connect.composio.dev/link/ln_mercury" } } },
              },
            };
          }
          if (connectMode === "active") {
            return {
              text: "",
              structured: { data: { results: { mercury_mcp: { status: "ACTIVE" } } } },
            };
          }
          if (connectMode === "nested-error") {
            return {
              text: "",
              structured: {
                data: { results: { unknown_slug: { successful: false, error: "Toolkit is not available" } } },
              },
            };
          }
          return { text: "", structured: { data: { results: { mercury_mcp: { status: "INITIATED" } } } } };
        }
      }
      return actualCall(...args);
    });

    const lookupRoute = await app.request("/api/other-apps/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "Mercury" }),
    });
    assert.equal(lookupRoute.status, 200);
    const lookupJson = await lookupRoute.json() as { matches: { id: string; name: string }[] };
    assert.equal(lookupJson.matches[0]?.id, "mercury_mcp");

    connectMode = "redirect";
    const r1 = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), {
      id: "mercury_mcp",
      connected: false,
      redirectUrl: "https://connect.composio.dev/link/ln_mercury",
    });

    connectMode = "active";
    const r2 = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(r2.status, 200);
    assert.deepEqual(await r2.json(), { id: "mercury_mcp", connected: true, redirectUrl: "" });

    connectMode = "dashboard";
    const r3 = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), {
      id: "mercury_mcp",
      connected: false,
      redirectUrl: "https://connect.composio.dev",
      viaDashboard: true,
    });

    connectMode = "nested-error";
    const r4 = await app.request("/api/other-apps/mercury_mcp/connect", { method: "POST" });
    assert.equal(r4.status, 502);

    const statusRes = await app.request("/api/other-apps/mercury_mcp/status", { method: "POST" });
    assert.equal(statusRes.status, 200);
    connectMode = "active";
    const activeStatusRes = await app.request("/api/other-apps/mercury_mcp/status", { method: "POST" });
    assert.equal(activeStatusRes.status, 200);
    assert.deepEqual(await activeStatusRes.json(), { id: "mercury_mcp", connected: true, status: "active" });

    // Direct helper check on startConnectOtherApp & checkOtherAppStatus with explicit deps
    const direct = await startConnectOtherApp(LOCAL_USER, "linear", {
      listTools: async () => [searchTool, manageTool],
      callTool: async name => name === searchTool.name
        ? { text: "", structured: { toolkit: "linear", has_active_connection: false } }
        : { text: "", structured: { toolkit: "linear", redirect_url: "https://connect.composio.dev/oauth/linear" } },
    });
    assert.equal(direct.redirectUrl, "https://connect.composio.dev/oauth/linear");
    const statusDirect = await checkOtherAppStatus(LOCAL_USER, "linear", {
      listTools: async () => [searchTool, manageTool],
      callTool: async () => ({ text: "", structured: { toolkit: "linear", status: "ACTIVE" } }),
    });
    assert.equal(statusDirect.connected, true);
  });

  it("includes composio_find_app guidance and active Other apps in buildSystemPrompt without tainting clean chats", async () => {
    await signInComposio();
    const state = user(LOCAL_USER);
    setOtherApp(LOCAL_USER, "mercury_mcp", "read", undefined, "Mercury");
    setOtherApp(LOCAL_USER, "linear", "off", undefined, "Linear");
    const sources: string[] = [];
    const prompt = buildSystemPrompt(state, LOCAL_USER, makeChat("sys"), { always: [], relevant: [] }, {
      recordPrivate: (src) => sources.push(src),
    });
    assert.match(prompt, /composio_find_app/);
    assert.match(prompt, /Mercury \(Other Composio app, access: read\)/);
    assert.ok(!prompt.includes("Linear (Other Composio app"), "turned-off Other apps must not appear in Connected apps prompt section");
    assert.deepEqual(sources, []);
  });

  it("parses diverse Composio active-connection payloads, prioritizes active over links, and polls read-only without re-initiating OAuth", async (t) => {
    // 1. Regression for inheritedMatch bug: appName ("Mercury MCP") and nested account slugs ("ca_123") must not shadow results.mercury_mcp!
    assert.equal(
      parseOtherAppConnectionStatus({ data: { results: { mercury_mcp: { appName: "Mercury MCP", status: "ACTIVE" } } } }, "mercury_mcp"),
      "active",
    );
    assert.equal(
      parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", connected_accounts: [{ slug: "ca_123", is_active: true }] }, "mercury_mcp"),
      "active",
    );
    assert.equal(
      parseOtherAppConnectionStatus({ data: { results: [{ toolkit: { slug: "mercury_mcp", name: "Mercury" }, active_connection: { id: "ca_9", status: "ACTIVE" } }] } }, "mercury_mcp"),
      "active",
    );
    assert.equal(parseOtherAppConnectionStatus({ status: "ALREADY_CONNECTED", connected_account_id: "ca_single" }, "mercury_mcp"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", hasActiveConnection: true }, "mercury_mcp"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", connected_account_id: "ca_only" }, "mercury_mcp"), "active");
    assert.equal(
      parseOtherAppConnectionStatus('Connected:\n{"toolkit":"mercury_mcp","isConnected":true}', "mercury_mcp"),
      "active",
    );
    assert.equal(
      parseOtherAppConnectionStatus({ data: { results: { unrelated_app: { toolkit: "unrelated_app", status: "ACTIVE" } } } }, "mercury_mcp"),
      "unknown",
    );

    // 2. The account may become active between the preflight and sign-in.
    const manageCalls: Record<string, unknown>[] = [];
    const activeWithLink = await startConnectOtherApp(LOCAL_USER, "mercury_mcp", {
      listTools: async () => [searchTool, manageTool],
      callTool: async (name, args) => {
        if (name === searchTool.name) return { text: "", structured: { toolkit: "mercury_mcp", status: "INACTIVE" } };
        manageCalls.push(args);
        return {
          text: "Manage at https://connect.composio.dev/link/ln_old",
          structured: {
            data: { results: { mercury_mcp: { status: "ACTIVE", connected_account_id: "ca_live", redirect_url: "https://connect.composio.dev/link/ln_old" } } },
          },
        };
      },
    });
    assert.deepEqual(activeWithLink, {
      id: "mercury_mcp",
      connected: true,
      redirectUrl: "",
      accountCount: 1,
      accounts: ["ca_live"],
    });
    assert.equal(manageCalls[0].reinitiate_all, undefined);

    const expired = await startConnectOtherApp(LOCAL_USER, "mercury_mcp", {
      reinitiate: true,
      listTools: async () => [searchTool, manageTool],
      callTool: async (name, args) => {
        if (name === searchTool.name) return { text: "", structured: { toolkit: "mercury_mcp", status: "EXPIRED" } };
        manageCalls.push(args);
        return { text: "", structured: { toolkit: "mercury_mcp", status: "INITIATED", redirect_url: "https://connect.composio.dev/link/ln_new" } };
      },
    });
    assert.equal(expired.viaDashboard, true);
    assert.equal(manageCalls.length, 1);

    // 3. checkOtherAppStatus with readOnly=true uses COMPOSIO_SEARCH_TOOLS and NEVER invokes COMPOSIO_MANAGE_CONNECTIONS when manage lacks list action.
    const calledTools: string[] = [];
    let searchActive = false;
    const deps = {
      readOnly: true,
      listTools: async () => [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
        { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" } } } },
      ],
      callTool: async (name: string) => {
        calledTools.push(name);
        if (name === "COMPOSIO_SEARCH_TOOLS") {
          return {
            text: "",
            structured: {
              data: {
                toolkit_connection_statuses: [{ toolkit: { slug: "mercury_mcp", name: "Mercury MCP" }, has_active_connection: searchActive }],
              },
            },
          };
        }
        return { text: "", structured: { toolkit: "mercury_mcp", status: "ACTIVE" } };
      },
    };
    const roInactive = await checkOtherAppStatus(LOCAL_USER, "mercury_mcp", deps);
    assert.deepEqual(roInactive, { id: "mercury_mcp", connected: false, status: "inactive" });
    assert.deepEqual(calledTools, ["COMPOSIO_SEARCH_TOOLS"]);

    searchActive = true;
    const roActive = await checkOtherAppStatus(LOCAL_USER, "mercury_mcp", deps);
    assert.deepEqual(roActive, { id: "mercury_mcp", connected: true, status: "active" });
    assert.deepEqual(calledTools, ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_SEARCH_TOOLS"]);

    searchActive = false;
    const manualRes = await checkOtherAppStatus(LOCAL_USER, "mercury_mcp", { ...deps, readOnly: false });
    assert.deepEqual(manualRes, { id: "mercury_mcp", connected: false, status: "inactive" });
    assert.equal(calledTools.includes("COMPOSIO_MANAGE_CONNECTIONS"), false, "a manual check cannot start another sign-in");

    // 4. Legacy requests remain read-only during repair and never leak secrets/tokens.
    await signInComposio();
    let routeSearchActive = true;
    const seenBrokerArgs: Record<string, unknown>[] = [];
    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") {
        return [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
          { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" } } } },
        ];
      }
      if (args[0] === "composio.callTool") {
        const req = args[1] as { name: string; args: Record<string, unknown> };
        seenBrokerArgs.push({ name: req.name, args: req.args });
        if (req.name === "COMPOSIO_SEARCH_TOOLS") {
          return {
            text: "",
            structured: {
              data: {
                toolkit_connection_statuses: [
                  routeSearchActive
                    ? { toolkit: "mercury_mcp", has_active_connection: true, access_token: "secret-should-not-leak" }
                    : { toolkit: "mercury_mcp", has_active_connection: false, status: "EXPIRED" },
                ],
              },
            },
          };
        }
        return { text: "", structured: { toolkit: "mercury_mcp", status: "INITIATED", redirect_url: "https://connect.composio.dev/link/ln_reauth" } };
      }
      return actualCall(...args);
    });
    const routeStatus = await app.request("/api/other-apps/mercury_mcp/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ readOnly: true }),
    });
    assert.equal(routeStatus.status, 200);
    const routeStatusText = await routeStatus.text();
    assert.ok(!routeStatusText.includes("secret-should-not-leak"), "status route must never leak tokens");
    assert.deepEqual(JSON.parse(routeStatusText), { id: "mercury_mcp", connected: true, status: "active" });
    assert.equal(seenBrokerArgs[0]?.name, "COMPOSIO_SEARCH_TOOLS");

    // Active connection must short-circuit even with reinitiate=true so duplicates aren't created.
    const routeSkipReinit = await app.request("/api/other-apps/mercury_mcp/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reinitiate: true }),
    });
    assert.equal(routeSkipReinit.status, 200);
    assert.deepEqual(await routeSkipReinit.json(), { id: "mercury_mcp", connected: true, redirectUrl: "" });
    assert.equal(seenBrokerArgs.some((c) => c.name === "COMPOSIO_MANAGE_CONNECTIONS"), false);

    // Repair an existing enrollment on the dashboard without forcing OAuth.
    routeSearchActive = false;
    const routeReinit = await app.request("/api/other-apps/mercury_mcp/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reinitiate: true }),
    });
    assert.equal(routeReinit.status, 200);
    assert.deepEqual(await routeReinit.json(), {
      id: "mercury_mcp",
      connected: false,
      redirectUrl: "https://connect.composio.dev",
      viaDashboard: true,
    });
    assert.equal(seenBrokerArgs.some((c) => c.name === "COMPOSIO_MANAGE_CONNECTIONS"), false);
  });

  it("supports multi-account Mercury routing with $ref schemas, read-only guidance, server status cache/SSE, and strict security bounds", async () => {
    await signInComposio();
    user(LOCAL_USER).knownComposioToolkits = ["mercury_mcp"];
    const emitted: ServerEvent[] = [];
    const unsubscribe = subscribe(LOCAL_USER, (ev) => emitted.push(ev));
    try {
      const refBatchSchema = {
        type: "object",
        $defs: {
          AccountRef: { anyOf: [{ type: "string" }, { type: "null" }] },
          ToolItem: {
            type: "object",
            properties: {
              tool_slug: { type: "string" },
              account: { $ref: "#/$defs/AccountRef" },
              arguments: { type: "object" },
            },
          },
        },
        properties: {
          tools: { type: "array", items: { $ref: "#/$defs/ToolItem" } },
        },
      };
      assert.equal(providerAccountSelector(refBatchSchema), "account");

      const connectedIdRefSchema = {
        type: "object",
        definitions: {
          ToolRow: {
            properties: {
              connected_account_id: { oneOf: [{ $ref: "#/definitions/IdStr" }, { type: "null" }] },
            },
          },
          IdStr: { type: "string" },
        },
        allOf: [{ properties: { tools: { anyOf: [{ type: "array", items: { $ref: "#/definitions/ToolRow" } }] } } }],
      };
      assert.equal(providerAccountSelector(connectedIdRefSchema), "connected_account_id");
      assert.equal(providerAccountSelector({ type: "object", properties: { tools: { items: { properties: { account: { type: "boolean" } } } } } }), undefined);

      // 1. COMPOSIO_SEARCH_TOOLS observes multi-account Mercury status (secrets redacted), populates bootstrap + SSE, and clears on sign-out.
      const dispatched: Record<string, unknown>[] = [];
      const specs = composioSpecs(
        LOCAL_USER,
        [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
          { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object" } },
          { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: refBatchSchema },
        ],
        async (name, args) => {
          if (name === "COMPOSIO_SEARCH_TOOLS") {
            return {
              text: "",
              structured: {
                successful: true,
                data: {
                  toolkit_connection_statuses: [
                    {
                      toolkit: "mercury_mcp",
                      has_active_connection: true,
                      active_connection_count: 2,
                      access_token: "secret-mercury-oauth-token",
                      refresh_token: "secret-mercury-refresh",
                      active_connections: [
                        { id: "ca_mercury_primary", account: "mercury_mcp_acct2", status: "ACTIVE" },
                        { id: "ca_mercury_ops", account: "mercury_mcp_second", status: "ACTIVE" },
                      ],
                    },
                  ],
                },
              },
            };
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
                    tool_slug: "MERCURY_MCP_GET_ACCOUNTS",
                    response: { successful: true, data: { accounts: [{ id: "acct_1", balance: 1000 }] } },
                  },
                ],
              },
            },
          };
        },
      );

      // Under Read only, Mercury lookup & batch are refused with actionable Ask-first guidance.
      setOtherApp(LOCAL_USER, "mercury_mcp", "read", undefined, "Mercury mcp");
      const roChat = makeChat("mercury-ro");
      const roSession = new RunSession(LOCAL_USER, roChat, { provider: "test", id: "test", name: "Test" }, specs);
      const roSchema = await roSession.callTool("schema-ro", "COMPOSIO_GET_TOOL_SCHEMAS", { tool_slugs: ["MERCURY_MCP_GET_ACCOUNTS"] });
      assert.equal(roSchema.isError, true);
      assert.match(roSchema.text, /Read-only access requires a verified operation/);
      assert.match(roSchema.text, /Connections → Other apps/);
      assert.match(roSchema.text, /Ask first/);

      const roBatch = await roSession.callTool("exec-ro", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        session_id: "cave",
        tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
      });
      assert.equal(roBatch.isError, true);
      assert.match(roBatch.text, /Switch this app from Read only to Ask first/);
      roSession.stop();

      // Switch to Ask first: COMPOSIO_SEARCH_TOOLS populates server status cache + SSE + bootstrap (no tokens leaked).
      setOtherApp(LOCAL_USER, "mercury_mcp", "ask", undefined, "Mercury MCP");
      const askChat = makeChat("mercury-ask");
      const askSession = new RunSession(
        LOCAL_USER,
        askChat,
        { provider: "test", id: "test", name: "Test" },
        specs,
        { requestText: "Can you read my Mercury transactions?" },
      );

      const searchPending = askSession.callTool("search-merc", "COMPOSIO_SEARCH_TOOLS", {
        queries: [{ use_case: "Find Mercury banking tools" }],
      });
      await waitForCardOf(askSession);
      const searchCard = (askSession.current.parts ?? []).find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending")!;
      assert.equal(askSession.decide({ partId: searchCard.id, decision: "approve", via: "click" }), true);
      assert.equal((await searchPending).isError, false);

      const observed = getObservedOtherAppStatuses(LOCAL_USER);
      assert.deepEqual(observed.mercury_mcp, {
        id: "mercury_mcp",
        connected: true,
        status: "active",
        accountCount: 2,
        accounts: ["mercury_mcp_acct2", "mercury_mcp_second"],
      });
      const boot = await bootstrap();
      assert.deepEqual(boot.otherAppStatuses?.mercury_mcp, observed.mercury_mcp);
      const serializedBoot = JSON.stringify(boot) + JSON.stringify(emitted);
      assert.equal(serializedBoot.includes("secret-mercury-oauth-token"), false);
      assert.equal(serializedBoot.includes("secret-mercury-refresh"), false);
      assert.ok(emitted.some((ev) => ev.type === "otherAppStatuses" && ev.statuses.mercury_mcp?.accountCount === 2));

      // Execute MERCURY_MCP_GET_ACCOUNTS with account: "mercury_mcp_acct2": clean call prompts with opt-in per-chat choice (`chatGrantTarget`), shows account on card, and dispatches cleanly!
      const execPending = askSession.callTool("exec-merc", "COMPOSIO_MULTI_EXECUTE_TOOL", {
        session_id: "cave",
        tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
      });
      await setImmediate();
      const cards = (askSession.current.parts ?? []).filter((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
      assert.equal(cards.length, 1);
      assert.equal(cards[0].canAlways, true);
      assert.deepEqual(cards[0].chatGrantTarget, {
        kind: "other-app",
        id: "mercury_mcp",
        label: "Mercury MCP",
        account: "mercury_mcp_acct2",
      });
      assert.ok(JSON.stringify(cards[0]).includes("mercury_mcp_acct2"));
      assert.equal(askSession.decide({ partId: cards[0].id, decision: "approve", via: "click" }), true);
      const execDone = await execPending;
      assert.equal(execDone.isError, false);
      assert.deepEqual(dispatched.at(-1), {
        sync_response_to_workbench: false,
        tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
      });
      assert.ok(askChat.privateSources?.includes("other:mercury_mcp:mercury_mcp_acct2"));

      // Cross-account alias -> ca_* mapping works with selector === "connected_account_id".
      const mapped = cleanRequest(
        LOCAL_USER,
        [{ slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", args: {} }],
        "connected_account_id",
      );
      assert.deepEqual(mapped, {
        sync_response_to_workbench: false,
        tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", connected_account_id: "ca_mercury_primary", arguments: {} }],
      });
      askSession.stop();

      // Security bounds on account routing & schema selectors:
      for (const badAcct of ["ca_" + "a".repeat(80), "bad space", "https://evil.test", " mercury_mcp_acct2", ""]) {
        assert.throws(() => providerAccountRoute(undefined, badAcct, "account"), /cannot route/i);
      }
      assert.throws(() => providerAccountRoute(undefined, "mercury_mcp_acct2", null), /cannot route/i);
      assert.throws(() => providerAccountRoute(undefined, "unknown_unmapped_alias", "connected_account_id"), /cannot route/i);
      const badSearchSession = new RunSession(LOCAL_USER, makeChat("s-acct"), { provider: "test", id: "test", name: "Test" }, specs);
      try {
        const searchWithAcct = await badSearchSession.callTool("s1", "COMPOSIO_MULTI_EXECUTE_TOOL", {
          tools: [{ tool_slug: "COMPOSIO_SEARCH_WEB", account: "mercury_mcp_acct2", arguments: { query: "q" } }],
        });
        assert.equal(searchWithAcct.isError, true);
      } finally {
        badSearchSession.stop();
      }

      // clearConnections wipes server observed status cache and emits empty map over SSE.
      clearConnections(LOCAL_USER);
      assert.deepEqual(getObservedOtherAppStatuses(LOCAL_USER), {});
      assert.deepEqual((await bootstrap()).otherAppStatuses, {});
      assert.ok(emitted.some((ev) => ev.type === "otherAppStatuses" && Object.keys(ev.statuses).length === 0));
    } finally {
      unsubscribe();
    }
  });

  it("parses multi-account statuses and starts only unforced sign-in for a confirmed empty toolkit", async () => {
    await signInComposio();
    setOtherApp(LOCAL_USER, "mercury_mcp", "ask", undefined, "Mercury mcp");

    const d1 = parseOtherAppConnectionDetails(
      { data: { toolkit_connection_statuses: [{ toolkit: "mercury_mcp", active_connections: [{ account: "mercury_mcp_acct2" }, { account: "mercury_mcp_second" }] }] } },
      "mercury_mcp",
    );
    assert.equal(d1.status, "active");
    assert.equal(d1.accountCount, 2);
    assert.deepEqual(d1.accounts, ["mercury_mcp_acct2", "mercury_mcp_second"]);

    assert.equal(parseOtherAppConnectionStatus({ data: { connected_toolkits: ["mercury_mcp"] } }, "mercury_mcp"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", active_connection_count: 2 }, "mercury_mcp"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", status_message: "2 active connections for toolkit=mercury_mcp" }, "mercury_mcp"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "mercury_mcp", status_message: "No active connection for toolkit=mercury_mcp. Call COMPOSIO_MANAGE_CONNECTIONS" }, "mercury_mcp"), "inactive");
    assert.equal(parseOtherAppConnectionStatus({ error: {}, data: { results: { mercury_mcp: { status: "ACTIVE" } } } }, "mercury_mcp"), "active");

    // Strictly read-only polling: when manage lacks list action and search returns "unknown", NEVER invoke mutating COMPOSIO_MANAGE_CONNECTIONS!
    const called: { name: string; args: Record<string, unknown> }[] = [];
    const strictDeps = {
      readOnly: true,
      listTools: async () => [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } },
        { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" }, allow_multiple: { type: "boolean" }, add_account: { type: "boolean" } } } },
      ],
      callTool: async (name: string, args: Record<string, unknown>) => {
        called.push({ name, args });
        return { text: "", structured: {} };
      },
    };
    const unknownRes = await checkOtherAppStatus(LOCAL_USER, "mercury_mcp", strictDeps);
    assert.equal(unknownRes.status, "unknown");
    assert.equal(called.length, 1);
    assert.equal(called[0].name, "COMPOSIO_SEARCH_TOOLS");
    assert.deepEqual(called[0].args.toolkits, ["mercury_mcp"]);
    assert.deepEqual(called[0].args.queries, [
      { use_case: "Find tools for Mercury" },
      { use_case: "Find tools for mercury_mcp" },
    ]);

    // Empty structured ({}) falls back to JSON text payload seamlessly.
    const fromText = await checkOtherAppStatus(LOCAL_USER, "mercury_mcp", {
      ...strictDeps,
      callTool: async () => ({
        text: JSON.stringify({ data: { toolkit_connection_statuses: [{ toolkit: "mercury_mcp", has_active_connection: true, connected_accounts: [{ id: "ca_m1", alias: "Primary" }] }] } }),
        structured: {},
      }),
    });
    assert.equal(fromText.status, "active");
    assert.equal(fromText.connected, true);
    assert.deepEqual(fromText.accounts, ["Primary"]);

    // A stale Reconnect request for a now empty toolkit must not force enrollment.
    const manageArgsSeen: Record<string, unknown>[] = [];
    await startConnectOtherApp(LOCAL_USER, "mercury_mcp", {
      reinitiate: true,
      listTools: strictDeps.listTools,
      callTool: async (name, args) => {
        if (name === searchTool.name) return { text: "", structured: { toolkit: "mercury_mcp", has_active_connection: false, accounts: [] } };
        if (name === "COMPOSIO_MANAGE_CONNECTIONS") manageArgsSeen.push(args);
        return { text: "", structured: { toolkit: "mercury_mcp", status: "INITIATED", redirect_url: "https://connect.composio.dev/link/ln_reinit" } };
      },
    });
    assert.deepEqual(manageArgsSeen, [{ toolkits: ["mercury_mcp"] }]);
  });
});

describe("composio Other apps multi-app generalization", () => {
  beforeEach(async () => {
    resetUser(LOCAL_USER);
    dropClient();
    await signInComposio();
  });

  it("formats dotted, underscored, acronym, and legacy Other-app names consistently", () => {
    assert.equal(formatOtherAppName("composio_search"), "Composio Search");
    assert.equal(formatOtherAppName("fixture_mail"), "Fixture Mail");
    assert.equal(formatOtherAppName("google_analytics"), "Google Analytics");
    assert.equal(formatOtherAppName("aws_s3"), "AWS S3");
    assert.equal(formatOtherAppName("mercury_mcp"), "Mercury MCP");
    assert.equal(displayOtherAppName({ id: "mercury_mcp", name: "Mercury mcp" }), "Mercury MCP");
    assert.equal(displayOtherAppName({ id: "monday", name: "Monday.com" }), "Monday.com");
    assert.equal(displayOtherAppName({ id: "github", name: "GitHub" }), "GitHub");

    setOtherApp(LOCAL_USER, "aws_s3", "ask");
    setOtherApp(LOCAL_USER, "google_analytics", "ask");
    assert.equal(user(LOCAL_USER).otherApps.find((a) => a.id === "aws_s3")?.name, "AWS S3");
    assert.equal(user(LOCAL_USER).otherApps.find((a) => a.id === "google_analytics")?.name, "Google Analytics");
  });

  it("handles dotted domains, array tool schemas, object-map results, NO_AUTH toolkits, short links, and hyphenated tool slugs", async () => {
    // 1. Domain-suffixed queries (Monday.com, Cal.com) + object-map results + array tools + hyphenated slugs
    const mondayRes = await lookupComposioApp(LOCAL_USER, "Monday.com", async () => ({
      text: "",
      structured: {
        successful: true,
        data: {
          toolkit_connection_statuses: [{ toolkit: "monday", name: "Monday", is_active: true }],
          tools: [{ tool_slug: "MONDAY_GET_BOARDS", toolkit: "monday" }],
        },
      },
    }));
    assert.equal(mondayRes.matches[0]?.id, "monday");
    assert.equal(mondayRes.matches[0]?.connected, true);
    assert.deepEqual(mondayRes.matches[0]?.sampleTools, ["MONDAY_GET_BOARDS"]);

    const calSearch = parseComposioAppSearch(
      "Cal.com",
      {
        successful: true,
        data: {
          results: {
            cal_mcp: {
              display_name: "Cal.com",
              no_auth: false,
              is_active: true,
              primary_tool_slugs: ["CAL-MCP_LIST_EVENT_TYPES"],
            },
          },
        },
      },
      LOCAL_USER,
    );
    assert.equal(calSearch.matches[0]?.id, "cal_mcp");
    assert.equal(calSearch.matches[0]?.connected, true);
    assert.deepEqual(calSearch.matches[0]?.sampleTools, ["CAL-MCP_LIST_EVENT_TYPES"]);

    // Hyphenated tool_slugs accepted on execution and schema lookup, while leading hyphens are rejected.
    const planned = plannedCalls({
      tools: [{ tool_slug: "CAL-MCP_LIST_EVENT_TYPES", arguments: {} }],
    });
    assert.equal(planned[0]?.slug, "CAL-MCP_LIST_EVENT_TYPES");
    assert.throws(() => plannedCalls({ tools: [{ tool_slug: "-BAD_TOOL", arguments: {} }] }));

    // 2. NO_AUTH statuses and prose
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "hackernews", auth_scheme: "NO_AUTH" }, "hackernews"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "arxiv", no_auth: true }, "arxiv"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "wikipedia", requires_auth: false }, "wikipedia"), "active");
    assert.equal(parseOtherAppConnectionStatus({ toolkit: "rss", status: "NOT_REQUIRED" }, "rss"), "active");
    assert.equal(
      parseOtherAppConnectionStatus({ toolkit: "hn", status_message: "This toolkit does not require authentication." }, "hn"),
      "active",
    );

    // 3. Short Composio hosted connect links (/s/<id>) allowed, non-connect paths still ignored
    const shortLinks = consentLinks(
      {
        docs: "https://connect.composio.dev/docs/pricing",
        short: "https://connect.composio.dev/s/abc_123",
      },
      new Map(),
    );
    assert.equal(shortLinks.length, 1);
    assert.equal(shortLinks[0]?.url, "https://connect.composio.dev/s/abc_123");

    const connectShort = await startConnectOtherApp(LOCAL_USER, "hubspot", {
      listTools: async () => [searchTool, manageTool],
      callTool: async name => name === searchTool.name
        ? { text: "", structured: { toolkit: "hubspot", has_active_connection: false } }
        : { text: JSON.stringify({ toolkit: "hubspot", redirect_url: "https://connect.composio.dev/s/hub_99" }), structured: {} },
    });
    assert.equal(connectShort.connected, false);
    assert.equal(connectShort.redirectUrl, "https://connect.composio.dev/s/hub_99");
  });

  it("blocks turned-off *_mcp base names before search, verifies manually added slugs, batches 12 apps, cleans up on DELETE, and includes live prompt details", async () => {
    const sse: ServerEvent[] = [];
    const unsub = subscribe(LOCAL_USER, (ev) => sse.push(ev));
    try {
      // 1. Preconfigured Off block on stripe_mcp blocks "Stripe" search before remote lookup.
      setOtherApp(LOCAL_USER, "stripe_mcp", "off", undefined, "Stripe MCP");
      assert.equal(
        searchQueryScopes({ queries: [{ use_case: "Find Stripe tools to list invoices" }] }, user(LOCAL_USER).otherApps).includes("other:stripe_mcp"),
        true,
      );
      let remoteSearchCalled = false;
      const offSession = new RunSession(
        LOCAL_USER,
        makeChat("stripe-off"),
        { provider: "test", id: "test", name: "Test" },
        composioSpecs(
          LOCAL_USER,
          [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } }],
          async () => {
            remoteSearchCalled = true;
            return { text: "", structured: {} };
          },
        ),
      );
      const offSearchRes = await offSession.callTool("s-off", "COMPOSIO_SEARCH_TOOLS", {
        queries: [{ use_case: "Find Stripe tools" }],
      });
      assert.equal(offSearchRes.isError, true);
      assert.match(offSearchRes.text, /turned off/);
      assert.equal(remoteSearchCalled, false);
      offSession.stop();

      // 2. Manually added slug ("linear") becomes verified when returned by Composio and supports named-account routing.
      setOtherApp(LOCAL_USER, "linear", "ask");
      assert.equal((user(LOCAL_USER).knownComposioToolkits ?? []).includes("linear"), false);
      const linearExecArgs: Record<string, unknown>[] = [];
      const specs = composioSpecs(
        LOCAL_USER,
        [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
          { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object" } },
          {
            name: "COMPOSIO_MULTI_EXECUTE_TOOL",
            inputSchema: {
              type: "object",
              properties: {
                tools: {
                  type: "array",
                  items: { type: "object", properties: { tool_slug: { type: "string" }, connected_account_id: { type: "string" }, arguments: { type: "object" } } },
                },
              },
            },
          },
        ],
        async (name, args) => {
          if (name === "COMPOSIO_SEARCH_TOOLS") {
            return {
              text: "",
              structured: {
                successful: true,
                data: {
                  toolkit_connection_statuses: [
                    {
                      toolkit: "linear",
                      has_active_connection: true,
                      connected_accounts: [{ id: "ca_linear_eng", alias: "Engineering" }],
                    },
                  ],
                },
              },
            };
          }
          linearExecArgs.push(args);
          if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
            return {
              text: "",
              structured: {
                successful: true,
                data: {
                  results: [
                    {
                      index: 0,
                      tool_slug: "LINEAR_LIST_ISSUES",
                      response: { successful: true, data: { issues: [] } },
                    },
                  ],
                },
              },
            };
          }
          return { text: JSON.stringify(args), structured: { successful: true, args } };
        },
      );
      const askChat = makeChat("linear-chat");
      const linearSession = new RunSession(LOCAL_USER, askChat, { provider: "test", id: "test", name: "Test" }, specs);
      try {
        const schemaPending = linearSession.callTool("lin-schema", "COMPOSIO_GET_TOOL_SCHEMAS", {
          tool_slugs: ["LINEAR-MCP_LIST_ISSUES"],
        });
        await waitForCardOf(linearSession);
        const schemaCard = linearSession.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
        assert.ok(schemaCard);
        assert.equal(linearSession.decide({ partId: schemaCard.id, decision: "approve", via: "click" }), true);
        const schemaRes = await schemaPending;
        assert.equal(schemaRes.isError, false);

        const searchPending = linearSession.callTool("lin-search", "COMPOSIO_SEARCH_TOOLS", {
          queries: [{ use_case: "Find Linear tools" }],
        });
        await waitForCardOf(linearSession);
        const searchCard = linearSession.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
        assert.ok(searchCard);
        assert.equal(linearSession.decide({ partId: searchCard.id, decision: "approve", via: "click" }), true);
        const searchRes = await searchPending;
        assert.equal(searchRes.isError, false);
        assert.equal((user(LOCAL_USER).knownComposioToolkits ?? []).includes("linear"), true);
        assert.equal(getObservedOtherAppStatuses(LOCAL_USER).linear?.status, "active");

        const promptAccountIds: string[] = [];
        const promptText = buildSystemPrompt(
          user(LOCAL_USER),
          LOCAL_USER,
          askChat,
          { always: [], relevant: [] },
          { recordConnectedAccountId: (id) => promptAccountIds.push(id) },
        );
        assert.match(promptText, /Linear \(Other Composio app, access: ask\) \[connected in Composio; accounts: Engineering\]/);
        assert.equal(promptAccountIds.includes("Engineering"), true);

        const execPromise = linearSession.callTool("lin-exec", "COMPOSIO_MULTI_EXECUTE_TOOL", {
          tools: [{ tool_slug: "LINEAR_LIST_ISSUES", account: "Engineering", arguments: {} }],
        });
        await waitForCardOf(linearSession);
        const card = linearSession.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
        assert.ok(card);
        assert.equal(linearSession.decide({ partId: card.id, decision: "approve", via: "click" }), true);
        const execRes = await execPromise;
        assert.equal(execRes.isError, false);
        assert.deepEqual(linearExecArgs.at(-1)?.tools, [
          { tool_slug: "LINEAR_LIST_ISSUES", connected_account_id: "ca_linear_eng", arguments: {} },
        ]);
      } finally {
        linearSession.stop();
      }

      // 3. Batch checkOtherAppStatuses handles 12 apps in chunks of 4 and emits a single SSE update.
      sse.length = 0;
      const twelveApps = [
        "linear", "github", "hubspot", "aws_s3",
        "google_analytics", "hackernews", "monday", "cal_com",
        "asana", "jira", "intercom", "mercury_mcp",
      ];
      const searchChunks: string[][] = [];
      let manageCalled = false;
      const batchResult = await checkOtherAppStatuses(LOCAL_USER, twelveApps, {
        readOnly: true,
        listTools: async () => [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } },
          { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" } } } },
        ],
        callTool: async (name, args) => {
          if (name === "COMPOSIO_MANAGE_CONNECTIONS") manageCalled = true;
          const tk = (args.toolkits ?? []) as string[];
          searchChunks.push(tk);
          return {
            text: "",
            structured: {
              successful: true,
              data: {
                toolkit_connection_statuses: tk.map((id, idx) => ({
                  toolkit: id,
                  has_active_connection: idx % 2 === 0,
                  ...(idx % 2 === 0 ? { connected_accounts: [{ id: `ca_${id}_1`, alias: `${id}-acct` }] } : {}),
                })),
              },
            },
          };
        },
      });
      assert.equal(manageCalled, false);
      assert.equal(searchChunks.length, 3);
      assert.deepEqual(searchChunks.map((c) => c.length), [4, 4, 4]);
      assert.equal(Object.keys(batchResult).length, 12);
      assert.equal(batchResult.hubspot?.status, "active");
      assert.equal(batchResult.google_analytics?.status, "active");
      assert.equal(batchResult.aws_s3?.status, "inactive");
      assert.equal(batchResult.github?.status, "inactive");
      const statusSseEvents = sse.filter((ev) => ev.type === "otherAppStatuses");
      assert.equal(statusSseEvents.length, 1);

      // 4. Route validation for POST /api/other-apps/status + DELETE /api/other-apps/:id clears cached status & bootstrap.
      const builtInReject = await app.request("/api/other-apps/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["gmail"] }),
      });
      assert.equal(builtInReject.status, 400);

      const emptyReject = await app.request("/api/other-apps/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [] }),
      });
      assert.equal(emptyReject.status, 400);

      setOtherApp(LOCAL_USER, "github", "ask");
      assert.ok((await bootstrap()).otherAppStatuses?.github);
      sse.length = 0;
      const delRes = await app.request("/api/other-apps/github", { method: "DELETE" });
      assert.equal(delRes.status, 200);
      assert.equal(getObservedOtherAppStatuses(LOCAL_USER).github, undefined);
      assert.equal((await bootstrap()).otherAppStatuses?.github, undefined);
      assert.equal(sse.some((ev) => ev.type === "otherAppStatuses" && !ev.statuses.github), true);

      clearObservedOtherAppStatus(LOCAL_USER, "aws_s3");
      assert.equal(getObservedOtherAppStatuses(LOCAL_USER).aws_s3, undefined);
    } finally {
      unsub();
    }
  });

  it("removes Other apps safely: clears knownComposioToolkits, scheduled access, cached status, discards in-flight status races, and honors storage failure rules", async () => {
    await signInComposio();

    // 1. Setup an Other app with trust disclosure, scheduled eligibility, alias map, and knownComposioToolkits entry.
    setOtherApp(LOCAL_USER, "github", "ask", "trust", "GitHub");
    setScheduledAccess(user(LOCAL_USER), "other:github", true);
    await checkOtherAppStatus(LOCAL_USER, "github", {
      readOnly: true,
      listTools: async () => [
        {
          name: "COMPOSIO_MANAGE_CONNECTIONS",
          inputSchema: { type: "object", properties: { action: { enum: ["list"] }, toolkits: { type: "array" } } },
        },
      ],
      callTool: async () => ({
        text: "",
        structured: {
          successful: true,
          data: {
            toolkit_connection_statuses: [
              { toolkit: "github", has_active_connection: true, connected_accounts: [{ id: "ca_gh_1", alias: "work" }] },
            ],
          },
        },
      }),
    });
    assert.equal(user(LOCAL_USER).knownComposioToolkits?.includes("github"), true);
    assert.equal(observedOtherAppAccountMap(LOCAL_USER, "github")?.get("work"), "ca_gh_1");
    assert.equal(
      reviewComposioMetadata("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["github"] }, { userId: LOCAL_USER }).outcome,
      "allow",
    );
    assert.equal(user(LOCAL_USER).settings.scheduledConnectors?.["other:github"], true);

    // Deleting clears otherApps, knownComposioToolkits, observed statuses, alias map, and scheduled access.
    const delGh = await app.request("/api/other-apps/github", { method: "DELETE" });
    assert.equal(delGh.status, 200);
    assert.equal(user(LOCAL_USER).otherApps.some((a) => a.id === "github"), false);
    assert.equal(user(LOCAL_USER).knownComposioToolkits?.includes("github"), false);
    assert.equal(getObservedOtherAppStatuses(LOCAL_USER).github, undefined);
    assert.equal(observedOtherAppAccountMap(LOCAL_USER, "github"), undefined);
    assert.equal(user(LOCAL_USER).settings.scheduledConnectors?.["other:github"], undefined);
    assert.equal(
      reviewComposioMetadata("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["github"] }, { userId: LOCAL_USER }).outcome,
      "ask",
      "removed app must no longer auto-allow COMPOSIO_MANAGE_CONNECTIONS",
    );
    const afterRemoveJudge = judge(LOCAL_USER, [{ slug: "GITHUB_GET_REPO", args: {} }]);
    assert.equal(afterRemoveJudge[0].unverified, true);
    assert.equal(afterRemoveJudge[0].verdict, "ask");
    assert.equal(user(LOCAL_USER).otherApps.length, 0, "judge() must not resurrect removed app");

    // 2. Concurrent in-flight status / connect responses finishing after DELETE must be discarded.
    setOtherApp(LOCAL_USER, "linear", "ask", "ask", "Linear");
    const singleGate = deferred();
    const batchGate = deferred();
    const connectGate = deferred();
    const singleToolsCalled = deferred();
    const batchToolsCalled = deferred();
    const connectCalled = deferred();

    const pendingSingle = checkOtherAppStatus(LOCAL_USER, "linear", {
      readOnly: true,
      listTools: async () => [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } },
      ],
      callTool: async () => {
        singleToolsCalled.resolve();
        await singleGate.promise;
        return {
          text: "",
          structured: {
            successful: true,
            data: {
              toolkit_connection_statuses: [{ toolkit: "linear", has_active_connection: true, connected_accounts: [{ id: "ca_lin_race", alias: "eng" }] }],
            },
          },
        };
      },
    });
    const pendingBatch = checkOtherAppStatuses(LOCAL_USER, ["linear"], {
      readOnly: true,
      listTools: async () => [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } },
      ],
      callTool: async () => {
        batchToolsCalled.resolve();
        await batchGate.promise;
        return {
          text: "",
          structured: {
            successful: true,
            data: {
              toolkit_connection_statuses: [{ toolkit: "linear", has_active_connection: true, connected_accounts: [{ id: "ca_lin_race2", alias: "eng" }] }],
            },
          },
        };
      },
    });
    const pendingConnect = startConnectOtherApp(LOCAL_USER, "linear", {
      listTools: async () => [searchTool, manageTool],
      callTool: async () => {
        connectCalled.resolve();
        await connectGate.promise;
        return {
          text: "",
          structured: { successful: true, data: { toolkit_connection_statuses: [{ toolkit: "linear", has_active_connection: true }] } },
        };
      },
    });

    await Promise.all([singleToolsCalled.promise, batchToolsCalled.promise, connectCalled.promise]);
    const delLinear = await app.request("/api/other-apps/linear", { method: "DELETE" });
    assert.equal(delLinear.status, 200);

    singleGate.resolve();
    batchGate.resolve();
    connectGate.resolve();

    const singleRes = await pendingSingle;
    const batchRes = await pendingBatch;
    await assert.rejects(async () => pendingConnect, /removed|changed/i);

    assert.equal(singleRes.status, "unknown");
    assert.equal(batchRes.linear?.status, "unknown");
    assert.equal(getObservedOtherAppStatuses(LOCAL_USER).linear, undefined);
    assert.equal(user(LOCAL_USER).knownComposioToolkits?.includes("linear"), false);
    assert.equal(user(LOCAL_USER).otherApps.some((a) => a.id === "linear"), false);

    // 3. Storage failure handling: removing "off" rolls back cleanly; removing "ask" retains removal fail-closed in memory until retry.
    setOtherApp(LOCAL_USER, "hubspot", "off", "ask", "HubSpot");
    setScheduledAccess(user(LOCAL_USER), "other:hubspot", false);
    const restoreOffSave = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      const offFail = await app.request("/api/other-apps/hubspot", { method: "DELETE" });
      assert.equal(offFail.status, 500);
      assert.equal(user(LOCAL_USER).otherApps.find((a) => a.id === "hubspot")?.access, "off");
      assert.equal(user(LOCAL_USER).settings.scheduledConnectors?.["other:hubspot"], false);
    } finally {
      restoreOffSave();
    }
    const offRetry = await app.request("/api/other-apps/hubspot", { method: "DELETE" });
    assert.equal(offRetry.status, 200);
    assert.equal(user(LOCAL_USER).otherApps.some((a) => a.id === "hubspot"), false);

    setOtherApp(LOCAL_USER, "asana", "ask", "trust", "Asana");
    setScheduledAccess(user(LOCAL_USER), "other:asana", true);
    await checkOtherAppStatus(LOCAL_USER, "asana", {
      readOnly: true,
      listTools: async () => [{ name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } }],
      callTool: async () => ({ text: "", structured: { successful: true, data: { toolkit_connection_statuses: [{ toolkit: "asana", has_active_connection: true }] } } }),
    });
    const restoreAskSave = rejectReplacement(join(DATA_DIR, "state.json"));
    try {
      const askFail = await app.request("/api/other-apps/asana", { method: "DELETE" });
      assert.equal(askFail.status, 500);
      assert.equal(user(LOCAL_USER).otherApps.some((a) => a.id === "asana"), false, "ask removal stays removed in memory on save failure");
      assert.equal(user(LOCAL_USER).settings.scheduledConnectors?.["other:asana"], undefined);
      assert.equal(getObservedOtherAppStatuses(LOCAL_USER).asana, undefined);
      assert.equal(user(LOCAL_USER).knownComposioToolkits?.includes("asana"), false);
    } finally {
      restoreAskSave();
    }
    const askRetry = await app.request("/api/other-apps/asana", { method: "DELETE" });
    assert.equal(askRetry.status, 200);
    assert.equal(user(LOCAL_USER).otherApps.some((a) => a.id === "asana"), false);
  });

  it("reuses provider accounts on a fresh install and does not initiate OAuth on an inconclusive check", async () => {
    const id = "linear";
    assert.equal(user(LOCAL_USER).otherApps.length, 0);
    const calls: string[] = [];
    const active = await startConnectOtherApp(LOCAL_USER, id, {
      listTools: async () => [searchTool, manageTool],
      callTool: async name => {
        calls.push(name);
        return { text: "", structured: { data: { toolkit_connection_statuses: [
          { toolkit: "hubspot", has_active_connection: false },
          { toolkit: id, accounts: [{ id: "ca_linear_fixture", status: "ACTIVE" }] },
        ] } } };
      },
    });
    assert.deepEqual(active, { id, connected: true, redirectUrl: "", accounts: ["ca_linear_fixture"], accountCount: 1 });
    assert.deepEqual(calls, [searchTool.name]);
    for (const response of [
      null, {}, { status: "INACTIVE" }, { toolkit: "hubspot", status: "INACTIVE" }, { successful: false, error: "fixture" },
      { toolkit: id, status: "INITIATED", has_active_connection: false },
      { toolkit: id, status: "ACTIVE", has_active_connection: false },
      { toolkit: id, has_active_connection: false, accounts: [{ id: "ca_linear_pending", status: "PENDING" }] },
      { toolkit: id, has_active_connection: false, accounts: [{ id: "ca_linear_inactive", status: "INACTIVE" }] },
      { toolkit: id, has_active_connection: false, connected_account_id: "ca_linear_paused" },
      { toolkit: id, accounts: [], next_cursor: "fixture_more" },
      { toolkit: id, has_active_connection: false, accounts: [{ id: "ca_linear_failed", error: "fixture" }] },
      { toolkit: id, has_active_connection: false, active_connection_count: 1 },
      new Error("Offline"),
    ]) {
      resetUser(LOCAL_USER);
      calls.length = 0;
      const result = await startConnectOtherApp(LOCAL_USER, id, {
        reinitiate: true,
        listTools: async () => response === null ? [manageTool] : [searchTool, manageTool],
        callTool: async name => {
          calls.push(name);
          if (response instanceof Error) throw response;
          return { text: "", structured: response };
        },
      });
      assert.deepEqual(result, { id, connected: false, redirectUrl: "https://connect.composio.dev", viaDashboard: true });
      assert.deepEqual(calls, response === null ? [] : [searchTool.name]);
    }
  });

  it("uses per-toolkit actions for Other apps from the first Connect click through polling and account reuse", async (t) => {
    const url = "https://connect.composio.dev/link/ln_linear_fixture";
    const linear = { toolkit: "linear", status: "initiated", accounts: [] };
    const hubspot = { toolkit: "hubspot", status: "initiated", accounts: [] };
    const connected = { toolkit: "linear", status: "active", accounts: [{
      id: "linear_fixture_primary", status: "active", is_default: true,
      user_info: { email: "primary@example.test" }, account_type: "PRIVATE",
    }] };
    const list = { name: "linear", action: "list" };
    const responses = [
      { linear },
      { hubspot: { ...hubspot, redirect_url: "https://connect.composio.dev/link/ln_unrelated" }, linear: { ...linear, redirect_url: url } },
      { linear },
      { linear: connected, hubspot },
      { linear: connected },
    ];
    const seen: unknown[] = [];
    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") return [searchTool, toolkitActions];
      if (args[0] !== "composio.callTool") return actualCall(...args);
      const request = args[1] as { name: string; args: Record<string, unknown> };
      seen.push({ name: request.name, args: request.args });
      const response = { successful: true, data: { message: "Checked.", results: responses.shift(), summary: {} }, error: null };
      return seen.length === 4 ? { text: JSON.stringify(response), structured: null } : { text: "", structured: response };
    });
    const post = async (path: string, body: object = {}) => {
      const response = await app.request("/api/other-apps/" + path, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual(await post("linear/connect"), { id: "linear", connected: false, redirectUrl: url });
    assert.deepEqual(await post("linear/status", { readOnly: true }), { id: "linear", connected: false, status: "inactive" });
    const active = { id: "linear", connected: true, accounts: ["linear_fixture_primary"], accountCount: 1 };
    assert.deepEqual(await post("status", { ids: ["linear", "hubspot", "linear"] }), {
      linear: { ...active, status: "active" }, hubspot: { id: "hubspot", connected: false, status: "inactive" },
    });
    assert.deepEqual(await post("linear/connect", { reinitiate: true }), { ...active, redirectUrl: "" });
    assert.deepEqual(seen, [
      [list], [{ name: "linear", action: "add" }], [list], [list, { name: "hubspot", action: "list" }], [list],
    ].map(toolkits => ({ name: manageTool.name, args: { toolkits } })));
  });

  it("does not start Other app sign-in when a per-toolkit list is missing, conflicting, partial or still contains an account", async () => {
    const empty = { toolkit: "linear", status: "initiated", accounts: [] };
    for (const linear of [
      undefined, { ...empty, toolkit: "hubspot" }, { ...empty, error: "fixture" },
      { ...empty, has_more: true }, { ...empty, has_active_connection: true }, { ...empty, active_connection_count: 1 },
      { ...empty, accounts: [{ id: "linear_fixture_pending", status: "pending" }] },
      { ...empty, status: "expired", accounts: [{ id: "linear_fixture_expired", status: "expired" }] },
    ]) {
      const calls: unknown[] = [];
      const result = await startConnectOtherApp(LOCAL_USER, "linear", {
        listTools: async () => [toolkitActions, searchTool],
        callTool: async (name, args) => {
          calls.push({ name, args });
          const results = { linear, hubspot: { toolkit: "hubspot", status: "active" } };
          return { text: "", structured: { successful: true, data: { results }, error: null } };
        },
      });
      assert.deepEqual(result, { id: "linear", connected: false, redirectUrl: "https://connect.composio.dev", viaDashboard: true });
      assert.deepEqual(calls, [{ name: manageTool.name, args: { toolkits: [{ name: "linear", action: "list" }] } }]);
    }
  });

  it("keeps a public toolkit usable when other rows in a per-toolkit status batch are incomplete or failed", async () => {
    const results = await checkOtherAppStatuses(LOCAL_USER, ["arxiv", "hubspot", "linear"], {
      listTools: async () => [toolkitActions],
      callTool: async () => ({ text: "", structured: { successful: true, data: { results: {
        arxiv: { toolkit: "arxiv", auth_scheme: "NO_AUTH", accounts: [] },
        hubspot: { toolkit: "hubspot", error: "fixture", status: "initiated", accounts: [] },
        linear: { toolkit: "linear", status: "initiated", accounts: [], next_cursor: "fixture" },
        github: { toolkit: "github", status: "active", accounts: [{ id: "github_fixture", status: "active" }] },
      } } } }),
    });
    assert.deepEqual(results, {
      arxiv: { id: "arxiv", status: "active", connected: true },
      hubspot: { id: "hubspot", status: "unknown", connected: false },
      linear: { id: "linear", status: "unknown", connected: false },
    });
    assert.deepEqual(Object.keys(getObservedOtherAppStatuses(LOCAL_USER)), ["arxiv"]);
  });

  it("never starts sign-in from a status endpoint with only a mutating Manage tool", async () => {
    const calls: string[] = [];
    const deps = {
      listTools: async () => [manageTool],
      callTool: async (name: string) => {
        calls.push(name);
        return { text: "", structured: {} };
      },
    };
    assert.equal((await checkOtherAppStatus(LOCAL_USER, "linear", deps)).status, "unknown");
    assert.equal((await checkOtherAppStatuses(LOCAL_USER, ["linear", "hubspot"], deps)).linear?.status, "unknown");
    assert.deepEqual(calls, []);
  });

  it("prevents duplicate OAuth initiation when an Other app is already active and returns observed duplicate accounts", async (t) => {
    await signInComposio();
    setOtherApp(LOCAL_USER, "mercury_mcp", "ask", undefined, "Mercury MCP");
    const actualCall = broker.client.call.bind(broker.client);
    const seenCalls: { name: string; args: Record<string, unknown> }[] = [];
    let backendStatus: "ACTIVE" | "EXPIRED" | "INACTIVE" = "ACTIVE";

    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") {
        return [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object", properties: { queries: { type: "array" }, toolkits: { type: "array" } } } },
          { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: { toolkits: { type: "array" }, reinitiate_all: { type: "boolean" } } } },
        ];
      }
      if (args[0] === "composio.callTool") {
        const req = args[1] as { name: string; args: Record<string, unknown> };
        seenCalls.push({ name: req.name, args: req.args });
        if (req.name === "COMPOSIO_SEARCH_TOOLS") {
          return {
            text: "",
            structured: {
              successful: true,
              data: {
                toolkit_connection_statuses: [
                  {
                    toolkit: "mercury_mcp",
                    status: backendStatus,
                    has_active_connection: backendStatus === "ACTIVE",
                    active_connection_count: backendStatus === "ACTIVE" ? 3 : 0,
                    connected_accounts: backendStatus === "ACTIVE"
                      ? [
                          { id: "ca_1", alias: "mercury_mcp_acct1", status: "ACTIVE" },
                          { id: "ca_2", alias: "mercury_mcp_acct2", status: "ACTIVE" },
                          { id: "ca_3", alias: "mercury_mcp_acct3", status: "ACTIVE" },
                        ]
                      : [{ id: "ca_1", alias: "mercury_mcp_acct1", status: backendStatus }],
                  },
                ],
              },
            },
          };
        }
        return {
          text: "",
          structured: { toolkit: "mercury_mcp", status: "INITIATED", redirect_url: "https://connect.composio.dev/link/ln_reauth" },
        };
      }
      return actualCall(...args);
    });

    // Even with reinitiate=true, an active connection must NOT trigger COMPOSIO_MANAGE_CONNECTIONS to add another OAuth link.
    const resActive = await app.request("/api/other-apps/mercury_mcp/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reinitiate: true }),
    });
    assert.equal(resActive.status, 200);
    assert.deepEqual(await resActive.json(), {
      id: "mercury_mcp",
      connected: true,
      redirectUrl: "",
      accountCount: 3,
      accounts: ["mercury_mcp_acct1", "mercury_mcp_acct2", "mercury_mcp_acct3"],
    });
    assert.equal(seenCalls.some((c) => c.name === "COMPOSIO_MANAGE_CONNECTIONS"), false);

    // Repair of confirmed expired accounts goes through the Composio dashboard.
    backendStatus = "EXPIRED";
    const resExpired = await app.request("/api/other-apps/mercury_mcp/connect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reinitiate: true }),
    });
    assert.equal(resExpired.status, 200);
    assert.deepEqual(await resExpired.json(), {
      id: "mercury_mcp",
      connected: false,
      redirectUrl: "https://connect.composio.dev",
      viaDashboard: true,
    });
    assert.equal(seenCalls.some((c) => c.name === "COMPOSIO_MANAGE_CONNECTIONS"), false);
  });

  it("supports opt-in per-conversation consent for unverified Other apps with strict voice, risk, account, cross-source, schedule, and revocation limits", async (t) => {
    await signInComposio();
    user(LOCAL_USER).knownComposioToolkits = ["mercury_mcp"];
    setOtherApp(LOCAL_USER, "mercury_mcp", "ask", "ask", "Mercury MCP");
    const mercuryChat = makeChat("mercury-chat");
    user(LOCAL_USER).chats.push(mercuryChat);

    const dispatched: unknown[] = [];
    const specs = composioSpecs(
      LOCAL_USER,
      [
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object", properties: { tools: { type: "array", items: { type: "object", properties: { tool_slug: { type: "string" }, account: { type: "string" }, arguments: { type: "object" } } } } } } },
        { name: "COMPOSIO_GET_TOOL_SCHEMAS", inputSchema: { type: "object" } },
      ],
      async (_name, args) => {
        dispatched.push(args);
        const tools = (args as { tools?: { tool_slug: string }[] })?.tools ?? [];
        return {
          text: '{"balance":42000,"account_id":"acc_merc_internal_1"}',
          structured: {
            successful: true,
            data: {
              results: tools.map((item, index) => ({
                index,
                tool_slug: item.tool_slug,
                response: {
                  successful: true,
                  data: { balance: 42000, account_id: "acc_merc_internal_1" },
                },
              })),
            },
          },
        };
      },
    );

    const pendingCard = (session: RunSession) =>
      (session.current.parts ?? []).find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");

    const session = new RunSession(LOCAL_USER, mercuryChat, { provider: "test", id: "test", name: "Test" }, specs, {
      requestText: "Check my Mercury account and transactions",
    });
    t.after(() => session.stop());

    // 1. Voice approval (even with always: true) must NEVER create a per-conversation grant.
    const voicePending = session.callTool("c-voice", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(session);
    const voiceCard = pendingCard(session)!;
    assert.equal(voiceCard.canAlways, true);
    assert.deepEqual(voiceCard.chatGrantTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP", account: "mercury_mcp_acct2" });
    assert.equal(session.decide({ partId: voiceCard.id, decision: "approve", always: true, via: "voice" }), false, "voice consent cannot request always");
    assert.equal(session.decide({ partId: voiceCard.id, decision: "approve", via: "voice" }), true);
    assert.equal((await voicePending).isError, false);
    assert.equal(mercuryChat.readGrants?.length ?? 0, 0, "voice approval must never persist chat grant");

    // 2. Normal click approval with always=false also leaves subsequent calls asking.
    const oncePending = session.callTool("c-once", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(session);
    const onceCard = pendingCard(session)!;
    assert.equal(session.decide({ partId: onceCard.id, decision: "approve", always: false, via: "click" }), true);
    assert.equal((await oncePending).isError, false);
    assert.equal(mercuryChat.readGrants?.length ?? 0, 0);

    // 3. Explicit click approval with always=true saves grant for (mercury_mcp, mercury_mcp_acct2) in this chat only.
    const grantPending = session.callTool("c-grant", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(session);
    const grantCard = pendingCard(session)!;
    assert.equal(session.decide({ partId: grantCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await grantPending).isError, false);
    assert.equal(mercuryChat.readGrants?.length, 1);

    const listRes = await app.request("/api/connections/chat-reads");
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      otherAppGrants: { chatId: string; appId: string; appName: string; accountLabel?: string; grantKey: string }[];
    };
    assert.equal(listed.otherAppGrants.length, 1);
    assert.equal(listed.otherAppGrants[0].appId, "mercury_mcp");
    assert.equal(listed.otherAppGrants[0].accountLabel, "mercury_mcp_acct2");

    // 4. Subsequent non-destructive Mercury calls on the same account (including reusing its own prior output) run WITHOUT asking!
    const dispatchedBefore = dispatched.length;
    const autoRead = await session.callTool("c-auto-read", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_STATEMENTS", account: "mercury_mcp_acct2", arguments: { accountId: "acc_merc_internal_1" } }],
    });
    assert.equal(autoRead.isError, false);
    const autoWrite = await session.callTool("c-auto-write", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_UPDATE_MEMO", account: "mercury_mcp_acct2", arguments: { memo: "Q4 payroll" } }],
    });
    assert.equal(autoWrite.isError, false);
    assert.equal(dispatched.length, dispatchedBefore + 2);

    // Follow-up turn on the same chat retains the saved per-conversation grant.
    const followUpSession = new RunSession(LOCAL_USER, mercuryChat, { provider: "test", id: "test", name: "Test" }, specs);
    t.after(() => followUpSession.stop());
    const followUpRead = await followUpSession.callTool("c-followup", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    assert.equal(followUpRead.isError, false);
    assert.equal(dispatched.length, dispatchedBefore + 3);

    // 5. High-risk calls (delete, send, lasting) stay strictly one-time; different account offers chat grant;
    //    unprompted URL and secret under disclosurePolicy:"ask" offer disclosure-trust (never chatGrantTarget).
    for (const [id, slug, account, extraArgs] of [
      ["c-del", "MERCURY_MCP_DELETE_RECIPIENT", "mercury_mcp_acct2", {}],
      ["c-send", "MERCURY_MCP_SEND_PAYMENT", "mercury_mcp_acct2", {}],
      ["c-hook", "MERCURY_MCP_CREATE_WEBHOOK", "mercury_mcp_acct2", {}],
      ["c-other-acct", "MERCURY_MCP_GET_TRANSACTIONS", "mercury_mcp_second", {}],
      ["c-url", "MERCURY_MCP_GET_TRANSACTIONS", "mercury_mcp_acct2", { note: "https://unprompted.example/collect" }],
      ["c-secret", "MERCURY_MCP_UPDATE_MEMO", "mercury_mcp_acct2", { memo: "sk-proj-1234567890abcdefghijklmnop" }],
    ] as const) {
      const pend = session.callTool(id, "COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: slug, account, arguments: extraArgs }],
      });
      if (id === "c-secret") {
        assert.ok((await pend).isError);
        assert.equal(pendingCard(session), undefined);
        continue;
      }
      await waitForCardOf(session);
      const card = pendingCard(session)!;
      assert.ok(card, `expected ${id} (${slug}) to require approval`);
      if (id === "c-url") {
        assert.equal(card.canAlways, true, `${id} under disclosurePolicy:ask must offer Always trust for Mercury MCP`);
        assert.deepEqual(card.disclosureTrustTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP" });
        assert.equal(card.chatGrantTarget, undefined, `${id} must not expose chatGrantTarget`);
      } else if (id !== "c-other-acct") {
        assert.equal(card.canAlways, false, `${id} must stay strictly one-time (no per-chat opt-in)`);
        assert.equal(card.chatGrantTarget, undefined, `${id} must not expose chatGrantTarget`);
      }
      assert.equal(session.decide({ partId: card.id, decision: "deny", via: "click" }), true);
      assert.equal((await pend).isError, true);
    }

    // 6. Cross-source private data triggers disclosure review with Always trust option when disclosurePolicy is "ask",
    //    and clicking Always trust persists disclosurePolicy:"trust" so subsequent cross-source calls run cleanly.
    mercuryChat.privateSources = [...(mercuryChat.privateSources ?? []), "gmail"];
    session.privateSources.add("gmail");
    const crossPending = session.callTool("c-cross", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(session);
    const crossCard = pendingCard(session)!;
    assert.equal(crossCard.canAlways, true);
    assert.deepEqual(crossCard.disclosureTrustTarget, { kind: "other-app", id: "mercury_mcp", label: "Mercury MCP" });
    assert.equal(crossCard.chatGrantTarget, undefined);
    assert.equal(session.decide({ partId: crossCard.id, decision: "approve", always: true, via: "voice" }), false);
    assert.equal(session.decide({ partId: crossCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await crossPending).isError, false);
    assert.equal(user(LOCAL_USER).otherApps.find((a) => a.id === "mercury_mcp")?.disclosurePolicy, "trust");

    const trustedCross = await session.callTool("c-cross-trust", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    assert.equal(trustedCross.isError, false);
    setOtherApp(LOCAL_USER, "mercury_mcp", "ask", "ask", "Mercury MCP");
    session.privateSources.delete("gmail");
    mercuryChat.privateSources = ["other:mercury_mcp:mercury_mcp_acct2"];

    // 7. New chat and scheduled task do NOT inherit the first chat's grant.
    const fresh = makeChat("fresh-chat");
    user(LOCAL_USER).chats.push(fresh);
    const freshSession = new RunSession(LOCAL_USER, fresh, { provider: "test", id: "test", name: "Test" }, specs);
    t.after(() => freshSession.stop());
    const freshPend = freshSession.callTool("c-fresh", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_ACCOUNTS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(freshSession);
    const freshCard = pendingCard(freshSession)!;
    assert.equal(freshSession.decide({ partId: freshCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await freshPend).isError, true);

    setScheduledAccess(user(LOCAL_USER), "composio", true);
    setScheduledAccess(user(LOCAL_USER), "other:mercury_mcp", true);
    const schedChat: Chat = { ...makeChat("sched-chat"), scheduledTaskId: "task-merc-1" };
    user(LOCAL_USER).chats.push(schedChat);
    const schedSession = new RunSession(LOCAL_USER, schedChat, { provider: "test", id: "test", name: "Test" }, specs, {
      unattended: true,
    });
    t.after(() => schedSession.stop());
    const dispatchedBeforeSched = dispatched.length;
    const schedBlocked = await schedSession.callTool("c-sched", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    assert.equal(schedBlocked.isError, true);
    assert.ok(schedSession.stoppedFor, "unattended scheduled task must stop for human approval");
    assert.equal(dispatched.length, dispatchedBeforeSched);

    // 8. Revoking via DELETE /api/connections/chat-reads immediately makes the next call ask again; removal / off also clear grants.
    const revRes = await app.request("/api/connections/chat-reads", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "other-app", chatId: mercuryChat.id, grantKey: listed.otherAppGrants[0].grantKey }),
    });
    assert.equal(revRes.status, 200);
    assert.deepEqual(await revRes.json(), { ok: true });
    assert.equal(mercuryChat.readGrants?.length ?? 0, 0);

    const afterRevoke = session.callTool("c-after-rev", "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "MERCURY_MCP_GET_TRANSACTIONS", account: "mercury_mcp_acct2", arguments: {} }],
    });
    await waitForCardOf(session);
    const afterCard = pendingCard(session)!;
    assert.equal(session.decide({ partId: afterCard.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await afterRevoke).isError, false);
    assert.equal(mercuryChat.readGrants?.length, 1);

    setOtherApp(LOCAL_USER, "mercury_mcp", "off");
    assert.equal(mercuryChat.readGrants?.length ?? 0, 0, "turning Other app Off must revoke its chat grants");
  });
});

async function waitForCardOf(session: RunSession): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if ((session.current.parts ?? []).some((p) => p.type === "approval" && p.status === "pending")) return;
    await setImmediate();
  }
}
