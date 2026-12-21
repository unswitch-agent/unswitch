import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Tool } from "@earendil-works/pi-mcp";
import { BrokerOpenBudget } from "../server/broker/openbudget.ts";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { OPENBUDGET_VAULT_KEY, vaultFile } from "../server/store/vault-paths.ts";
import { deferred } from "./helpers/deferred.ts";

const ORIGIN = "https://api.openbudget.sh";
const AUTH = ORIGIN + "/api/openbudget/auth/mcp";
const READ = "openbudget:read";
const signal = () => AbortSignal.timeout(10_000);
const allow = <T>(fn: () => T) => withProviderAuthority(async () => {}, fn);
const tokens = { token_type: "Bearer", access_token: "fixture-token", refresh_token: "fixture-refresh", scope: READ };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-openbudget-"));
  const openVault = () => new EncryptedVaultStore(dir, { backendOverride: "file", requireOsKeyring: false }).markBrokerOwned();
  const vault = openVault();
  const broker = new BrokerOpenBudget(vault, dir);
  t.after(async () => {
    await broker.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const stub = (respond: (request: Request) => Promise<Response>) => {
    const send: typeof fetch = async (input, init) => respond(new Request(input, init));
    Object.assign(broker, { send });
  };
  const enroll = (expiresAt?: number) => {
    vault.writeBlob(OPENBUDGET_VAULT_KEY, {
      enrollment: "grant-fixture", clientId: "fixture-client", accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token, scope: READ, expiresAt,
    });
    return "grant-fixture";
  };
  return { dir, openVault, vault, broker, stub, enroll };
}

// Use the real local callback listener and PKCE implementation. Only the remote HTTP peer is replaced.
async function startLogin(f: ReturnType<typeof fixture>, exchange: (form: URLSearchParams) => Response | Promise<Response>) {
  const events: unknown[] = [];
  const registration: URL[] = [];
  const { promise: waiting, resolve } = deferred<URL>();
  f.stub(async request => {
    assert.equal(request.method, "POST");
    if (request.url === AUTH + "/register") {
      const client = await request.json();
      assert.equal(client.application_type, "native");
      assert.equal(client.scope, READ + " offline_access");
      assert.equal(client.token_endpoint_auth_method, "none");
      registration.push(new URL(client.redirect_uris[0]));
      return Response.json({ ...client, client_id: "fixture-client" }, { status: 201 });
    }
    assert.equal(request.url, AUTH + "/token");
    return exchange(new URLSearchParams(await request.text()));
  });
  const done = f.broker.start(event => {
    events.push(event);
    if (typeof event === "object" && event && "url" in event) resolve(new URL(String(event.url)));
  }, signal());
  const url = await Promise.race([waiting, done.then(() => assert.fail("Missing browser event"))]);
  assert.equal(url.origin + url.pathname, AUTH + "/authorize");
  assert.equal(url.searchParams.get("client_id"), "fixture-client");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), READ + " offline_access");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("resource"), ORIGIN);
  const redirect = new URL(url.searchParams.get("redirect_uri")!);
  assert.deepEqual(registration, [redirect]);
  assert.equal(redirect.protocol, "http:");
  assert.equal(redirect.hostname, "127.0.0.1");
  assert.equal(redirect.pathname, "/openbudget/callback");
  const state = url.searchParams.get("state")!;
  assert.ok(state.length >= 32);
  const callback = (params: Record<string, string> = {}) => {
    const target = new URL(redirect);
    target.search = new URLSearchParams({ code: "fixture-code", state, iss: ORIGIN, ...params }).toString();
    return fetch(target, { redirect: "error", signal: signal() });
  };
  return { url, redirect, events, done, callback };
}

