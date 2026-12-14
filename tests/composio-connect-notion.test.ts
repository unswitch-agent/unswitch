import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { Hono } from "hono";
import type { AppId } from "../shared/types.ts";
import { _setBrokerClientForTest } from "../server/broker/client.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { applyConnectionStates, consentLinks } from "../server/connectors/composio/status.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const brokerDir = mkdtempSync(join(tmpdir(), "unswitch-notion-connect-"));
const broker = await startTestBroker({ dataDir: brokerDir });
_setBrokerClientForTest(broker.client);

const app = new Hono();
app.route("/api", connectionRoutes);

after(async () => {
  _setBrokerClientForTest(null);
  await broker.close();
  rmSync(brokerDir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetUser(LOCAL_USER);
  await broker.client.call("composio.signOut").catch(() => undefined);
  await syncComposioStatusFromBroker();
});

async function signInComposio() {
  broker.vault.writeBlob("composio:oauth", {
    serverUrl: "https://connect.composio.dev/mcp",
    tokens: { access_token: "test-access-token", token_type: "Bearer", refresh_token: "test-refresh" },
    tokensExpireAt: Date.now() + 3_600_000,
    clientInformation: { client_id: "test-client" },
  });
  await syncComposioStatusFromBroker();
}

describe("Composio built-in app connection (Notion)", () => {
  it("does not return cached accounts as a successful refresh after sign-out", async () => {
    const res = await app.request("/api/connections/sync", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "notion", force: true }),
    });
    assert.equal(res.status, 409);
  });

  it("reuses remote accounts on a new machine and repairs existing ones without initiating another OAuth", async t => {
    await signInComposio();
    const primary = { id: "googlesheets_fixture_one", status: "ACTIVE", user_info: { sub: "fixture-owner", email: "work@example.test" } };
    const expired = { id: "googlesheets_fixture_two", status: "EXPIRED" };
    const lookup = (accounts: object[]) => ({ data: { toolkit_connection_statuses: [
      { toolkit: "googlesheets", has_active_connection: true, accounts },
    ] } });
    let reply: object = lookup([primary]);
    const calls: string[] = [];
    const actual = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actual>) => {
      if (args[0] === "composio.listTools") return [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
        { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { type: "object", properties: {
          toolkits: {}, allow_multiple: {}, add_account: {}, force_new: {}, reinitiate_all: {}, action: { enum: ["get_connect_link"] },
        } } },
      ];
      if (args[0] === "composio.callTool") {
        const req = args[1] as { name: string; args: Record<string, unknown> };
        calls.push(req.name);
        assert.deepEqual(req.args, { queries: [{ use_case: "Find tools for googlesheets" }], session: { generate_id: true } });
        return { text: "", structured: reply };
      }
      return actual(...args);
    });
    const post = (body: object, route = "google-sheets/connect") => app.request("/api/connections/" + route, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    for (const incomplete of [
      { data: {} }, { successful: false }, lookup([]), { ...lookup([primary]), next_cursor: "more" },
      lookup([{ id: "gmail_fixture_cross", status: "ACTIVE" }]), lookup([primary, primary]),
      { data: { toolkit_connection_statuses: [{ toolkit: "googlesheets", has_active_connection: false, is_active: true }] } },
      { data: { toolkit_connection_statuses: [{ toolkit: "googlesheets", has_active_connection: false, active_connections: [primary] }] } },
    ]) {
      reply = incomplete;
      assert.equal((await post({})).status, 502);
    }
    reply = lookup([primary]);
    const initial = await (await post({ alias: "Local label" })).json();
    assert.equal(initial.redirectUrl, undefined);
    assert.equal(initial.connection.state, "ready");
    assert.deepEqual(initial.connection.standing, []);
    const activated = initial.connection.accounts[0].connectedAt;
    reply = lookup([primary, expired]);
    const mixed = await (await post({ repair: true, addAnother: true, reinitiate: true })).json();
    assert.deepEqual(mixed, { viaDashboard: true, redirectUrl: "https://connect.composio.dev" });
    reply = lookup([primary, expired, { ...primary, id: "googlesheets_fixture_duplicate" }]);
    const poll = await post({ repair: true, app: "google-sheets" }, "sync");
    assert.equal(poll.status, 200);
    const conn = user().connections.find(c => c.app === "google-sheets")!;
    assert.equal(conn.accounts?.find(a => a.id === expired.id)?.status, "needs-attention");
    reply = lookup([primary, { ...expired, status: "ACTIVE" }, { ...primary, id: "googlesheets_fixture_duplicate" }]);
    const fixed = await (await post({ repair: true })).json();
    assert.equal(fixed.redirectUrl, undefined);
    assert.equal(fixed.connection.accounts[0].connectedAt, activated);
    assert.ok(conn.accounts?.every(a => a.status === "active"));
    assert.deepEqual(new Set(calls), new Set(["COMPOSIO_SEARCH_TOOLS"]));
  });

  it("extracts versioned short links, explicit Composio redirect fields, JSON-in-text links, and verified Notion OAuth links while rejecting unsafe URLs", () => {
    const names = new Map<AppId, string>([
      ["notion", "Notion"],
      ["gmail", "Gmail"],
      ["slack", "Slack"],
    ]);

    const v31 = consentLinks(
      {
        data: {
          results: {
            notion: {
              redirect_url: "https://backend.composio.dev/api/v3.1/s/notion_short_1",
            },
          },
        },
      },
      names,
    );
    assert.equal(v31.length, 1);
    assert.equal(v31[0]?.url, "https://backend.composio.dev/api/v3.1/s/notion_short_1");
    assert.equal(v31[0]?.app, "notion");
    assert.equal(v31[0]?.title, "Connect Notion");

    const fromTextWithEmptyStructured = consentLinks(
      [
        {},
        'Please sign in: {"toolkit":"notion","redirect_url":"https:\\/\\/connect.composio.dev\\/use\\/notion_tok_1"}.',
      ],
      names,
    );
    assert.equal(fromTextWithEmptyStructured.length, 1);
    assert.equal(fromTextWithEmptyStructured[0]?.url, "https://connect.composio.dev/use/notion_tok_1");
    assert.equal(fromTextWithEmptyStructured[0]?.app, "notion");
    assert.equal(fromTextWithEmptyStructured[0]?.title, "Connect Notion");

    const directNotionUrl =
      "https://api.notion.com/v1/oauth/authorize?owner=user&client_id=test_client&response_type=code&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fapi%2Fv3%2Ftoolkits%2Fauth%2Fcallback";
    const directNotion = consentLinks(
      { data: { results: { notion: { status: "INITIATED", redirect_url: directNotionUrl } } } },
      names,
    );
    assert.equal(directNotion.length, 1);
    assert.equal(directNotion[0]?.url, directNotionUrl);
    assert.equal(directNotion[0]?.app, "notion");

    // Reject phishing callbacks, wrong provider hosts, userinfo credentials, and docs links.
    const unsafe = consentLinks(
      {
        docs: "https://connect.composio.dev/docs/pricing",
        redirect_url: "https://connect.composio.dev/docs/notion",
        userinfo: "https://attacker@connect.composio.dev/link/ln_1",
        badCallback:
          "https://api.notion.com/v1/oauth/authorize?owner=user&client_id=test_client&redirect_uri=https%3A%2F%2Fevil.example%2Fcb",
        wrongPath:
          "https://api.notion.com/v1/pages/page_1?client_id=test_client&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fapi%2Fv3%2Ftoolkits%2Fauth%2Fcallback",
        external:
          "https://evil.example/v1/oauth/authorize?client_id=test_client&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fapi%2Fv3%2Ftoolkits%2Fauth%2Fcallback",
        notion: {
          // Slack OAuth URL inside a Notion record must not be accepted for Notion.
          redirect_url:
            "https://slack.com/oauth/v2/authorize?client_id=test_client&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fapi%2Fv3%2Ftoolkits%2Fauth%2Fcallback",
        },
      },
      names,
    );
    assert.deepEqual(unsafe, []);
  });

  it("connects Notion across text-only links, direct Notion OAuth links, ALREADY_CONNECTED payloads, existing enrollments, real errors, and dashboard fallback", async (t) => {
    await signInComposio();
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let mode:
      | "text-only-link"
      | "direct-notion-oauth"
      | "already-connected"
      | "single-toolkit-prose"
      | "stale-no-link"
      | "composio-error"
      | "dashboard-fallback"
      | "active-with-stale-link"
      | "add-another-initiated" = "text-only-link";

    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") {
        return [
          { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
          {
            name: "COMPOSIO_MANAGE_CONNECTIONS",
            inputSchema: {
              type: "object",
              properties: {
                toolkits: { type: "array" },
                reinitiate_all: { type: "boolean" },
                allow_multiple: { type: "boolean" },
              },
            },
          },
        ];
      }
      if (args[0] === "composio.callTool") {
        const req = args[1] as { name: string; args: Record<string, unknown> };
        calls.push(req);
        if (req.name === "COMPOSIO_SEARCH_TOOLS") {
          const active = mode === "active-with-stale-link" && user().connections.find(c => c.app === "notion")?.state === "ready";
          return { structured: { data: { toolkit_connection_statuses: [
            { toolkit: "notion", has_active_connection: active, accounts: active ? [{ id: "ca_notion_live", status: "ACTIVE" }] : [] },
          ] } }, text: "" };
        }
        if (mode === "text-only-link") {
          return {
            structured: {},
            text: "Connect Notion here: https://connect.composio.dev/s/notion_123.",
          };
        }
        if (mode === "direct-notion-oauth") {
          return {
            structured: {
              data: {
                results: {
                  notion: {
                    status: "INITIATED",
                    redirect_url:
                      "https://api.notion.com/v1/oauth/authorize?owner=user&client_id=cid_1&response_type=code&redirect_uri=https%3A%2F%2Fbackend.composio.dev%2Fapi%2Fv3%2Ftoolkits%2Fauth%2Fcallback",
                  },
                },
              },
            },
            text: "",
          };
        }
        if (mode === "already-connected") {
          return {
            structured: {
              data: {
                results: {
                  notion: {
                    status: "ALREADY_CONNECTED",
                    connected_account_id: "ca_notion_existing",
                  },
                },
              },
            },
            text: "",
          };
        }
        if (mode === "single-toolkit-prose") {
          return {
            structured: undefined,
            text: 'Active connection found:\n{"status":"ALREADY_ACTIVE","connected_account_id":"ca_notion_prose"}',
          };
        }
        if (mode === "stale-no-link") {
          return {
            structured: {
              data: {
                results: {
                  notion: {
                    status: "INITIATED",
                  },
                },
              },
            },
            text: "",
          };
        }
        if (mode === "composio-error") {
          return {
            structured: {
              successful: true,
              data: {
                results: {
                  notion: {
                    successful: false,
                    error: "No auth config found for toolkit notion",
                  },
                },
              },
            },
            text: "",
          };
        }
        if (mode === "dashboard-fallback") {
          return {
            structured: {
              successful: true,
              data: {
                results: {
                  notion: {
                    status: "INITIATED",
                  },
                },
              },
            },
            text: "",
          };
        }
        if (mode === "active-with-stale-link") {
          return {
            structured: {
              data: {
                results: {
                  notion: {
                    status: "ACTIVE",
                    connected_account_id: "ca_notion_live",
                    redirect_url: "https://connect.composio.dev/link/ln_stale",
                  },
                },
              },
            },
            text: "",
          };
        }
        return {
          structured: {
            data: {
              results: {
                notion: {
                  status: "INITIATED",
                  redirect_url: "https://connect.composio.dev/link/ln_second_acct",
                },
              },
            },
          },
          text: "",
        };
      }
      return actualCall(...args);
    });

    const connectNotion = (payload: Record<string, unknown> = {}) =>
      app.request("/api/connections/notion/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    // 1. Structured is {} while link lives in text (previously dropped by structured ?? text).
    mode = "text-only-link";
    const r1 = await connectNotion();
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { redirectUrl: "https://connect.composio.dev/s/notion_123" });

    // 2. Direct Notion OAuth authorize URL calling back to Composio.
    mode = "direct-notion-oauth";
    const r2 = await connectNotion();
    assert.equal(r2.status, 200);
    const r2Body = (await r2.json()) as { redirectUrl: string };
    assert.match(r2Body.redirectUrl, /^https:\/\/api\.notion\.com\/v1\/oauth\/authorize\?/);

    // 3. ALREADY_CONNECTED status without a redirect link marks Notion ready immediately.
    resetUser(LOCAL_USER);
    mode = "already-connected";
    const r3 = await connectNotion();
    assert.equal(r3.status, 200);
    const r3Body = (await r3.json()) as { connection: { app: string; state: string; accounts?: { composioId?: string }[] } };
    assert.equal(r3Body.connection.app, "notion");
    assert.equal(r3Body.connection.state, "ready");
    assert.equal(r3Body.connection.accounts?.[0]?.composioId, "ca_notion_existing");

    // 4. Prose + single-toolkit JSON without repeating toolkit slug still resolves Notion as ready.
    resetUser(LOCAL_USER);
    mode = "single-toolkit-prose";
    const r4 = await connectNotion();
    assert.equal(r4.status, 200);
    const r4Body = (await r4.json()) as { connection: { state: string; accounts?: { composioId?: string }[] } };
    assert.equal(r4Body.connection.state, "ready");
    assert.equal(r4Body.connection.accounts?.[0]?.composioId, "ca_notion_prose");

    // 5. An ambiguous initiation never triggers a forced second authorization.
    resetUser(LOCAL_USER);
    calls.length = 0;
    mode = "stale-no-link";
    const r5 = await connectNotion();
    assert.equal(r5.status, 200);
    assert.deepEqual(await r5.json(), { redirectUrl: "https://connect.composio.dev", viaDashboard: true });
    assert.deepEqual(calls.map(c => c.name), ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS"]);
    assert.deepEqual(calls[1].args, { toolkits: ["notion"] });

    // 6. Real Composio error in nested results is surfaced and does NOT install a disconnected app.
    resetUser(LOCAL_USER);
    const notionConn = user(LOCAL_USER).connections.find((c) => c.app === "notion")!;
    notionConn.disconnected = true;
    mode = "composio-error";
    const r6 = await connectNotion();
    assert.equal(r6.status, 502);
    assert.deepEqual(await r6.json(), { error: "No auth config found for toolkit notion" });
    assert.equal(notionConn.disconnected, true);

    // 7. When Composio succeeds with no error and no inline link available, fall back to Composio Connect dashboard.
    resetUser(LOCAL_USER);
    mode = "dashboard-fallback";
    const r7 = await connectNotion();
    assert.equal(r7.status, 200);
    assert.deepEqual(await r7.json(), {
      redirectUrl: "https://connect.composio.dev",
      viaDashboard: true,
    });

    // 8. Both Connect and legacy Reconnect reuse an active account, even with a stale sign-in link.
    resetUser(LOCAL_USER);
    mode = "active-with-stale-link";
    const r8 = await connectNotion();
    assert.equal(r8.status, 200);
    const r8Body = (await r8.json()) as { connection?: { state: string }; redirectUrl?: string };
    assert.equal(r8Body.connection?.state, "ready");
    assert.equal(r8Body.redirectUrl, undefined);

    calls.length = 0;
    const r8Reinit = await connectNotion({ reinitiate: true });
    assert.equal(r8Reinit.status, 200);
    assert.equal((await r8Reinit.json()).connection?.state, "ready");
    assert.deepEqual(calls.map(c => c.name), ["COMPOSIO_SEARCH_TOOLS"]);

    // 9. addAnother returning INITIATED + redirect_url preserves existing active Notion account.
    mode = "add-another-initiated";
    const r9 = await connectNotion({ addAnother: true });
    assert.equal(r9.status, 200);
    assert.equal(calls.at(-1)?.args.allow_multiple, true);
    assert.deepEqual(await r9.json(), { redirectUrl: "https://connect.composio.dev/link/ln_second_acct" });
    const notionAfterAdd = user(LOCAL_USER).connections.find((c) => c.app === "notion")!;
    assert.equal(notionAfterAdd.state, "ready");
    assert.equal(notionAfterAdd.accounts?.some((a) => a.composioId === "ca_notion_live"), true);

    // 10. applyConnectionStates handles camelCase flags, active_connections string IDs, and stringified JSON wrappers.
    resetUser(LOCAL_USER);
    applyConnectionStates(
      LOCAL_USER,
      {},
      JSON.stringify({
        result: JSON.stringify({
          results: {
            notion: {
              hasActiveConnection: true,
              active_connections: ["ca_notion_str_1"],
            },
          },
        }),
      }),
    );
    const notionParsed = user(LOCAL_USER).connections.find((c) => c.app === "notion")!;
    assert.equal(notionParsed.state, "ready");
    assert.equal(notionParsed.accounts?.[0]?.composioId, "ca_notion_str_1");
  });
});
