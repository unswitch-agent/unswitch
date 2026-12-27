import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { inferMailProvider, resolveDirectServers } from "../shared/direct-servers.ts";
import { withProviderDispatch } from "../server/broker/client.ts";
import { DirectAccounts } from "../server/broker/direct-accounts.ts";
import type { MailTransportAccount } from "../server/broker/direct-mail-transport.ts";
import { MicrosoftMail, type MailTokens } from "../server/broker/microsoft-mail.ts";
import { normalizeImapError } from "../server/connectors/direct/mail-rules.ts";
import { serverSettings } from "../server/connectors/direct/server-settings.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { COOKIE_NAME, PORT } from "../server/security/gate.ts";
import { DIRECT_VAULT_KEY } from "../server/store/credentials.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { failedRenewals } from "./helpers/failed-renewals.ts";

const base = "/connections/imap-mail";
const ms = base + "/microsoft";
const headers = { cookie: "", host: "localhost:" + PORT, "content-type": "application/json" };
const request = (url: string, method = "GET", payload?: object) =>
  connectionRoutes.request(url, { method, headers, body: payload && JSON.stringify(payload) });
const account = { email: "work@example.test", alias: "Job", mailProvider: "microsoft365" };
const gmail = { email: "home@example.test", alias: "Home", mailProvider: "gmail", password: "abcd efgh ijkl mnop" };

function setup(t: TestContext, providerFetch?: typeof fetch) {
  const previous = process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID;
  delete process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID;
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ providerFetch });
  t.after(() => {
    headers.cookie = "";
    broker.close();
    if (previous === undefined) delete process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID;
    else process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID = previous;
  });
  return broker;
}

test("presets use exact domains, bind both servers and reject Microsoft passwords and unsafe overrides", () => {
  for (const [provider, domains] of [
    ["gmail", ["gmail.com", "googlemail.com"]],
    ["outlook", ["live.com", "msn.com", "hotmail.com", "outlook.com"]],
    ["microsoft365", ["example.test.onmicrosoft.com"]],
  ] as const) {
    for (const domain of domains) assert.equal(inferMailProvider("fixture@" + domain.toUpperCase()), provider);
  }
  assert.equal(inferMailProvider("fixture@gmail.com.example.test"), "custom");
  assert.equal(inferMailProvider("fixture@example.test"), "custom");
  assert.equal(serverSettings("imap-mail", gmail).password, "abcdefghijklmnop");
  assert.throws(() => serverSettings("imap-mail", { ...gmail, password: "short" }), /16-character/);
  assert.throws(() => serverSettings("imap-mail", { ...account, password: "fixture" }), /Microsoft sign-in/);
  assert.throws(() => serverSettings("imap-mail", { ...gmail, smtpHost: "wrong.example.test" }), /provider/);
  assert.throws(() => resolveDirectServers({ email: "fixture@" + "gmail.com", mailProvider: "custom" }), /matches/);
});

test("direct setup keeps separate Gmail accounts and drops secrets from responses and state", async t => {
  const broker = setup(t);
  const checked: MailTransportAccount[] = [];
  t.mock.method(DirectAccounts.prototype, "verifyTransport", async (candidate: MailTransportAccount) => {
    checked.push(candidate);
    return { ok: true };
  });
  for (const entry of [gmail, { ...gmail, email: "other@example.test", alias: "Other" }]) {
    const res = await request(base + "/connect", "POST", entry);
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), /password|abcd|refreshToken/);
  }
  assert.equal(checked.length, 2);
  assert.equal(checked[0]?.imapHost, "imap.gmail.com");
  assert.equal(checked[0]?.smtpPort, 465);
  assert.equal(checked[0]?.password, "abcdefghijklmnop");
  const conn = user(LOCAL_USER).connections.find(c => c.app === "imap-mail");
  assert.deepEqual(conn?.accounts?.map(a => a.alias), ["Home", "Other"]);
  assert.equal(conn?.readPolicy, "chat");
  assert.doesNotMatch(JSON.stringify(conn), /password|abcdefghijklmnop/);
  assert.equal((await request(base + "/connect", "POST", { ...gmail, smtpPort: null })).status, 400);
  assert.equal((await request(base + "/connect", "POST", { ...account, password: "fixture" })).status, 400);
  assert.equal(checked.length, 2);
  await broker.client.call("direct.clearAll");
});

