import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GoogleCalendar } from "../server/broker/google-calendar.ts";
import { asRecord } from "../shared/record.ts";
import { failedRenewals } from "./helpers/failed-renewals.ts";

const clientId = "123-fixture.apps.googleusercontent.com";
const account = { email: "work@example.test", alias: "Work" };
const signInAgain = { message: "Could not renew Google Calendar access. Reconnect the account in Connections." };
const notReached = { message: "Could not reach Google Calendar. Check your internet connection and try again." };
const tokenUrl = "https://oauth2.googleapis.com/token";
const identityUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const identity = { sub: "fixture-user", email: "WORK@example.test", email_verified: true };
const tokens = {
  scope: "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.email openid",
  token_type: "Bearer", access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600,
};

function setup(t: TestContext, send: typeof fetch) {
  const vars = { UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID: clientId, UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET: "fixture-client" };
  for (const [name, value] of Object.entries(vars)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const google = new GoogleCalendar("unused", send);
  t.after(() => google.cancel());
  return google;
}

async function begin(google: GoogleCalendar, verify: Parameters<GoogleCalendar["begin"]>[3], controller = new AbortController()) {
  let ready!: (url: URL) => void;
  const opening = new Promise<URL>(resolve => { ready = resolve; });
  const attempt = google.begin(account, event => {
    const url = asRecord(event)?.url;
    assert.equal(typeof url, "string");
    ready(new URL(String(url)));
  }, controller.signal, verify);
  const auth = await Promise.race([opening, attempt.then(() => assert.fail("The consent URL was never emitted."))]);
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  assert.equal(callback.origin, "http://127.0.0.1:" + callback.port);
  assert.equal(callback.pathname, "/");
  callback.search = new URLSearchParams({ state: auth.searchParams.get("state")!, code: "fixture-code", iss: "https://accounts.google.com" }).toString();
  return { attempt, auth, callback };
}

async function complete(callback: URL, expected = 200) {
  const response = await fetch(callback, { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, expected);
  assert.doesNotMatch(await response.text(), /fixture|example\.test/);
}

test("Google Calendar rejects unregistered clients and credential or destination overrides before launching sign-in", async t => {
  const google = setup(t, async () => assert.fail("unexpected network request"));
  const start = (params: Record<string, unknown>) => google.begin(params, () => assert.fail("unexpected consent"),
    AbortSignal.timeout(3000), async () => assert.fail("unexpected verification"));
  assert.ok(google.available());
  for (const params of [
    { ...account, password: "fixture" }, { ...account, caldavUrl: "https://other.example.test/" },
    { ...account, google: tokens }, { ...account, alias: {} }, { email: "user/other@example.test" },
  ]) await assert.rejects(start(params));
  process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID = clientId + ".example.test";
  assert.ok(!google.available());
  process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID = clientId;
  delete process.env.UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET;
  assert.ok(!google.available());
  await assert.rejects(start(account));
});

test("Google Calendar checks the PKCE exchange and verified identity before staging a single-use connection", async t => {
  const forms: URLSearchParams[] = [];
  const requests: string[] = [];
  const google = setup(t, async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.redirect, "error");
    if (url === tokenUrl) {
      assert.equal(init.method, "POST");
      forms.push(new URLSearchParams(String(init.body)));
      return Response.json(tokens);
    }
    assert.equal(url, identityUrl);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-access");
    return Response.json(identity);
  });
  const { auth, callback, attempt } = await begin(google, async (email, access) => {
    assert.equal(email, account.email);
    assert.equal(access, tokens.access_token);
    requests.push("verify");
  });
  assert.equal(auth.origin + auth.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.doesNotMatch(auth.href, /example\.test|fixture-client|refresh_token|client_secret/i);
  for (const [key, value] of Object.entries({
    client_id: clientId, code_challenge_method: "S256", access_type: "offline", response_type: "code",
    prompt: "consent select_account", scope: "openid email https://www.googleapis.com/auth/calendar",
  })) assert.equal(auth.searchParams.get(key), value);
  const wrong = new URL(callback);
  wrong.searchParams.set("state", "other");
  await complete(wrong, 400);
  assert.deepEqual(requests, []);
  await complete(callback);
  const result = await attempt;
  assert.deepEqual(Object.keys(result), ["id"]);
  assert.deepEqual(requests, [tokenUrl, identityUrl, "verify"]);
  const form = forms[0]!;
  assert.equal(form.get("client_id"), clientId);
  assert.equal(form.get("client_secret"), "fixture-client");
  assert.equal(form.get("code"), "fixture-code");
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("redirect_uri"), auth.searchParams.get("redirect_uri"));
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));
  assert.throws(() => google.take("invalid"));
  const saved = google.take(result.id);
  assert.equal(saved.email, account.email);
  assert.equal(saved.alias, account.alias);
  assert.equal(saved.google.refreshToken, tokens.refresh_token);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-client|fixture-code/);
  assert.throws(() => google.take(result.id));
});

