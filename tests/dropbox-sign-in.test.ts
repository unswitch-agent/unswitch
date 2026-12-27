import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import { createServer, Server } from "node:net";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Hono } from "hono";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import { Dropbox, type DropboxTokens } from "../server/broker/dropbox.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { dropbox as dropboxRoutes } from "../server/routes/dropbox.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { configureLanHttpsProxy, PORT, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { DIRECT_VAULT_KEY } from "../server/store/credentials.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { asRecord } from "../shared/record.ts";
import type { Connection } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { failedRenewals } from "./helpers/failed-renewals.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

// Dropbox accepts only the redirect addresses registered for the app. Keep every test that listens in this file:
// test files run in parallel and would compete for these ports.
const ports = [28787, 28788, 28789];
const clientId = "fixturedropbox1";
const accountId = "dbid:fixture-account_1";
const signInAgain = { message: "Could not renew Dropbox access. Reconnect the account in Connections." };
const notReached = { message: "Could not reach Dropbox. Check your internet connection and try again." };
const tokenUrl = "https://api.dropboxapi.com/oauth2/token";
const identityUrl = "https://api.dropboxapi.com/2/users/get_current_account";
const scope = "account_info.read files.metadata.read files.content.read files.content.write sharing.read sharing.write";
const identity = { account_id: accountId, email: "Work@example.test", email_verified: true, disabled: false,
  // A team member's paths start at the team's folder, not at the home folder.
  root_info: { ".tag": "team", root_namespace_id: "3235641", home_namespace_id: "3235642", home_path: "/Alex Fixture" } };
const tokens = {
  // Dropbox lists the granted scopes in its own order.
  scope: scope.split(" ").sort().reverse().join(" "), token_type: "bearer", account_id: accountId, uid: "12345",
  access_token: "sl.u.fixture-access", refresh_token: "fixture-refresh", expires_in: 14400,
};

function configure(t: TestContext, id = clientId) {
  const previous = process.env.UNSWITCH_DROPBOX_CLIENT_ID;
  process.env.UNSWITCH_DROPBOX_CLIENT_ID = id;
  t.after(() => {
    if (previous === undefined) delete process.env.UNSWITCH_DROPBOX_CLIENT_ID;
    else process.env.UNSWITCH_DROPBOX_CLIENT_ID = previous;
  });
}

function setup(t: TestContext, send: typeof fetch) {
  configure(t);
  const dropbox = new Dropbox("unused", send);
  t.after(() => dropbox.cancel());
  return dropbox;
}

async function open(start: (emit: (event: unknown) => void) => Promise<{ id: string }>) {
  let ready!: (url: URL) => void;
  const opening = new Promise<URL>(resolve => { ready = resolve; });
  const attempt = start(event => ready(new URL(String(asRecord(event)?.url))));
  const auth = await Promise.race([opening, attempt.then(() => assert.fail("The consent URL was never emitted."))]);
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  callback.search = new URLSearchParams({ state: auth.searchParams.get("state")!, code: "fixture-code" }).toString();
  return { attempt, auth, callback };
}

const begin = (dropbox: Dropbox, controller = new AbortController()) =>
  open(emit => dropbox.begin({ alias: "Work" }, emit, controller.signal));

/** The listener is on IPv4 only, whichever address this machine prefers for localhost.
 * Fixed ports are reused at once, so never keep a connection to an earlier sign-in's listener. */
async function complete(callback: URL, expected = 200) {
  const sent = request({ host: "127.0.0.1", port: callback.port, path: callback.pathname + callback.search, agent: false, timeout: 5000 });
  sent.end();
  const [response] = await once(sent, "response") as [IncomingMessage];
  assert.equal(response.statusCode, expected);
  assert.equal(response.headers.location, undefined);
  assert.doesNotMatch(await text(response), /fixture|example\.test/);
}

async function occupy(t: TestContext, port: number) {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
}

test("Dropbox sign-in needs a public app key and takes nothing but a label", async t => {
  const dropbox = setup(t, async () => assert.fail("unexpected network request"));
  const start = (params: Record<string, unknown>) =>
    dropbox.begin(params, () => assert.fail("unexpected consent"), AbortSignal.timeout(3000));
  assert.ok(dropbox.available());
  for (const params of [{ alias: {} }, { email: "work@example.test" }, { dropbox: tokens }, { clientId }, { scope: "team_data.member" }, { remote: "yes" }]) {
    await assert.rejects(start(params), /Could not connect Dropbox/);
  }
  for (const id of ["", clientId.slice(1), clientId + "2", clientId.toUpperCase(), clientId + "\n", "fixture-dropbox"]) {
    process.env.UNSWITCH_DROPBOX_CLIENT_ID = id;
    assert.ok(!dropbox.available());
    await assert.rejects(start({}), /Could not connect Dropbox/);
  }
});

test("Dropbox checks the PKCE exchange and the account before staging a single-use connection", async t => {
  const forms: URLSearchParams[] = [];
  const requests: string[] = [];
  const dropbox = setup(t, async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(init.method, "POST");
    if (url === tokenUrl) {
      assert.equal(new Headers(init.headers).get("authorization"), null);
      forms.push(new URLSearchParams(String(init.body)));
      return Response.json(tokens);
    }
    assert.equal(url, identityUrl);
    // This call takes no arguments.
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + tokens.access_token);
    return Response.json(identity);
  });
  const { auth, callback, attempt } = await begin(dropbox);
  assert.equal(auth.origin + auth.pathname, "https://www.dropbox.com/oauth2/authorize");
  for (const [key, value] of Object.entries({
    client_id: clientId, response_type: "code", scope, token_access_type: "offline", force_reapprove: "true", code_challenge_method: "S256",
  })) assert.equal(auth.searchParams.get(key), value);
  assert.doesNotMatch(auth.href, /secret|verifier|example\.test/i);
  assert.equal(callback.hostname, "localhost");
  assert.equal(callback.pathname, "/dropbox/callback");
  assert.ok(ports.includes(Number(callback.port)));

  const wrong = new URL(callback);
  wrong.searchParams.set("state", "other");
  await complete(wrong, 400);
  assert.deepEqual(requests, []);
  await complete(callback);
  const result = await attempt;
  assert.deepEqual(Object.keys(result), ["id"]);
  assert.deepEqual(requests, [tokenUrl, identityUrl]);
  const form = forms[0]!;
  assert.equal(form.get("client_id"), clientId);
  assert.equal(form.get("client_secret"), null);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("code"), "fixture-code");
  assert.equal(form.get("redirect_uri"), auth.searchParams.get("redirect_uri"));
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));

  assert.throws(() => dropbox.take("invalid"));
  const saved = dropbox.take(result.id);
  assert.equal(saved.email, "work@example.test");
  assert.equal(saved.alias, "Work");
  assert.equal(saved.dropbox.accountId, accountId);
  assert.equal(saved.dropbox.refreshToken, tokens.refresh_token);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-code/);
  assert.throws(() => dropbox.take(result.id));
});