test("the broker protects custom servers and webmail as soon as a direct account is stored", async t => {
  const { client } = setup(t);
  await client.call("web.initialize", { apps: [] });
  await client.call("direct.upsertAccount", { app: "imap-mail", ...gmail });
  await client.call("direct.upsertAccount", { app: "imap-mail", email: "user@example.test", password: "fixture",
    imapHost: "in.example.test", smtpHost: "out.example.test" });
  await client.call("direct.upsertAccount", { app: "caldav-calendar", email: "user@example.test", password: "fixture",
    caldavUrl: "https://dav.example.test/cal/" });
  for (const host of ["in.example.test", "out.example.test", "mail.google.com", "dav.example.test"]) {
    await assert.rejects(client.call("web.stage", { operation: "web_fetch", chat: "private",
      request: { url: "https://" + host + "/" } }), /connector for this destination/);
  }
  await client.call("direct.clearAll");
});

test("Microsoft sign-in is publisher-configured, host-only and cancellable without saving credentials", async t => {
  const broker = setup(t);
  assert.deepEqual(await (await request(ms)).json(), { available: false });
  assert.equal((await request(ms, "POST", account)).status, 400);
  process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID = randomUUID();
  assert.deepEqual(await (await request(ms)).json(), { available: true });
  const outside = await connectionRoutes.request(ms, { method: "POST", headers: { ...headers, host: "outside.example.test" }, body: JSON.stringify(account) });
  assert.equal(outside.status, 403);
  assert.equal((await request(ms, "POST", { ...account, password: "fixture" })).status, 400);
  const opened = await request(ms, "POST", { ...account, mailProvider: "outlook" });
  const { id, url } = await opened.json();
  assert.equal(new URL(url).pathname, "/consumers/oauth2/v2.0/authorize");
  assert.deepEqual(await (await request(ms + "/" + id)).json(), { status: "waiting" });
  assert.equal((await request(ms + "/" + id, "DELETE")).status, 200);
  assert.deepEqual(await (await request(ms + "/" + id)).json(), { status: "error" });
  assert.deepEqual(await broker.client.call("direct.listAccounts"), []);
});

test("Microsoft mail rejects excessive scopes and discards a sign-in after browser revocation", { timeout: 15000 }, async t => {
  const scopes = "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send";
  let scope = scopes + " Mail.ReadWrite";
  const broker = setup(t, async () => Response.json({ scope, token_type: "Bearer",
    access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600 }));
  const { rawToken } = await broker.client.call<{ rawToken: string }>("sessions.exchangePairingToken", {
    key: broker.broker.mintPairingToken(), label: "Fixture", origin: "http://" + headers.host,
  });
  headers.cookie = COOKIE_NAME + "=" + rawToken;
  process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID = randomUUID();
  const verify = t.mock.method(DirectAccounts.prototype, "verifyTransport", async () => ({ ok: true }));
  for (const revoked of [false, true]) {
    const { id, url } = await (await request(ms, "POST", account)).json();
    const auth = new URL(url);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", auth.searchParams.get("state")!);
    callback.searchParams.set("code", "fixture-code");
    if (revoked) {
      scope = scopes;
      await broker.client.call("sessions.revokeCurrent", { cookieToken: rawToken });
    }
    const reply = await fetch(callback, { signal: AbortSignal.timeout(5000) });
    await reply.text();
    for (let i = 0; i < 100 && (await (await request(ms + "/" + id)).json()).status === "waiting"; i++) await pause(20);
    assert.equal((await (await request(ms + "/" + id)).json()).status, "error");
    assert.equal(verify.mock.callCount(), revoked ? 1 : 0);
    assert.deepEqual(await broker.client.call("direct.listAccounts"), []);
  }
});