test("refuses forged issuers, denied consent, bad identities and failed calendar checks without returning private contents", async t => {
  let data: object = identity;
  let exchanges = 0, verified = 0;
  const google = setup(t, async url => {
    if (url === tokenUrl) { exchanges++; return Response.json(tokens); }
    return Response.json(data);
  });
  for (const mode of ["issuer", "denied", "wrong-account", "unverified", "bad-calendar"]) {
    const { callback, attempt } = await begin(google, async () => { verified++; throw new Error("fixture-private"); });
    if (mode === "issuer") callback.searchParams.set("iss", "https://accounts.google.com.example.test");
    if (mode === "denied") callback.searchParams.set("error", "fixture-denied");
    if (mode === "wrong-account") data = { ...identity, email: "other@example.test" };
    if (mode === "unverified") data = { ...identity, email_verified: false };
    if (mode === "bad-calendar") data = identity;
    await Promise.all([complete(callback), assert.rejects(attempt, { message: /^Could not verify Google Calendar\.[^@]*access\.$/ })]);
    if (mode === "issuer" || mode === "denied") assert.equal(exchanges, 0);
    assert.equal(verified, mode === "bad-calendar" ? 1 : 0);
  }
});

test("Google renewal retains or rotates the refresh token, rejects privilege changes and never follows redirects", async t => {
  let reply: Record<string, unknown> = { ...tokens, refresh_token: undefined };
  let redirect = false;
  const forms: URLSearchParams[] = [];
  const google = setup(t, async (url, init) => {
    assert.equal(url, tokenUrl);
    assert.equal(init?.redirect, "error");
    forms.push(new URLSearchParams(String(init.body)));
    return redirect ? Response.redirect("https://other.example.test/", 307) : Response.json(reply);
  });
  const previous = { clientId, expiresAt: Date.now(), accessToken: "old-access", refreshToken: "old-refresh" };
  const renewed = await google.refresh(previous);
  assert.equal(renewed.refreshToken, previous.refreshToken);
  assert.equal(forms[0]?.get("grant_type"), "refresh_token");
  assert.equal(forms[0]?.get("refresh_token"), previous.refreshToken);
  reply = tokens;
  assert.equal((await google.refresh(renewed)).refreshToken, tokens.refresh_token);
  for (const scope of ["openid email", tokens.scope + " extra"]) {
    reply = { ...tokens, scope };
    await assert.rejects(google.refresh(previous), signInAgain);
  }
  for (const fields of [
    { token_type: "other" }, { expires_in: 0 }, { access_token: "old-refresh" }, { access_token: tokens.refresh_token }, { access_token: "fixture-client" },
  ]) {
    reply = { ...tokens, ...fields };
    await assert.rejects(google.refresh(previous), notReached);
  }
  redirect = true;
  await assert.rejects(google.refresh(previous), notReached);
  const count = forms.length;
  await assert.rejects(google.refresh({ ...previous, clientId: "other" }), signInAgain);
  assert.equal(forms.length, count);
});

test("only a Google sign-in that ended asks the person to connect again", async t => {
  let answer: () => Response | Promise<Response>;
  const google = setup(t, async () => answer());
  const previous = { clientId, expiresAt: Date.now(), accessToken: "old-access", refreshToken: "old-refresh" };
  for (const failed of failedRenewals) {
    answer = failed;
    await assert.rejects(google.refresh(previous), notReached);
  }
  answer = () => Response.json({ error: "invalid_grant", error_description: "fixture-private" }, { status: 400 });
  await assert.rejects(google.refresh(previous), signInAgain);
});

test("cancellation closes the OAuth listener and invalidates a staged Google Calendar connection", async t => {
  const google = setup(t, async url => Response.json(url === tokenUrl ? tokens : identity));
  const verify = async () => {};
  const first = await begin(google, verify);
  google.cancel();
  await assert.rejects(first.attempt);
  const controller = new AbortController();
  const second = await begin(google, verify, controller);
  await complete(second.callback);
  const { id } = await second.attempt;
  controller.abort();
  assert.throws(() => google.take(id));
});
