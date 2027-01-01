import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { BrokerComposio } from "../server/broker/composio.ts";
import { startLanHttpsProxy } from "../server/broker/lan-https.ts";
import { COMPOSIO_RETURN_PATH, SignInReturn } from "../server/broker/sign-in-return.ts";
import { registerComposioConnector } from "../server/connectors/composio/index.ts";
import { answerSignIn, cancelSignIn, registerSignInFlow, signInState, startSignIn } from "../server/engine/signin.ts";
import { SIGN_IN_WAIT_MS } from "../shared/sign-in.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";

const host = "my-mac.tail1234.ts.net";
const json = (body: unknown, status = 200) => Response.json(body, { status });
const until = async (ready: () => unknown) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(ready(), "timed out");
};

/** A provider that registers any return address, then exchanges the code only for that same address. */
function provider() {
  const registered: string[] = [];
  const exchanged: Record<string, string>[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.includes("oauth-protected-resource")) {
      return json({ resource: "https://connect.composio.dev/mcp", authorization_servers: ["https://login.composio.dev"] });
    }
    if (pathname.includes("oauth-authorization-server") || pathname.includes("openid-configuration")) return json({
      issuer: "https://login.composio.dev", authorization_endpoint: "https://connect.composio.dev/oauth/authorize",
      token_endpoint: "https://login.composio.dev/oauth2/token", registration_endpoint: "https://login.composio.dev/oauth2/register",
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
    });
    if (pathname === "/oauth2/register") {
      const { redirect_uris } = await request.json() as { redirect_uris: string[] };
      registered.push(...redirect_uris);
      return json({ client_id: "client_fixture", redirect_uris, token_endpoint_auth_method: "none" }, 201);
    }
    if (pathname === "/oauth2/token") {
      exchanged.push(Object.fromEntries(new URLSearchParams(await request.text())));
      return json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600 });
    }
    return json({ error: "not_found" }, 404);
  };
  return { registered, exchanged, send };
}

async function remoteSetup(t: TestContext, tailscaleHttps = true) {
  const forwarded: string[] = [];
  const runtime = http.createServer((req, res) => { forwarded.push(req.url ?? ""); res.end("runtime"); });
  await new Promise<void>(resolve => runtime.listen(0, "127.0.0.1", resolve));
  t.after(() => runtime.close());
  const ca = createTestTlsCa();
  const leaf = issueTestDnsCert(ca, [host]);
  const signInReturn = new SignInReturn();
  const proxy = await startLanHttpsProxy({
    runtimePort: (runtime.address() as AddressInfo).port, httpsPort: 0, proxySecret: "ab".repeat(32), hostname: host,
    certPem: leaf.chainPem, keyPem: leaf.keyPem, bindAddresses: ["127.0.0.1"], signInReturn, allowLoopbackForTest: true,
  });
  t.after(() => proxy.close());
  const visit = (path: string, method = "GET") => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port: proxy.port, servername: host, ca: ca.caCertPem, method, path,
      headers: { host: `${host}:${proxy.port}` } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => { body += chunk; })
        .on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject).end();
  });
  const harness = startTestBroker();
  t.after(() => harness.close());
  const composio = provider();
  const service = new BrokerComposio(harness.vault, undefined, undefined,
    { activeOrigin: () => tailscaleHttps ? proxy.origin() : null, signInReturn }, composio.send);
  t.after(() => service.composioSignOut());
  return { ...composio, forwarded, origin: proxy.origin(), service, visit };
}

function begin(service: BrokerComposio, ask?: (prompt: unknown, signal: AbortSignal) => Promise<string>) {
  const events: { status?: string; url?: string }[] = [];
  const abort = new AbortController();
  const done = service.composioStartSignIn(event => events.push(event as typeof events[number]), abort.signal, ask);
  done.catch(() => undefined);
  const address = async () => {
    await until(() => events.some(event => event.url));
    return new URL(events.find(event => event.url)!.url!);
  };
  return { abort, address, done, events };
}
const never = (_prompt: unknown, signal: AbortSignal) => new Promise<string>((_resolve, reject) =>
  signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));