test("refuses denied consent, forged issuers, team links, changed permissions and mismatched accounts without repeating their contents", async t => {
  let reply: Record<string, unknown> = tokens;
  let account: Record<string, unknown> = identity;
  let requests: unknown[] = [];
  const dropbox = setup(t, async url => {
    requests.push(url);
    return Response.json(url === tokenUrl ? reply : account);
  });
  const refuse = async (reached: string[], change: (callback: URL) => void = () => {}) => {
    requests = [];
    const { callback, attempt } = await begin(dropbox);
    change(callback);
    await Promise.all([
      complete(callback),
      assert.rejects(attempt, { message: "Could not connect Dropbox. Check the selected account and allow the requested access." }),
    ]);
    assert.deepEqual(requests, reached);
  };
  await refuse([], callback => callback.searchParams.set("error", "access_denied"));
  await refuse([], callback => callback.searchParams.set("iss", "https://www.dropbox.com.example.test"));
  for (const fields of [
    { account_id: undefined, team_id: "dbtid:fixture-team" }, { account_id: "fixture" }, { refresh_token: undefined },
    { scope: undefined }, { scope: scope + " files.permanent_delete" }, { scope: scope.replace(" sharing.write", "") },
    { token_type: "other" }, { expires_in: 0 }, { expires_in: "14400" }, { access_token: tokens.refresh_token }, { error: "invalid_grant" },
  ]) {
    reply = { ...tokens, ...fields };
    await refuse([tokenUrl]);
  }
  reply = tokens;
  for (const fields of [{ account_id: "dbid:fixture-other" }, { disabled: true }, { disabled: undefined }, { email: "invalid" },
    { root_info: undefined }, { root_info: { ".tag": "user" } }, { root_info: { root_namespace_id: "1\"," } }]) {
    account = { ...identity, ...fields };
    await refuse([tokenUrl, identityUrl]);
  }
});