test("OAuth uses DCR and PKCE on loopback, exposes only an enrollment, and keeps the grant encrypted", async t => {
  const f = fixture(t);
  const exchanges: URLSearchParams[] = [];
  const login = await startLogin(f, form => {
    exchanges.push(form);
    return Response.json(tokens);
  });
  assert.equal((await login.callback({ state: "unrelated" })).status, 400);
  assert.equal(exchanges.length, 0);
  assert.deepEqual(f.broker.status(), { signedIn: false });
  assert.equal((await login.callback()).status, 200);
  assert.deepEqual(await login.done, { ok: true });
  const [form] = exchanges;
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("resource"), ORIGIN);
  assert.equal(form.get("client_id"), "fixture-client");
  assert.equal(form.get("code"), "fixture-code");
  assert.equal(form.get("redirect_uri"), login.redirect.href);
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), login.url.searchParams.get("code_challenge"));
  assert.deepEqual(login.events, [{ status: "waiting", url: login.url.href }, { status: "finishing" }]);
  const status = f.broker.status();
  assert.ok(status.enrollment);
  assert.deepEqual(status, { signedIn: true, enrollment: status.enrollment });
  assert.deepEqual(new BrokerOpenBudget(f.openVault(), f.dir).status(), status);
  assert.doesNotMatch(readFileSync(vaultFile(f.dir, "vault.enc"), "utf8"), /fixture-(?:token|refresh|code)/);
  const replacement = await startLogin(f, () => Response.json({ ...tokens, scope: "offline_access " + READ }));
  await replacement.callback();
  await replacement.done;
  assert.notEqual(f.broker.status().enrollment, status.enrollment);
  await f.broker.disconnect();
  assert.equal(f.openVault().readBlob(OPENBUDGET_VAULT_KEY), undefined);
});

test("foreign issuer, denied authorization and extra write scope never replace a working read grant", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  let exchanges = 0;
  const redirects: Record<string, string>[] = [{ iss: "https://other.example" }, { error: "denied", error_description: "private-detail" }, {}];
  for (const params of redirects) {
    const login = await startLogin(f, () => {
      exchanges++;
      return Response.json({ ...tokens, scope: READ + " openbudget:write" });
    });
    const failed = assert.rejects(login.done, /^Error: OpenBudget sign-in failed\. Please try again\.$/);
    assert.doesNotMatch(await (await login.callback(params)).text(), /private-detail/);
    await failed;
    assert.deepEqual(f.broker.status(), { signedIn: true, enrollment });
  }
  assert.equal(exchanges, 1);
});

test("close cancels a waiting callback and disconnect prevents late OAuth completion from restoring access", async t => {
  const f = fixture(t);
  const waiting = await startLogin(f, () => Response.json(tokens));
  const cancelled = assert.rejects(waiting.done, /cancelled/);
  await f.broker.close();
  await cancelled;
  const started = deferred();
  const exchange = deferred<Response>();
  const login = await startLogin(f, () => { started.resolve(); return exchange.promise; });
  const failed = assert.rejects(login.done, /cancelled/);
  await login.callback();
  await started.promise;
  const disconnect = f.broker.disconnect();
  exchange.resolve(Response.json(tokens));
  await Promise.all([failed, disconnect]);
  assert.equal(f.vault.readBlob(OPENBUDGET_VAULT_KEY), undefined);
});

interface RpcMessage { method: string; id: number; params: Record<string, unknown> }
const reply = (message: RpcMessage, result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
const readTools: Tool[] = [
  { name: "list_accounts", inputSchema: { type: "object", properties: {} } },
  { name: "search_transactions", inputSchema: { type: "object", properties: { account_id: { type: "string" } } } },
];
const investorTools: Tool[] = [
  ...readTools,
  { name: "search_investment_holdings", annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: { accountId: { type: "string" }, includeClosed: { type: "boolean" } } } },
  { name: "search_investment_transactions", annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: {
      accountId: { type: "string" }, startDate: { type: "string" }, endDate: { type: "string" },
    } } },
  { name: "list_available_investment_categories", annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: "object", properties: {} } },
  { name: "update_investment_holding", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
];