test("Microsoft mail uses PKCE, verifies before saving and rotates tokens only inside the broker", { timeout: 15000 }, async t => {
  const clientId = randomUUID();
  const forms: URLSearchParams[] = [];
  const broker = setup(t, async (url, init) => {
    assert.equal(String(url), "https://login.microsoftonline.com/organizations/oauth2/v2.0/token");
    const form = new URLSearchParams(String(init?.body));
    forms.push(form);
    return Response.json({ scope: "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
      token_type: "Bearer", access_token: "fixture-access-" + forms.length, refresh_token: "fixture-refresh-" + forms.length, expires_in: 3600 });
  });
  const { rawToken } = await broker.client.call<{ rawToken: string }>("sessions.exchangePairingToken", {
    key: broker.broker.mintPairingToken(), label: "Fixture", origin: "http://" + headers.host,
  });
  headers.cookie = COOKIE_NAME + "=" + rawToken;
  process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID = clientId;
  const checked: MailTransportAccount[] = [];
  t.mock.method(DirectAccounts.prototype, "verifyTransport", async (candidate: MailTransportAccount) => {
    checked.push(candidate);
    return { ok: true };
  });
  const opened = await request(ms, "POST", account);
  assert.equal(opened.status, 200);
  const { id, url } = await opened.json();
  const auth = new URL(url);
  assert.equal(auth.origin, "https://login.microsoftonline.com");
  assert.equal(auth.pathname, "/organizations/oauth2/v2.0/authorize");
  assert.equal(auth.searchParams.get("client_id"), clientId);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.equal(auth.searchParams.get("scope"), "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send");
  assert.deepEqual(await broker.client.call("direct.listAccounts"), []);
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  assert.equal(callback.hostname, "localhost");
  assert.equal(callback.pathname, "/microsoft/mail");
  callback.searchParams.set("state", auth.searchParams.get("state")!);
  callback.searchParams.set("code", "fixture-code");
  const response = await fetch(callback, { signal: AbortSignal.timeout(5000) });
  await response.text();
  assert.equal(response.status, 200);
  for (let i = 0; i < 100; i++) {
    const poll = await (await request(ms + "/" + id)).json();
    if (poll.status === "waiting") { await pause(20); continue; }
    assert.equal(poll.status, "done");
    assert.doesNotMatch(JSON.stringify(poll), /fixture-access|fixture-refresh|password/);
    break;
  }
  assert.equal(checked.length, 1);
  assert.equal(checked[0]?.accessToken, "fixture-access-1");
  assert.equal(checked[0]?.smtpHost, "smtp.office365.com");
  assert.doesNotMatch(JSON.stringify(checked), /fixture-refresh/);
  assert.equal(forms[0]?.get("code"), "fixture-code");
  assert.equal(forms[0]?.get("redirect_uri"), auth.searchParams.get("redirect_uri"));
  assert.equal(createHash("sha256").update(forms[0]!.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));
  assert.equal((await (await request(ms + "/" + id)).json()).status, "done");
  const read = () => broker.vault.readBlob<Array<{ id: string; connectedAt: number; microsoft: MailTokens }>>(DIRECT_VAULT_KEY)!;
  const stored = read();
  assert.equal(stored.length, 1);
  const saved = stored[0]!;
  assert.equal(saved.microsoft.refreshToken, "fixture-refresh-1");
  saved.microsoft.expiresAt = Date.now();
  broker.vault.writeBlob(DIRECT_VAULT_KEY, stored);
  // Two concurrent reads exercise token rotation. Invalid bodies stop both before any IMAP connection.
  const op = () => withProviderDispatch(() => {}, undefined, () => broker.client.call("direct.mailOp", {
    app: "imap-mail", op: "listFolders", accountId: saved.id, connectedAt: saved.connectedAt, args: { body: {} },
  }), () => "read");
  await Promise.all([assert.rejects(op(), /body must be text/), assert.rejects(op(), /body must be text/)]);
  assert.equal(forms.length, 2);
  assert.equal(forms[1]?.get("grant_type"), "refresh_token");
  assert.equal(forms[1]?.get("refresh_token"), "fixture-refresh-1");
  assert.equal(read()[0]?.microsoft.refreshToken, "fixture-refresh-2");
  assert.doesNotMatch(JSON.stringify(await broker.client.call("direct.listAccounts")), /fixture-access|fixture-refresh/);
  assert.equal((await request(base + "/disconnect", "POST")).status, 200);
  assert.deepEqual(await broker.client.call("direct.listAccounts"), []);
});

test("only a Microsoft sign-in that ended asks the person to connect again, and the page is told which it was", async t => {
  const clientId = randomUUID();
  let answer: () => Response | Promise<Response>;
  setup(t);
  process.env.UNSWITCH_MICROSOFT_MAIL_CLIENT_ID = clientId;
  const microsoft = new MicrosoftMail("unused", async () => answer());
  const previous = { clientId, expiresAt: Date.now(), accessToken: "old-access", refreshToken: "old-refresh" };
  const renew = async (tokens = previous) => {
    const error = await microsoft.refresh("outlook", tokens).then(() => assert.fail("The renewal went through."), (reason: unknown) => reason);
    // Mail errors are worded again on the way to the page. This one has to survive that.
    return normalizeImapError(error).message;
  };
  const again = "Could not renew Microsoft mail access. Reconnect the account in Connections.";
  for (const failed of failedRenewals) {
    answer = failed;
    assert.equal(await renew(), "Could not reach Microsoft mail. Check your internet connection and try again.");
  }
  for (const error of ["invalid_grant", "interaction_required", "consent_required"]) {
    answer = () => Response.json({ error, error_description: "fixture-private", error_codes: [700082] }, { status: 400 });
    assert.equal(await renew(), again);
  }
  answer = () => Response.json({ scope: "https://outlook.office.com/IMAP.AccessAsUser.All", token_type: "Bearer",
    access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600 });
  assert.equal(await renew(), again);
  answer = () => assert.fail("a token issued to another app is never sent");
  assert.equal(await renew({ ...previous, clientId: randomUUID() }), again);
});