test("moves to the next registered port when one is taken and explains when none are free", async t => {
  const dropbox = setup(t, async () => assert.fail("unexpected network request"));
  await occupy(t, ports[0]!);
  const { auth, attempt } = await begin(dropbox);
  assert.equal(auth.searchParams.get("redirect_uri"), "http://localhost:28788/dropbox/callback");
  dropbox.cancel();
  await assert.rejects(attempt, /Could not connect Dropbox/);
  await occupy(t, ports[1]!);
  await occupy(t, ports[2]!);
  await assert.rejects(dropbox.begin({}, () => assert.fail("unexpected consent"), AbortSignal.timeout(3000)),
    { message: "Dropbox sign-in needs port 28787, 28788 or 28789 on this computer. Close an app using one of them and try again." });
});

test("moves on from a port that Windows keeps for itself", async t => {
  const dropbox = setup(t, async () => assert.fail("unexpected network request"));
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, "listen", function (this: Server, port: number, ...rest: unknown[]) {
    if (port !== ports[0]) return Reflect.apply(listen, this, [port, ...rest]);
    process.nextTick(() => this.emit("error", Object.assign(new Error("listen EACCES"), { code: "EACCES" })));
    return this;
  });
  const { callback, attempt } = await begin(dropbox);
  assert.equal(callback.port, "28788");
  dropbox.cancel();
  await assert.rejects(attempt);
});

test("Dropbox renewal keeps the refresh token, rejects changed access and never follows redirects", async t => {
  // A documented renewal reply has no refresh token or account ID, and names scopes only when asked.
  const renewal = { access_token: "sl.u.fixture-renewed", token_type: "bearer", expires_in: 14400 };
  let reply: Record<string, unknown> = renewal;
  let redirect = false;
  const forms: URLSearchParams[] = [];
  const dropbox = setup(t, async (url, init) => {
    assert.equal(url, tokenUrl);
    assert.equal(init?.redirect, "error");
    forms.push(new URLSearchParams(String(init.body)));
    return redirect ? Response.redirect("https://other.example.test/", 307) : Response.json(reply);
  });
  const previous = { clientId, accountId, expiresAt: Date.now(), accessToken: "old-access", refreshToken: "old-refresh", root: "3235641", home: "3235642" };
  const renewed = await dropbox.refresh(previous);
  assert.equal(renewed.accessToken, renewal.access_token);
  assert.equal(renewed.refreshToken, previous.refreshToken);
  assert.equal(renewed.accountId, accountId);
  assert.deepEqual([renewed.root, renewed.home], [previous.root, previous.home], "a renewal does not name these folders again");
  assert.ok(renewed.expiresAt > Date.now() + 14_000_000);
  assert.deepEqual(Object.fromEntries(forms[0]!), {
    client_id: clientId, grant_type: "refresh_token", refresh_token: previous.refreshToken, scope,
  });
  reply = tokens;
  assert.equal((await dropbox.refresh(renewed)).refreshToken, tokens.refresh_token);
  for (const changed of [{ scope: "account_info.read" }, { scope: scope + " team_data.member" }]) {
    reply = { ...renewal, ...changed };
    await assert.rejects(dropbox.refresh(previous), signInAgain);
  }
  for (const fields of [
    { account_id: "dbid:fixture-other" }, { token_type: "other" }, { expires_in: 0 }, { access_token: "old-refresh" }, { access_token: undefined },
  ]) {
    reply = { ...renewal, ...fields };
    await assert.rejects(dropbox.refresh(previous), notReached);
  }
  redirect = true;
  await assert.rejects(dropbox.refresh(previous), notReached);
  const count = forms.length;
  await assert.rejects(dropbox.refresh({ ...previous, clientId: "fixturedropbox2" }), signInAgain);
  assert.equal(forms.length, count, "a token issued to another app is never sent");
});