async function mcp(request: Request, onCall: (message: RpcMessage) => Response, tools = readTools): Promise<Response> {
  assert.equal(request.url, ORIGIN + "/mcp");
  const message: RpcMessage = await request.json();
  switch (message.method) {
    case "initialize": return reply(message, {
      protocolVersion: message.params.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} },
    });
    case "notifications/initialized": return new Response(null, { status: 202 });
    case "tools/list": return reply(message, { tools });
    case "tools/call": return onCall(message);
    default: throw new Error("Unexpected MCP method");
  }
}

test("reads need current authority and enrollment, reject writes and never silently drop an account filter", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  let sends = 0;
  const calls: RpcMessage[] = [];
  f.stub(async request => {
    sends++;
    assert.equal(request.headers.get("authorization"), "Bearer fixture-token");
    return mcp(request, message => {
      calls.push(message);
      return reply(message, { content: [{ type: "text", text: '{"transactions":[]}' }] });
    });
  });
  const read = (grant = enrollment) => f.broker.callTool("search_transactions", { accountId: "fixture-checking" }, signal(), grant);
  await assert.rejects(read(), /permission/);
  await assert.rejects(allow(() => read("former-enrollment")), /Reconnect/);
  await assert.rejects(allow(() => f.broker.callTool("create_transaction", {}, signal(), enrollment)), /Unsupported/);
  await assert.rejects(allow(() => f.broker.callTool("update_investment_holding", {}, signal(), enrollment)), /Unsupported/);
  assert.equal(sends, 0);
  let checks = 0;
  await assert.rejects(withProviderAuthority(async () => {
    if (++checks > 1) throw new Error("Permission revoked");
  }, () => read()), /Permission revoked/);
  assert.equal(calls.length, 0);
  assert.equal(await allow(() => read()), '{"transactions":[]}');
  assert.equal(calls[0].params.name, "search_transactions");
  assert.deepEqual(calls[0].params.arguments, { account_id: "fixture-checking" });
  f.stub(request => mcp(request, () => assert.fail("Missing filter"), [
    { name: "search_transactions", inputSchema: { type: "object", properties: {} } },
  ]));
  await assert.rejects(allow(() => read()), /filter/);
});

test("a missing Investor tool, unsupported account filter or subscription error never becomes an empty bank search", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  const read = () => allow(() => f.broker.callTool("search_investment_transactions", { accountId: "fixture_brokerage" }, signal(), enrollment));
  let advertised = readTools;
  const calls: RpcMessage[] = [];
  f.stub(request => mcp(request, message => {
    calls.push(message);
    return reply(message, { isError: true, content: [{ type: "text", text: '{"error":"subscription_required","detail":"private_fixture"}' }] });
  }, advertised));
  await assert.rejects(read(), /Investor/);
  advertised = [...readTools, { name: "search_investment_transactions", inputSchema: { type: "object", properties: {} } }];
  await assert.rejects(read(), /accountId/);
  assert.equal(calls.length, 0);
  advertised = investorTools;
  await assert.rejects(read(), (error: Error) => /Investor/.test(error.message) && !error.message.includes("private_fixture"));
  assert.deepEqual(calls.map(call => call.params.name), ["search_investment_transactions"]);
});

test("concurrent 401s share one refresh, pin the token endpoint and preserve enrollment", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  let refreshes = 0;
  f.stub(async request => {
    if (request.url === AUTH + "/token") {
      refreshes++;
      const form = new URLSearchParams(await request.text());
      assert.equal(form.get("refresh_token"), "fixture-refresh");
      assert.equal(form.get("client_id"), "fixture-client");
      assert.equal(form.get("resource"), ORIGIN);
      return Response.json({ ...tokens, access_token: "new-token", refresh_token: "new-refresh" });
    }
    if (request.headers.get("authorization") === "Bearer fixture-token") {
      return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="https://other.example"' } });
    }
    assert.equal(request.headers.get("authorization"), "Bearer new-token");
    return mcp(request, message => reply(message, { content: [], structuredContent: { accounts: ["fixture-a", "fixture-b"] } }));
  });
  const read = () => allow(() => f.broker.callTool("list_accounts", {}, signal(), enrollment));
  assert.deepEqual(await Promise.all([read(), read()]), Array(2).fill('{"accounts":["fixture-a","fixture-b"]}'));
  assert.equal(refreshes, 1);
  assert.deepEqual(f.broker.status(), { signedIn: true, enrollment });
  assert.equal(f.openVault().readBlob<{ refreshToken: string }>(OPENBUDGET_VAULT_KEY)?.refreshToken, "new-refresh");
});