/** A sign-in that asks again never ends by itself. */
const soon = <T>(done: Promise<T>) => Promise.race([done, new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error("still waiting")), 2000).unref(); })]);

it("a Composio sign-in from a paired device returns to the Tailscale address and never reaches the runtime", async t => {
  const { exchanged, forwarded, origin, registered, service, visit } = await remoteSetup(t);
  const early = await visit(COMPOSIO_RETURN_PATH + "?code=early&state=unknown");
  assert.equal(early.status, 403);
  assert.match(early.body, /Sign-in did not finish/);

  const { address, done, events } = begin(service, never);
  const url = await address();
  const redirect = origin + COMPOSIO_RETURN_PATH;
  assert.equal(url.searchParams.get("redirect_uri"), redirect);
  assert.deepEqual(registered, [redirect]);
  const back = `${COMPOSIO_RETURN_PATH}?code=fixture-code&state=${url.searchParams.get("state")}`;

  // None of these may finish the sign-in, end it or be passed on.
  assert.equal((await visit(COMPOSIO_RETURN_PATH + "?code=stolen&state=guess")).status, 403);
  assert.equal((await visit(COMPOSIO_RETURN_PATH + "?error=access_denied")).status, 403);
  for (const state of ["constructor", "__proto__", "accept"]) {
    assert.equal((await visit(`${COMPOSIO_RETURN_PATH}?code=stolen&state=${state}`)).status, 403);
  }
  for (const [path, method] of [[back, "POST"], [back.replace("callback", "Callback"), "GET"], [back.replace("callback", "callback/x"), "GET"],
    ["/oauth/oura/callback?code=x&state=y", "GET"]]) {
    const refused = await visit(path!, method);
    assert.equal(refused.status, 403);
    assert.deepEqual(JSON.parse(refused.body), { error: "Not allowed." });
  }
  assert.equal(exchanged.length, 0);
  assert.deepEqual(events.map(event => event.status), ["waiting"]);

  const page = await visit(back);
  assert.equal(page.status, 200);
  assert.match(page.body, /Signed in to Composio/);
  assert.ok(!page.body.includes("fixture-code"));
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.deepEqual(await done, { ok: true });
  assert.equal(exchanged.length, 1);
  assert.equal(exchanged[0]!.code, "fixture-code");
  assert.equal(exchanged[0]!.redirect_uri, redirect);
  assert.ok(exchanged[0]!.code_verifier);
  assert.equal(service.composioStatus().signedIn, true);
  assert.equal((await visit(back)).status, 403, "a return address works once");
  assert.deepEqual(forwarded, []);
});

it("a pasted address finishes the sign-in, and one from elsewhere asks again", async t => {
  const { exchanged, origin, service, visit } = await remoteSetup(t);
  const prompts: unknown[] = [];
  let state = "";
  const { address, done } = begin(service, async prompt => {
    prompts.push(prompt);
    await until(() => state);
    return ["not an address", `${origin}${COMPOSIO_RETURN_PATH}?code=other&state=other`,
      ` ${origin}${COMPOSIO_RETURN_PATH}?code=pasted-code&state=${state} `][prompts.length - 1]!;
  });
  state = (await address()).searchParams.get("state")!;
  await done;
  assert.deepEqual(prompts, [{ rejected: false }, { rejected: true }, { rejected: true }]);
  assert.deepEqual(exchanged.map(form => form.code), ["pasted-code"]);
  assert.equal((await visit(`${COMPOSIO_RETURN_PATH}?code=late&state=${state}`)).status, 403);
});

