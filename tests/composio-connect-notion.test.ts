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

  it("connects Notion across text-only links, direct Notion OAuth links, ALREADY_CONNECTED payloads, reinitiate retries, real errors, and dashboard fallback", async (t) => {
    await signInComposio();
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let mode:
      | "text-only-link"
      | "direct-notion-oauth"
      | "already-connected"
      | "single-toolkit-prose"
      | "stale-then-retry"
      | "composio-error"
      | "dashboard-fallback"
      | "active-with-stale-link"
      | "add-another-initiated" = "text-only-link";

    const actualCall = broker.client.call.bind(broker.client);
    t.mock.method(broker.client, "call", async (...args: Parameters<typeof actualCall>) => {
      if (args[0] === "composio.listTools") {
        return [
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
        if (mode === "stale-then-retry") {
          if (req.args.reinitiate_all === true) {
            return {
              structured: {
                data: {
                  results: {
                    notion: {
                      status: "INITIATED",
                      redirect_url: "https://connect.composio.dev/link/ln_notion_fresh",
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

    // 5. Stale INITIATED response without redirect_url retries once with reinitiate_all=true.
    resetUser(LOCAL_USER);
    calls.length = 0;
    mode = "stale-then-retry";
    const r5 = await connectNotion();
    assert.equal(r5.status, 200);
    assert.deepEqual(await r5.json(), { redirectUrl: "https://connect.composio.dev/link/ln_notion_fresh" });
    assert.equal(calls.some((c) => c.args.reinitiate_all === undefined), true);
    assert.equal(calls.some((c) => c.args.reinitiate_all === true), true);

    // 6. Real Composio error in nested results is surfaced and does NOT install a disconnected app.
    resetUser(LOCAL_USER);
    const notionConn = user(LOCAL_USER).connections.find((c) => c.app === "notion")!;
    notionConn.disconnected = true;
    mode = "composio-error";
    const r6 = await connectNotion();
    assert.equal(r6.status, 502);
    assert.deepEqual(await r6.json(), { error: "No auth config found for toolkit notion" });
    assert.equal(notionConn.disconnected, true);

    // 7. When Composio succeeds with no error and no inline link even after retry, fall back to Composio Connect dashboard.
    resetUser(LOCAL_USER);
    mode = "dashboard-fallback";
    const r7 = await connectNotion();
    assert.equal(r7.status, 200);
    assert.deepEqual(await r7.json(), {
      redirectUrl: "https://connect.composio.dev",
      viaDashboard: true,
    });

    // 8. Active status with stale link completes directly on normal connect, but opens link when reinitiate=true.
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
    assert.deepEqual(await r8Reinit.json(), { redirectUrl: "https://connect.composio.dev/link/ln_stale" });
    assert.equal(calls[0]?.args.reinitiate_all, true);

    // 9. addAnother returning INITIATED + redirect_url preserves existing active Notion account.
    mode = "add-another-initiated";
    const r9 = await connectNotion({ addAnother: true });
    assert.equal(r9.status, 200);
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