test("an expired grant renews before any MCP send and keeps the refresh token when none is returned", async t => {
  const f = fixture(t);
  const enrollment = f.enroll(Date.now() - 1000);
  let refreshes = 0;
  f.stub(async request => {
    if (request.url === AUTH + "/token") {
      refreshes++;
      const form = new URLSearchParams(await request.text());
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "fixture-refresh");
      return Response.json({ access_token: "renewed", token_type: "bearer", expires_in: 3600 });
    }
    assert.equal(request.headers.get("authorization"), "Bearer renewed");
    return mcp(request, message => reply(message, { content: [], structuredContent: { accounts: [] } }));
  });
  assert.equal(await allow(() => f.broker.callTool("list_accounts", {}, signal(), enrollment)), '{"accounts":[]}');
  assert.equal(refreshes, 1);
  assert.equal(f.openVault().readBlob<{ refreshToken: string }>(OPENBUDGET_VAULT_KEY)?.refreshToken, "fixture-refresh");
});

test("rejects unexpected refresh scopes and erases a revoked grant without forwarding provider errors", async t => {
  const f = fixture(t);
  const enrollment = f.enroll(Date.now() - 1000);
  const read = () => allow(() => f.broker.callTool("list_accounts", {}, signal(), enrollment));
  const responses = [
    Response.json({ ...tokens, scope: READ + " profile" }),
    Response.json({ ...tokens, scope: "offline_access" }),
    Response.json({ error: "invalid_grant", error_description: "private-detail" }, { status: 400 }),
  ];
  const endpoints: string[] = [];
  f.stub(async request => {
    endpoints.push(request.url);
    return responses.shift()!;
  });
  for (let i = 0; i < 3; i++) await assert.rejects(read(), /^(?!.*private-detail)Error: /);
  assert.deepEqual(endpoints, Array(3).fill(AUTH + "/token"));
  assert.deepEqual(f.broker.status(), { signedIn: false });
});

test("reset while an approved read is in flight discards the old result", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  f.stub(request => mcp(request, message => {
    f.vault.clearKeepKeysState();
    return reply(message, { content: [{ type: "text", text: "private-result" }] });
  }));
  await assert.rejects(allow(() => f.broker.callTool("list_accounts", {}, signal(), enrollment)), /sign-in changed/);
  assert.deepEqual(f.broker.status(), { signedIn: false });
});

test("permission revocation before delivery withholds an already requested read", async t => {
  const f = fixture(t);
  const enrollment = f.enroll();
  let allowed = true;
  f.stub(request => mcp(request, message => {
    allowed = false;
    return reply(message, { content: [{ type: "text", text: "private-result" }] });
  }));
  await assert.rejects(withProviderAuthority(async () => {
    if (!allowed) throw new Error("Permission revoked");
  }, () => f.broker.callTool("list_accounts", {}, signal(), enrollment)), /Permission revoked/);
  assert.deepEqual(f.broker.status(), { signedIn: true, enrollment });
});