test("only a Dropbox sign-in that ended asks the person to connect again", async t => {
  let answer: () => Response | Promise<Response>;
  const dropbox = setup(t, async () => answer());
  const previous = { clientId, accountId, expiresAt: Date.now(), accessToken: "old-access", refreshToken: "old-refresh", root: "3235641", home: "3235642" };
  for (const failed of failedRenewals) {
    answer = failed;
    await assert.rejects(dropbox.refresh(previous), notReached);
  }
  answer = () => Response.json({ error: "invalid_grant", error_description: "fixture-private" }, { status: 400 });
  await assert.rejects(dropbox.refresh(previous), signInAgain);
});

test("a phone finishes by pasting the code, and only a code Dropbox accepts ends the wait", async t => {
  const forms: URLSearchParams[] = [];
  const dropbox = setup(t, async (url, init) => {
    if (url === identityUrl) return Response.json(identity);
    forms.push(new URLSearchParams(String(init?.body)));
    // Dropbox answers 400 for a mistyped, used or expired code.
    return forms.at(-1)?.get("code") === "fixture-code" ? Response.json(tokens) : Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  const elsewhere = async () => {
    let auth!: URL;
    const attempt = dropbox.begin({ alias: "Phone", remote: true }, event => { auth = new URL(String(asRecord(event)?.url)); }, AbortSignal.timeout(5000));
    return { attempt, auth };
  };
  const { attempt, auth } = await elsewhere();
  assert.equal(auth.origin + auth.pathname, "https://www.dropbox.com/oauth2/authorize");
  assert.deepEqual([...auth.searchParams.keys()].sort(), ["client_id", "code_challenge", "code_challenge_method", "force_reapprove", "response_type", "scope", "token_access_type"]);
  for (const text of [undefined, "", "short", "fixture code", "fixture-code&grant_type=x", "https://www.dropbox.com/?code=fixture-code", "x".repeat(513)]) {
    assert.equal(await dropbox.enterCode(text), false);
  }
  assert.equal(forms.length, 0, "text that can't be a code is never sent");
  assert.equal(await dropbox.enterCode("fixture-other"), false);
  assert.equal(await dropbox.enterCode(" fixture-code\n"), true);
  const { id } = await attempt;
  const form = forms[1]!;
  assert.deepEqual([...form.keys()].sort(), ["client_id", "code", "code_verifier", "grant_type"]);
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));
  assert.equal(dropbox.take(id).alias, "Phone");
  assert.equal(await dropbox.enterCode("fixture-code"), false);

  const cancelled = await elsewhere();
  dropbox.cancel();
  await assert.rejects(cancelled.attempt, /Could not connect Dropbox/);
  assert.equal(await dropbox.enterCode("fixture-code"), false);
  assert.equal(forms.length, 2);
  // On the computer running the app, Dropbox returns the code itself.
  const host = await begin(dropbox);
  assert.equal(await dropbox.enterCode("fixture-code"), false);
  dropbox.cancel();
  await assert.rejects(host.attempt);
});

test("a failure other than a refused code ends a phone sign-in without repeating it", async t => {
  const dropbox = setup(t, async () => new Response("fixture-secret", { status: 500 }));
  const attempt = dropbox.begin({ remote: true }, () => {}, AbortSignal.timeout(5000));
  const ended = assert.rejects(attempt, error => error instanceof Error && error.message.startsWith("Could not connect Dropbox") && !error.message.includes("fixture"));
  assert.equal(await dropbox.enterCode("fixture-code"), true);
  await ended;
});

test("cancellation closes the listener and invalidates a staged Dropbox connection", async t => {
  const dropbox = setup(t, async url => Response.json(url === tokenUrl ? tokens : identity));
  const first = await begin(dropbox);
  dropbox.cancel();
  await assert.rejects(first.attempt);
  await assert.rejects(complete(first.callback));
  const controller = new AbortController();
  const second = await begin(dropbox, controller);
  await complete(second.callback);
  const { id } = await second.attempt;
  controller.abort();
  assert.throws(() => dropbox.take(id));
});

type Row = { id: string; app: string; alias?: string; email: string; connectedAt: number; dropbox: DropboxTokens };