it("without Tailscale HTTPS, the address a phone switched to https finishes the sign-in", async t => {
  const { exchanged, service } = await remoteSetup(t, false);
  const prompts: unknown[] = [];
  let answers: string[] = [];
  const { abort, address, done } = begin(service, async (prompt, signal) => {
    prompts.push(prompt);
    await until(() => answers.length);
    return answers[prompts.length - 1] ?? never(prompt, signal);
  });
  t.after(() => abort.abort());
  const url = await address(), state = url.searchParams.get("state")!;
  const redirect = new URL(url.searchParams.get("redirect_uri")!);
  assert.equal(redirect.origin, "http://127.0.0.1:" + redirect.port);
  const back = (base: string, query: Record<string, string>) => base + "?" + new URLSearchParams(query).toString();
  const secure = redirect.href.replace("http:", "https:");
  answers = [
    back(secure, { code: "other", state: "other" }), back(secure, { code: "stateless" }), back(secure, { state }), back(secure + "/x", { code: "path", state }),
    back(secure.replace(redirect.port, String(Number(redirect.port) - 1)), { code: "port", state }),
    back(secure.replace("127.0.0.1", "outside.example"), { code: "host", state }),
    back(secure, { error: "access_denied", state: "other" }),
    back(secure, { code: "pasted-code", state }),
  ];
  await soon(done);
  assert.deepEqual(prompts, answers.map((_, index) => ({ rejected: index > 0 })));
  assert.deepEqual(exchanged.map(form => [form.code, form.redirect_uri]), [["pasted-code", redirect.href]]);
  assert.equal(service.composioStatus().signedIn, true);
});

it("pasting the address of a refused sign-in ends it instead of asking again", async t => {
  const { exchanged, origin, service } = await remoteSetup(t);
  const prompts: unknown[] = [];
  let state = "";
  const { abort, address, done } = begin(service, async (prompt, signal) => {
    prompts.push(prompt);
    await until(() => state);
    return prompts.length > 1 ? never(prompt, signal) : `${origin}${COMPOSIO_RETURN_PATH}?error=access_denied&state=${state}`;
  });
  t.after(() => abort.abort());
  state = (await address()).searchParams.get("state")!;
  await assert.rejects(soon(done), /access_denied/);
  assert.equal(prompts.length, 1);
  assert.equal(exchanged.length, 0);
  assert.equal(service.composioStatus().signedIn, false);
});

it("a denied or cancelled remote sign-in ends, and this computer still returns to loopback without a question", async t => {
  const { registered, service, visit } = await remoteSetup(t);
  const denied = begin(service, never);
  const state = (await denied.address()).searchParams.get("state");
  const page = await visit(`${COMPOSIO_RETURN_PATH}?error=access_denied&state=${state}`);
  assert.match(page.body, /Sign-in did not finish/);
  await assert.rejects(denied.done);

  const cancelled = begin(service, never);
  const old = (await cancelled.address()).searchParams.get("state");
  cancelled.abort.abort();
  await assert.rejects(cancelled.done);
  assert.equal((await visit(`${COMPOSIO_RETURN_PATH}?code=late&state=${old}`)).status, 403);
  assert.equal(service.composioStatus().signedIn, false);

  const local = begin(service);
  const url = await local.address();
  const redirect = new URL(url.searchParams.get("redirect_uri")!);
  assert.equal(redirect.protocol + redirect.hostname, "http:127.0.0.1");
  assert.equal(registered.at(-1), redirect.href);
  redirect.search = new URLSearchParams({ code: "local-code", state: url.searchParams.get("state")! }).toString();
  assert.match(await (await fetch(redirect)).text(), /Signed in to Composio/);
  await local.done;
  assert.equal(service.composioStatus().signedIn, true);
});