/** The real plugin, session, routes and broker with one completed sign-in. Only OpenBudget's server is replaced. */
async function signedIn(t: TestContext, interactivePermissions = false) {
  const { Hono } = await import("hono");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const { openBudgetPlugin } = await import("../plugins/openbudget/server.ts");
  const { registerPlugin, mountPluginRoutes, setExtensionEnabledAsync } = await import("../server/core/plugins.ts");
  const { collectTools } = await import("../server/core/tools.ts");
  const { RunSession } = await import("../server/engine/session.ts");
  const { LOCAL_USER: uid, resetUser } = await import("../server/store/db.ts");
  const f = fixture(t);
  const harness = startTestBroker({ dataDir: f.dir, vault: f.vault,
    interactivePermissions,
    reviewPermissionForTest: async () => assert.fail("The signed Settings choice already covers this read"),
  });
  Object.assign(harness.broker, { openBudget: f.broker });
  t.after(() => harness.close());
  resetUser(uid);
  registerPlugin(openBudgetPlugin);
  const { PORT, sameOriginOnly, sessionOnly } = await import("../server/security/gate.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { pairTestBrowser } = await import("./helpers/signed-request.ts");
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  mountPluginRoutes(app);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());
  await setExtensionEnabledAsync(uid, "openbudget", true);
  const calls: RpcMessage[] = [];
  const accounts = Array.from({ length: 5 }, (_, index) => ({ id: "fixture_brokerage_" + index, type: "investment" }));
  const accountId = accounts[4].id;
  const range = { startDate: "2026-01-01", endDate: "2026-01-31" };
  f.stub(async request => {
    if (request.url === AUTH + "/register") return Response.json({ ...await request.json(), client_id: "fixture-client" }, { status: 201 });
    if (request.url === AUTH + "/token") return Response.json(tokens);
    return mcp(request, message => {
      calls.push(message);
      const data = (structuredContent: object) => reply(message, { content: [], structuredContent });
      switch (message.params.name) {
        case "list_accounts": return data({ accounts });
        case "search_transactions": return data({ transactions: [] });
        case "search_investment_holdings": return data({ holdings: [{ accountId, ticker: "EXMP", quantity: 2 }] });
        case "search_investment_transactions": return data({ transactions: [{ accountId, ticker: "EXMP", type: "buy", date: "2026-01-20" }] });
        case "list_available_investment_categories": return data({ holdings: ["Equity"], activity: ["Buy"] });
        default: throw new Error("Unexpected OpenBudget tool");
      }
    }, investorTools);
  });
  const base = "/api/plugins/openbudget/";
  const response = await browser.request(base + "oauth/start", { method: "POST" });
  assert.equal(response.status, 200);
  const auth = new URL((await response.json()).authorizeUrl);
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  assert.equal(callback.hostname, "127.0.0.1");
  callback.searchParams.set("state", auth.searchParams.get("state")!);
  callback.searchParams.set("code", "fixture-code");
  assert.equal((await fetch(callback, { redirect: "error", signal: signal() })).status, 200);
  const deadline = signal();
  let status;
  do {
    await setImmediate();
    deadline.throwIfAborted();
    status = await (await browser.request(base + "status")).json();
  } while (status.signIn === "waiting");
  assert.ok(status.readVersion);
  assert.deepEqual(status, { connected: true, readVersion: status.readVersion, signIn: "idle", readPolicy: "each", investmentReadPolicy: "each", disclosurePolicy: "ask" });
  return { f, harness, browser, base, status, calls, accountId, range, uid, RunSession, tools: await collectTools({ userId: uid, memoryOn: false }) };
}