function vaultSetup(t: TestContext) {
  configure(t);
  const harness = startTestBroker({ providerFetch: async url => Response.json(url === tokenUrl ? tokens : identity) });
  const { vault, client } = harness;
  t.after(async () => {
    try { await client.call("direct.clearAll"); }
    finally { harness.close(); }
  });
  const read = () => vault.readBlob<Row[]>(DIRECT_VAULT_KEY) ?? [];
  const list = () => client.call<Row[]>("direct.listAccounts", { app: "dropbox" });
  // Only the output of the separately tested exchange can activate an account.
  const activate = async (version: string, account = accountId, email = "work@example.test") => {
    const take = t.mock.method(Dropbox.prototype, "take", () => ({ email, dropbox: issued(version, account) }));
    // Mocking twice without restoring would leave the first one in place for later tests.
    try { return await client.call<Row>("direct.dropboxActivate", { id: version }); }
    finally { take.mock.restore(); }
  };
  const expire = () => {
    const rows = read();
    for (const row of rows) row.dropbox.expiresAt = Date.now();
    vault.writeBlob(DIRECT_VAULT_KEY, rows);
  };
  // The broker keeps this private: no request from the runtime can return a token.
  const accounts = new DirectAccounts(vault, "unused", async () => assert.fail("unexpected calendar request"));
  return { client, vault, read, list, activate, expire, accounts };
}

function issued(version: string, account = accountId): DropboxTokens {
  return { clientId, accountId: account, expiresAt: Date.now() + 14_400_000, accessToken: "access-" + version, refreshToken: "refresh-" + version, root: "3235641", home: "3235642" };
}

test("a completed sign-in is stored in the vault and returns only the account's public details", async t => {
  const { client, read, list } = vaultSetup(t);
  assert.deepEqual(await client.call("direct.dropboxAvailable"), { available: true });
  const { callback, attempt } = await open(emit => client.call("direct.dropboxBegin", { alias: "Work" }, { onEvent: emit }));
  await complete(callback);
  const row = await client.call<Row>("direct.dropboxActivate", await attempt);
  assert.equal(row.email, "work@example.test");
  assert.equal(row.alias, "Work");
  assert.equal(read()[0]?.dropbox.refreshToken, tokens.refresh_token);
  assert.deepEqual(await list(), [row]);
  assert.doesNotMatch(JSON.stringify(row), /fixture-access|fixture-refresh|Token|clientId|dbid/);
  assert.deepEqual(await client.call("direct.listAccounts"), [row]);
  assert.deepEqual([read()[0]?.dropbox.root, read()[0]?.dropbox.home], ["3235641", "3235642"]);
  // Only Dropbox's own page can add an account.
  await assert.rejects(client.call("direct.upsertAccount", { app: "dropbox", email: row.email, password: "fixture" }), /Sign in to Dropbox/);
});

test("reconnecting matches the Dropbox account ID, so a changed email replaces and another account adds", async t => {
  const { client, activate, read, list } = vaultSetup(t);
  const first = await activate("initial");
  await client.call("direct.setAlias", { app: "dropbox", accountId: first.id, alias: "Home" });
  const renamed = await activate("renamed", accountId, "new@example.test");
  assert.equal(renamed.id, first.id);
  assert.equal(renamed.alias, "Home");
  assert.ok(renamed.connectedAt > first.connectedAt);
  // A second Dropbox account can now use the address the first one gave up.
  const other = await activate("other", "dbid:fixture-account_2", "work@example.test");
  assert.notEqual(other.id, first.id);
  assert.deepEqual(read().map(row => row.dropbox.refreshToken), ["refresh-renamed", "refresh-other"]);
  await client.call("direct.removeAccount", { app: "dropbox", accountId: first.id });
  assert.deepEqual((await list()).map(row => row.id), [other.id]);
  await client.call("direct.removeAll", { app: "dropbox" });
  assert.deepEqual(read(), []);
});