it("signing in again on this computer keeps the address that Composio already knows", async t => {
  const { registered, service } = await remoteSetup(t);
  const signIn = async () => {
    const { address, done } = begin(service);
    const url = await address();
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    const { href, port } = redirect;
    redirect.search = new URLSearchParams({ code: "local-code", state: url.searchParams.get("state")! }).toString();
    await (await fetch(redirect)).text();
    await done;
    return { href, port: Number(port) };
  };
  const previous = process.env.UNSWITCH_HOST_PLATFORM;
  t.after(() => {
    if (previous === undefined) delete process.env.UNSWITCH_HOST_PLATFORM;
    else process.env.UNSWITCH_HOST_PLATFORM = previous;
  });
  process.env.UNSWITCH_HOST_PLATFORM = "win32";
  const first = await signIn();
  assert.ok(first.port >= 20_000 && first.port < 28_000);
  assert.deepEqual(await signIn(), first);
  assert.deepEqual(registered, [first.href]);
});

it("a Composio sign-in that nobody finishes took too long, and was not cancelled", async t => {
  const { service } = await remoteSetup(t);
  const limit = new AbortController();
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === SIGN_IN_WAIT_MS ? limit.signal : Reflect.apply(timeout, AbortSignal, [ms]));
  const { address, done } = begin(service);
  await address();
  limit.abort();
  await assert.rejects(done, /timed out/);
});

it("the runtime shows the address field only for paired devices and clears it once the browser returns", async t => {
  const harness = startTestBroker();
  t.after(() => harness.close());
  registerComposioConnector();
  t.after(() => cancelSignIn("composio"));
  const answers: string[] = [];
  let returned!: () => void;
  t.mock.method(BrokerComposio.prototype, "composioStartSignIn", async (
    emit: (event: unknown) => void, signal: AbortSignal, ask?: (prompt: unknown, signal: AbortSignal) => Promise<string>,
  ) => {
    emit({ status: "waiting", url: "https://connect.composio.dev/oauth/authorize?state=fixture" });
    if (ask) {
      answers.push(await ask({ rejected: false }, signal));
      void ask({ rejected: true }, signal).catch(() => undefined);
    }
    await new Promise<void>(resolve => { returned = resolve; });
    emit({ status: "finishing" });
    await new Promise<void>(resolve => { returned = resolve; });
    return { ok: true };
  });

  startSignIn("composio", true);
  await until(() => signInState("composio").prompt);
  const first = signInState("composio").prompt!;
  assert.equal(first.kind, "code");
  assert.equal(first.rejected, false);
  answerSignIn("composio", first.id, "https://pasted.example.test/");
  await until(() => signInState("composio").prompt?.rejected);
  assert.deepEqual(answers, ["https://pasted.example.test/"]);
  assert.notEqual(signInState("composio").prompt!.id, first.id);
  returned();
  await until(() => signInState("composio").status === "finishing");
  assert.equal(signInState("composio").prompt, undefined);
  returned();
  await until(() => signInState("composio").status === "done");

  startSignIn("composio");
  await until(() => signInState("composio").status === "waiting");
  assert.equal(signInState("composio").prompt, undefined);
  assert.equal(answers.length, 1);
});

it("only a request that came through the Tailscale proxy counts as remote", async t => {
  const harness = startTestBroker();
  t.after(() => harness.close());
  const gate = await import("../server/security/gate.ts");
  const { providerRoutes } = await import("../server/routes/providers.ts");
  const secret = "cd".repeat(32);
  gate.configureLanHttpsProxy({ hostname: host, httpsPort: 8788, proxySecret: secret });
  t.after(() => gate.configureLanHttpsProxy(null));
  const seen: boolean[] = [];
  registerSignInFlow("fixture-remote", { start: async (_update, _signal, _ask, remote) => { seen.push(remote); } });
  const start = (headers: Record<string, string>) => providerRoutes.request("/providers/fixture-remote/signin", { method: "POST", headers });
  const authority = `${host}:8788`;
  await start({ host: `127.0.0.1:${gate.PORT}` });
  await start({ host: authority, "x-unswitch-https-host": authority, "x-unswitch-proxy-auth": secret });
  await start({ host: authority, "x-unswitch-https-host": authority, "x-unswitch-proxy-auth": "ef".repeat(32) });
  assert.deepEqual(seen, [false, true, false]);
});