test("OpenBudget reads bank and Investor data separately through broker IPC using one read-only sign-in", { timeout: 25_000 }, async t => {
  const fixtures = await signedIn(t);
  const { f, browser, base, calls, accountId, range, uid, RunSession, tools } = fixtures;
  let { status } = fixtures;
  for (const key of ["readPolicy", "investmentReadPolicy"]) {
    const result = await browser.request(base + "permissions", {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ [key]: "allow", readVersion: status.readVersion }),
    });
    assert.equal(result.status, 200);
    status = await result.json();
  }
  const run = new RunSession(uid, {
    id: "openbudget-bridge", title: "Bank", createdAt: 1, updatedAt: 1, projectId: null, model: null,
    pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
  }, { id: "fixture", name: "Test", provider: "fixture" }, tools);
  t.after(() => run.stop());
  const check = async (name: string, args: Record<string, unknown>, pattern: RegExp) => {
    const result = await run.callTool(name, "openbudget_" + name, args, signal());
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, pattern);
  };
  await check("list_accounts", {}, /fixture_brokerage_0.*fixture_brokerage_4/);
  await check("search_transactions", { accountId }, /"transactions":\[\]/);
  await check("search_investment_holdings", { accountId, includeClosed: false }, /EXMP.*"quantity":2/);
  await check("search_investment_transactions", { accountId, ...range }, /EXMP.*"buy"/);
  await check("list_available_investment_categories", {}, /Equity.*Buy/);
  assert.deepEqual(calls.map(c => [c.params.name, c.params.arguments]), [
    ["list_accounts", {}],
    ["search_transactions", { account_id: accountId }],
    ["search_investment_holdings", { accountId, includeClosed: false }],
    ["search_investment_transactions", { accountId, ...range }],
    ["list_available_investment_categories", {}],
  ]);
  const permissions = "/api/permissions/dispatch";
  const snapshot = await (await browser.request(permissions)).json();
  assert.deepEqual(snapshot.saved.map((row: { category: string }) => row.category), ["Bank records", "Investment records"]);
  const revoke = await browser.request(permissions, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "revoke", permission: snapshot.saved[1] }) });
  assert.equal(revoke.status, 200);
  const revoked = await (await browser.request(base + "status")).json();
  assert.equal(revoked.investmentReadPolicy, "each");
  assert.equal(revoked.readPolicy, "allow");
  assert.equal((await browser.request(base + "connection", { method: "DELETE" })).status, 200);
  assert.equal(f.vault.readBlob(OPENBUDGET_VAULT_KEY), undefined);
});

for (const saved of ["each", "allow"] as const) {
  test("Always allow on the broker's OpenBudget card completes the read it interrupted when the chat setting is " + saved, { timeout: 25_000 }, async t => {
    const { browser, uid, RunSession, tools, calls } = await signedIn(t, true);
    const { setPluginReadPolicy, pluginReadPolicy } = await import("../server/connectors/plugin-consent.ts");
    const { withChatDispatch } = await import("../server/broker/client.ts");
    // A choice saved before the broker kept its own copy is known only to the chat.
    for (const key of ["readPolicy", "investmentReadPolicy"] as const) setPluginReadPolicy(uid, "openbudget", saved, key);
    const run = new RunSession(uid, {
      id: "openbudget-card", title: "Bank", createdAt: 1, updatedAt: 1, projectId: null, model: null,
      pinned: false, memoryPaused: true, privateSources: [], running: false, waiting: null, preview: "",
    }, { id: "fixture", name: "Test", provider: "fixture" }, tools);
    t.after(() => run.stop());
    const path = "/api/permissions/dispatch";
    const read = async (name: string) => {
      const work = withChatDispatch("openbudget-card", () => run.callTool(name + calls.length, "openbudget_" + name, {}, signal()));
      const state = { done: false, prompts: 0 };
      const finished = work.finally(() => { state.done = true; });
      while (!state.done) {
        const card = run.current.parts?.find(p => p.type === "approval" && p.status === "pending");
        if (card) run.decide({ partId: card.id, decision: "approve", via: "click" });
        const { pending } = await (await browser.request(path)).json();
        if (pending) {
          state.prompts++;
          const answer = await browser.request(path, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "always", permission: pending }) });
          assert.equal(answer.status, 200);
        }
        await setImmediate();
      }
      const result = await finished;
      assert.equal(result.isError, false, name + ": " + result.text);
      return state.prompts;
    };
    for (const [name, key] of [["list_accounts", "readPolicy"], ["search_investment_holdings", "investmentReadPolicy"]] as const) {
      assert.equal(await read(name), 1);
      assert.equal(pluginReadPolicy(uid, "openbudget", key), "allow");
      assert.equal(await read(name), 0);
    }
    assert.equal(calls.length, 4);
  });
}