test("an expiring token renews once across concurrent requests and is saved", async t => {
  const { activate, read, expire, accounts } = vaultSetup(t);
  const row = await activate("initial");
  const signal = AbortSignal.timeout(5000);
  const access = (connectedAt = row.connectedAt) => accounts.dropboxAccess({ accountId: row.id, connectedAt }, signal);
  assert.deepEqual(await access(), { token: "access-initial", root: "3235641", home: "3235642" });
  await assert.rejects(access(row.connectedAt - 1), /changed/);
  expire();
  const refresh = t.mock.method(Dropbox.prototype, "refresh", async (old: DropboxTokens) => {
    assert.equal(old.refreshToken, "refresh-initial");
    return { ...issued("renewed"), refreshToken: old.refreshToken };
  });
  assert.deepEqual((await Promise.all([access(), access()])).map(result => result.token), ["access-renewed", "access-renewed"]);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(read()[0]?.dropbox.accessToken, "access-renewed");
  assert.equal(read()[0]?.connectedAt, row.connectedAt);
});

for (const operation of ["disconnect", "replace"]) {
  test("Dropbox renewal cannot restore credentials after " + operation, { timeout: 10_000 }, async t => {
    const { client, activate, read, expire, accounts } = vaultSetup(t);
    const row = await activate("initial");
    expire();
    let enter!: () => void;
    const started = new Promise<void>(resolve => { enter = resolve; });
    let finish!: () => void;
    const resume = new Promise<void>(resolve => { finish = resolve; });
    t.mock.method(Dropbox.prototype, "refresh", async () => {
      enter();
      await resume;
      return issued("discarded");
    });
    const inFlight = assert.rejects(accounts.dropboxAccess({ accountId: row.id, connectedAt: row.connectedAt }, AbortSignal.timeout(5000)), /changed/);
    await started;
    if (operation === "disconnect") await client.call("direct.removeAccount", { app: "dropbox", accountId: row.id });
    else await activate("replacement");
    finish();
    await inFlight;
    assert.deepEqual(read().map(saved => saved.dropbox.refreshToken), operation === "disconnect" ? [] : ["refresh-replacement"]);
  });
}

