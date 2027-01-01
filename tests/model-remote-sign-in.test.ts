import assert from "node:assert/strict";
import http from "node:http";
import { Server } from "node:net";
import { it, type TestContext } from "node:test";
import { registerPiProviders } from "../server/engine/models.ts";
import { ensureSignedIn, registerSignIn, signInAttention, SignInError, signInSettled } from "../server/engine/renewal.ts";
import { answerSignIn, cancelSignIn, signInState, startSignIn } from "../server/engine/signin.ts";
import { SIGN_IN_WAIT_MS } from "../shared/sign-in.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const until = async (ready: () => unknown) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(ready(), "timed out");
};

/** Runs the real model library. Only its code exchange is answered here, and nothing else may be fetched. */
function setup(t: TestContext, id: "openai" | "openrouter", exchange: (request: Request) => unknown) {
  const harness = startTestBroker();
  t.after(() => harness.close());
  registerPiProviders();
  t.after(async () => { cancelSignIn(id); await harness.vault.delete(id); });
  // The library's fixed ChatGPT port may be busy with a real sign-in, and no browser returns to it here.
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, "listen", function (this: Server, port: number, host: string, ready: () => void) {
    return Reflect.apply(listen, this, [port === 1455 ? 0 : port, host, ready]);
  });
  const sent: Request[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push(request.clone());
    return Response.json(exchange(request));
  });
  const prompt = async (rejected: boolean) => {
    await until(() => signInState(id).prompt?.rejected === rejected);
    return signInState(id).prompt!;
  };
  /** Answers, then waits until the question comes back marked as wrong. */
  const refuse = async (value: string) => {
    const { id: asked } = signInState(id).prompt!;
    answerSignIn(id, asked, value);
    await until(() => signInState(id).prompt && signInState(id).prompt!.id !== asked);
    assert.equal(signInState(id).prompt!.rejected, true, value);
    assert.equal(signInState(id).status, "waiting");
    assert.equal(sent.length, 0);
  };
  const finish = async (value: string) => {
    answerSignIn(id, signInState(id).prompt!.id, value);
    await until(() => ["done", "error"].includes(signInState(id).status));
  };
  return { ...harness, finish, prompt, refuse, sent };
}

it("ChatGPT sign-in from a paired device finishes with the address its browser could not open", async t => {
  const { finish, prompt, refuse, sent, vault } = setup(t, "openai", () => ({
    access_token: "fixture-access", refresh_token: "fixture-refresh", id_token: "fixture-id", expires_in: 3600,
    scope: "openid chatgpt.tokens.use.direct",
  }));
  startSignIn("openai", true);
  assert.equal((await prompt(false)).paste, "address");
  const url = new URL(signInState("openai").url!);
  // OpenAI refuses any other return address for this kind of app, so it must stay as the library built it.
  const redirect = "http://127.0.0.1:1455/auth/callback";
  assert.equal(url.origin, "https://auth.openai.com");
  assert.equal(url.searchParams.get("redirect_uri"), redirect);
  const state = url.searchParams.get("state")!;
  const query = `?code=fixture-code&client_id=client_fixture&state=${state}`;

  for (const wrong of ["fixture-code", url.href, `${redirect}?code=fixture-code&client_id=client_fixture&state=other`,
    `${redirect}?code=fixture-code&state=${state}`, `https://outside.example/auth/callback${query}`,
    `http://127.0.0.1:1455/other${query}`, `http://127.0.0.1:1456/auth/callback${query}`]) await refuse(wrong);

  await finish(` ${redirect.replace("http:", "https:")}${query} `);
  assert.equal(signInState("openai").status, "done");
  assert.equal(sent.length, 1);
  const form = new URLSearchParams(await sent[0]!.text());
  assert.equal(sent[0]!.url, "https://auth.openai.com/api/accounts/oauth/token");
  assert.equal(form.get("code"), "fixture-code");
  assert.equal(form.get("client_id"), "client_fixture");
  assert.equal(form.get("redirect_uri"), redirect);
  assert.ok(form.get("code_verifier"));
  assert.equal((await vault.read("openai"))?.type, "oauth");
  assert.ok(!JSON.stringify(signInState("openai")).includes("fixture-code"));
});

it("a refused ChatGPT sign-in ends when its address is pasted, and a cancelled one stops asking", async t => {
  const { finish, prompt, sent, vault } = setup(t, "openai", () => ({}));
  startSignIn("openai", true);
  await prompt(false);
  const state = new URL(signInState("openai").url!).searchParams.get("state");
  await finish(`http://127.0.0.1:1455/auth/callback?error=access_denied&state=${state}`);
  assert.equal(signInState("openai").status, "error");

  startSignIn("openai", true);
  const { id } = await prompt(false);
  cancelSignIn("openai");
  answerSignIn("openai", id, "late");
  assert.deepEqual(signInState("openai"), { providerId: "openai", status: "idle" });
  assert.equal(sent.length, 0);
  assert.equal(await vault.read("openai"), undefined);
});

it("OpenRouter shows a paired device a code and is never told this computer's address", async t => {
  const { finish, prompt, refuse, sent, vault } = setup(t, "openrouter", () => ({ key: "sk-or-fixture" }));
  startSignIn("openrouter", true);
  assert.equal((await prompt(false)).paste, "code");
  const url = new URL(signInState("openrouter").url!);
  assert.equal(url.origin + url.pathname, "https://openrouter.ai/auth");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["code_challenge", "code_challenge_method", "key_label"]);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");

  for (const wrong of [url.href, "two words", "short"]) await refuse(wrong);
  await finish(" fixture-code-0001 ");
  assert.equal(signInState("openrouter").status, "done");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, "https://openrouter.ai/api/v1/auth/keys");
  const body = await sent[0]!.json() as Record<string, string>;
  assert.equal(body.code, "fixture-code-0001");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier));
  assert.equal(Buffer.from(digest).toString("base64url"), url.searchParams.get("code_challenge"));
  assert.equal((await vault.read("openrouter"))?.type, "oauth");
});