const route = "/api/connections/dropbox";
const tailscale = { httpsPort: 8443, proxySecret: "ab".repeat(32), hostname: "my-mac.tail1234.ts.net" };
async function browser(t: TestContext) {
  configure(t);
  resetUser(LOCAL_USER);
  const harness = startTestBroker({ lanProxyConfig: () => tailscale, providerFetch: async (url, init) => {
    if (url !== tokenUrl) return Response.json(identity);
    return new URLSearchParams(String(init?.body)).get("code") === "fixture-code" ? Response.json(tokens) : Response.json({}, { status: 400 });
  } });
  t.after(() => { dropboxRoutes.cancel(); harness.close(); });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  const pair = () => pairTestBrowser(app, "http://localhost:" + PORT, harness.broker.mintPairingToken());
  const post = (from: PairedTestBrowser, path: string, body: object) =>
    from.request(route + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  /** The broker's Tailscale listener adds these headers to every request it forwards. */
  const pairPhone = () => {
    const host = tailscale.hostname + ":" + tailscale.httpsPort;
    configureLanHttpsProxy(tailscale);
    t.after(() => configureLanHttpsProxy(null));
    const proxy = new Hono();
    proxy.all("*", c => {
      const headers = new Headers(c.req.raw.headers);
      headers.set("x-unswitch-proxy-auth", tailscale.proxySecret);
      headers.set("x-unswitch-https-host", host);
      return app.fetch(new Request(c.req.raw, { headers }));
    });
    return pairTestBrowser(proxy, "https://" + host, harness.broker.mintPairingToken());
  };
  return { ...harness, pair, pairPhone, post, owner: await pair() };
}

/** Polls like the Connections page until the sign-in ends. */
async function outcome(t: TestContext, from: PairedTestBrowser, attempt: string) {
  for (;;) {
    const result: { status: string; connection?: Connection } = await (await from.request(attempt)).json();
    if (result.status !== "waiting") return result;
    await pause(10, undefined, { signal: t.signal });
  }
}

test("the Connections page signs in to Dropbox from the browser that started it", { timeout: 15000 }, async t => {
  const { client, owner, pair, post } = await browser(t);
  const other = await pair();
  assert.deepEqual(await (await owner.request(route + "/sign-in")).json(), { available: true });
  for (const invalid of [{ email: "work@example.test" }, { alias: 3 }, { dropbox: tokens }, { password: "fixture" }]) {
    assert.equal((await post(owner, "/sign-in", invalid)).status, 400);
  }
  const outside = await connectionRoutes.request("/connections/dropbox/sign-in", {
    method: "POST", headers: { host: "remote.example.test", "content-type": "application/json" }, body: "{}",
  });
  assert.equal(outside.status, 403);
  // Dropbox has no password form.
  assert.notEqual((await post(owner, "/connect", { email: "work@example.test", password: "fixture" })).status, 200);
  assert.deepEqual(await client.call("direct.listAccounts"), []);

  const start = async () => {
    const response = await post(owner, "/sign-in", { alias: "Work" });
    assert.equal(response.status, 200);
    const { id, url } = await response.json() as { id: string; url: string };
    const auth = new URL(url);
    assert.equal(auth.origin, "https://www.dropbox.com");
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({ state: auth.searchParams.get("state")!, code: "fixture-code" }).toString();
    return { attempt: route + "/sign-in/" + id, callback };
  };
  const { attempt, callback } = await start();
  assert.deepEqual(await (await other.request(attempt)).json(), { status: "error" });
  assert.deepEqual(await (await owner.request(attempt)).json(), { status: "waiting" });
  await complete(callback);
  const result = await outcome(t, owner, attempt);
  assert.equal(result.status, "done");
  assert.deepEqual([result.connection?.state, result.connection?.access, result.connection?.readPolicy], ["ready", "ask", "chat"]);
  assert.deepEqual(result.connection?.accounts?.map(a => [a.alias, a.label]), [["Work", "work@example.test"]]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-(access|refresh|code)|dbid|3235641/);
  const again = await start();
  assert.equal((await post(owner, "/disconnect", {})).status, 200);
  assert.deepEqual(await (await owner.request(again.attempt)).json(), { status: "error" });
  assert.deepEqual(await client.call("direct.listAccounts"), []);
  assert.equal(user(LOCAL_USER).connections.find(c => c.app === "dropbox")?.access, "ask", "the next account starts by asking");
});

test("a paired phone signs in to Dropbox over Tailscale by pasting the code", { timeout: 15000 }, async t => {
  const { client, owner, pairPhone, post } = await browser(t);
  // A phone sign-in never listens on this computer, so busy ports don't matter.
  for (const port of ports) await occupy(t, port);
  const phone = await pairPhone();
  assert.deepEqual(await (await phone.request(route + "/sign-in")).json(), { available: true });
  const started = await post(phone, "/sign-in", { alias: "Phone" });
  assert.equal(started.status, 200);
  const { id, url } = await started.json() as { id: string; url: string };
  assert.doesNotMatch(url, /redirect_uri|tail1234/);
  const enter = async (from: PairedTestBrowser, code: unknown) => {
    const response = await post(from, `/sign-in/${id}/code`, { code });
    return [response.status, (await response.json() as { accepted?: boolean }).accepted];
  };
  assert.deepEqual(await enter(owner, "fixture-code"), [409, undefined], "only the browser that started it can finish it");
  assert.deepEqual(await enter(phone, { code: "fixture-code" }), [200, false]);
  assert.deepEqual(await enter(phone, "fixture-other"), [200, false]);
  assert.deepEqual(await (await phone.request(route + "/sign-in/" + id)).json(), { status: "waiting" });
  assert.deepEqual(await enter(phone, "fixture-code"), [200, true]);
  const result = await outcome(t, phone, route + "/sign-in/" + id);
  assert.deepEqual([result.status, result.connection?.accounts?.map(a => a.alias)], ["done", ["Phone"]]);
  assert.equal((await client.call<unknown[]>("direct.listAccounts")).length, 1);
});

test("the Connections page names busy ports, and hides sign-in without an app key", async t => {
  const { owner, post } = await browser(t);
  for (const port of ports) await occupy(t, port);
  const busy = await post(owner, "/sign-in", {});
  assert.equal(busy.status, 400);
  assert.deepEqual(await busy.json(), { error: "Could not start Dropbox sign-in.", code: "ports-busy" });
  delete process.env.UNSWITCH_DROPBOX_CLIENT_ID;
  assert.deepEqual(await (await owner.request(route + "/sign-in")).json(), { available: false });
  assert.deepEqual(await (await post(owner, "/sign-in", {})).json(), { error: "Could not start Dropbox sign-in." });
});