it("a sign-in on this computer keeps returning by itself", async t => {
  const { sent } = setup(t, "openrouter", () => ({ key: "sk-or-fixture" }));
  startSignIn("openrouter");
  await until(() => signInState("openrouter").prompt);
  assert.equal(signInState("openrouter").prompt!.paste, undefined);
  const callback = new URL(new URL(signInState("openrouter").url!).searchParams.get("callback_url")!);
  assert.equal(callback.hostname, "127.0.0.1");
  assert.equal(sent.length, 0);
});

const visit = (url: URL | string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.get(url, { agent: false }, response => {
    let body = "";
    response.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: response.statusCode ?? 0, body }));
  }).on("error", reject);
});

/** Starts OpenRouter's sign-in on this computer. */
async function openRouterHere(t: TestContext, exchange: (request: Request) => unknown) {
  const all = setup(t, "openrouter", exchange);
  startSignIn("openrouter");
  await until(() => signInState("openrouter").prompt);
  const url = new URL(signInState("openrouter").url!);
  const back = (query: string) => {
    const address = new URL(url.searchParams.get("callback_url")!);
    address.search = query;
    return address;
  };
  return { ...all, back, ended: () => until(() => ["done", "error"].includes(signInState("openrouter").status)), url };
}

it("OpenRouter finishes when the browser comes back, and only at its own address", async t => {
  const { back, ended, sent, url, vault } = await openRouterHere(t, () => ({ key: "sk-or-fixture" }));
  assert.deepEqual([...url.searchParams.keys()].sort(), ["callback_url", "code_challenge", "code_challenge_method"]);
  assert.equal((await visit(new URL("/oauth/callback?code=stolen", back("")))).status, 404);
  assert.equal((await visit(back(""))).status, 400);
  assert.equal(sent.length, 0);
  assert.equal(signInState("openrouter").status, "waiting");

  const page = await visit(back("?code=fixture-code-0001"));
  assert.equal(page.status, 200);
  assert.match(page.body, /Signed in to OpenRouter/);
  assert.doesNotMatch(page.body, /fixture/);
  await ended();
  assert.equal(signInState("openrouter").status, "done");
  const body = await sent[0]!.json() as Record<string, string>;
  assert.equal(body.code, "fixture-code-0001");
  assert.equal(body.code_challenge_method, "S256");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier));
  assert.equal(Buffer.from(digest).toString("base64url"), url.searchParams.get("code_challenge"));
  const saved = await vault.read("openrouter");
  assert.ok(saved?.type === "oauth" && saved.access === "sk-or-fixture" && saved.expires === Number.MAX_SAFE_INTEGER);
  await assert.rejects(visit(back("?code=late")), { code: "ECONNREFUSED" });
});

it("an address pasted on this computer finishes OpenRouter's sign-in too", async t => {
  const { back, finish, sent } = await openRouterHere(t, () => ({ key: "sk-or-fixture" }));
  await finish(back("?code=fixture-code-0002").href);
  assert.equal(signInState("openrouter").status, "done");
  assert.equal((await sent[0]!.json() as Record<string, string>).code, "fixture-code-0002");
});

it("OpenRouter's page says when its sign-in failed or was refused", async t => {
  for (const query of ["?code=fixture-code-0003", "?error=access_denied"]) {
    const { back, ended, vault } = await openRouterHere(t, () => ({ error: "fixture-private" }));
    const page = await visit(back(query));
    assert.equal(page.status, 502);
    assert.match(page.body, /Sign-in did not finish/);
    assert.doesNotMatch(page.body, /fixture/);
    await ended();
    assert.equal(signInState("openrouter").status, "error");
    assert.equal(await vault.read("openrouter"), undefined);
    t.mock.restoreAll();
  }
});

it("OpenRouter waits the whole time, then says that it took too long and closes its address", async t => {
  const limit = new AbortController();
  const { timeout } = AbortSignal;
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    limits.push(ms);
    return ms === SIGN_IN_WAIT_MS ? limit.signal : Reflect.apply(timeout, AbortSignal, [ms]);
  });
  const { back, ended } = await openRouterHere(t, () => ({ key: "sk-or-fixture" }));
  assert.ok(limits.includes(SIGN_IN_WAIT_MS));
  limit.abort();
  await ended();
  assert.deepEqual(signInState("openrouter").error, "Sign-in took too long. Try again when you are ready.");
  await assert.rejects(visit(back("?code=late")), { code: "ECONNREFUSED" });
});

it("keeps a fresh sign-in when an older renewal is refused late", async () => {
  const renewals: { resolve: () => void; reject: (error: Error) => void }[] = [];
  registerSignIn({ id: "fixture", name: "Fixture", expiresAt: () => 1, renew: () => new Promise<void>((resolve, reject) => { renewals.push({ resolve, reject }); }) });
  const started = async (count: number) => { while (renewals.length < count) await new Promise(resolve => setImmediate(resolve)); };
  const older = ensureSignedIn("fixture");
  await started(1);
  signInSettled("fixture");
  const newer = ensureSignedIn("fixture");
  await started(2);
  renewals[0]!.reject(new Error("invalid_grant"));
  await assert.rejects(older, SignInError);
  assert.equal(signInAttention("fixture"), undefined);
  assert.equal(ensureSignedIn("fixture"), newer, "The renewal in progress is still shared");
  renewals[1]!.reject(new Error("invalid_grant"));
  await assert.rejects(newer, SignInError);
  assert.match(signInAttention("fixture") ?? "", /sign in again/);
});
