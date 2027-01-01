// Signing in through the browser: how long Unswitch waits, and the port that the browser comes back to.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { it, type TestContext } from "node:test";
import { GoogleCalendar } from "../server/broker/google-calendar.ts";
import { MicrosoftMail } from "../server/broker/microsoft-mail.ts";
import { listenForSignIn, onReachablePort } from "../server/broker/sign-in-listener.ts";
import { asRecord } from "../shared/record.ts";
import { SIGN_IN_WAIT_MS } from "../shared/sign-in.ts";

const MINUTE = 60_000;

function setEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}
const onHost = (t: TestContext, platform: "win32" | "darwin" | "linux") => setEnv(t, { UNSWITCH_HOST_PLATFORM: platform });

const visit = (url: URL | string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  http.get(url, { agent: false }, response => {
    let body = "";
    response.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => resolve({ status: response.statusCode ?? 0, body }));
  }).on("error", reject);
});

/** Opens no port. Answers each try with the next code, then accepts. */
function tries(...codes: string[]) {
  const ports: number[] = [];
  const listen = async (port: number) => {
    ports.push(port);
    const code = codes.shift();
    if (code) throw Object.assign(new Error(code), { code });
    return port;
  };
  return { listen, ports };
}
const reachable = (port: number) => port >= 20_000 && port < 28_000;

it("a browser on Windows comes back to a port that Windows does not keep for itself", async t => {
  onHost(t, "win32");
  const many = new Set<number>();
  for (let i = 0; i < 200; i++) many.add(await onReachablePort(async port => port));
  assert.ok([...many].every(reachable));
  assert.ok(many.size > 100, "the port is not predictable");

  const busy = tries("EADDRINUSE", "EACCES");
  assert.ok(reachable(await onReachablePort(busy.listen)));
  assert.equal(busy.ports.length, 3);

  // A port registered earlier is kept, but not one that Windows can hold.
  assert.equal(await onReachablePort(async port => port, 40_000), 40_000);
  assert.ok(reachable(await onReachablePort(async port => port, 50_000)));

  const none = tries(...Array<string>(20).fill("EADDRINUSE"));
  assert.equal(await onReachablePort(none.listen), 0, "any port is better than no sign-in");
  const broken = tries("EMFILE");
  await assert.rejects(onReachablePort(broken.listen), { code: "EMFILE" });
  assert.equal(broken.ports.length, 1);
});

it("other computers choose any free port, and try the registered one first", async t => {
  for (const platform of ["darwin", "linux"] as const) {
    onHost(t, platform);
    assert.equal(await onReachablePort(async port => port), 0);
    assert.equal(await onReachablePort(async port => port, 50_000), 50_000);
    const busy = tries("EADDRINUSE");
    await onReachablePort(busy.listen, 50_000);
    assert.deepEqual(busy.ports, [50_000, 0]);
  }
});

it("the address stays open for the whole wait, not only for the library's five minutes", async t => {
  const callback = await listenForSignIn({ path: "/fixture" });
  t.after(() => callback.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ended: unknown;
  const back = callback.waitForCallback("fixture-state");
  back.catch(error => { ended = error; });
  t.mock.timers.tick(SIGN_IN_WAIT_MS - MINUTE);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, undefined);
  assert.equal((await visit(callback.redirectUrl + "?code=fixture-code&state=fixture-state")).status, 200);
  assert.deepEqual(await back, { code: "fixture-code", state: "fixture-state" });
});

it("Google Calendar and Microsoft mail still accept somebody who comes back after 29 minutes", async t => {
  onHost(t, "win32");
  setEnv(t, {
    UNSWITCH_GOOGLE_CALENDAR_CLIENT_ID: "123-fixture.apps.googleusercontent.com", UNSWITCH_GOOGLE_CALENDAR_CLIENT_SECRET: "fixture-client",
    UNSWITCH_MICROSOFT_MAIL_CLIENT_ID: "11111111-2222-4333-8444-555555555555",
  });
  // A failed check must not leave a port open, which would keep the tests running.
  const stop = new AbortController();
  t.after(() => stop.abort());
  const limits: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => { limits.push(ms); return new AbortController().signal; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const send = async () => assert.fail("a refused sign-in sends nothing");
  const google = new GoogleCalendar("unused", send), microsoft = new MicrosoftMail("unused", send);
  const signIns = {
    google: (emit: (event: unknown) => void, signal: AbortSignal) =>
      google.begin({ email: "work@example.test", alias: "Work" }, emit, signal, async () => undefined),
    microsoft: (emit: (event: unknown) => void, signal: AbortSignal) =>
      microsoft.begin({ email: "work@example.test", alias: "Work", mailProvider: "microsoft365" }, emit, signal, async () => undefined),
  };
  for (const [name, begin] of Object.entries(signIns)) {
    limits.length = 0;
    let opened: (url: URL) => void = () => undefined;
    const opening = new Promise<URL>(resolve => { opened = resolve; });
    const attempt = begin(event => opened(new URL(String(asRecord(event)?.url))), stop.signal);
    const url = await Promise.race([opening, attempt.then(() => assert.fail("The sign-in page was never opened."))]);
    const back = new URL(url.searchParams.get("redirect_uri")!);
    assert.ok(reachable(Number(back.port)), name);
    assert.deepEqual(limits, [SIGN_IN_WAIT_MS], name);
    t.mock.timers.tick(SIGN_IN_WAIT_MS - MINUTE);
    back.hostname = "127.0.0.1";
    back.search = new URLSearchParams({ error: "access_denied", state: url.searchParams.get("state")! }).toString();
    // The library answers a sign-in that has ended with 400.
    assert.equal((await visit(back)).status, 200, name);
    await assert.rejects(attempt, name);
  }
});

it("every sign-in opens its port in one place, which sets the wait and the port", () => {
  const files = ["server", "plugins"].flatMap(dir => readdirSync(dir, { recursive: true, encoding: "utf8" }).map(name => `${dir}/${name.replaceAll("\\", "/")}`))
    .filter(name => /\.(?:ts|tsx|mjs)$/.test(name) && !name.includes("node_modules"));
  const open = files.filter(name => /OAuthCallbackServer\.listen|listenForLoopbackSignIn|startOAuthCallbackServer/.test(readFileSync(name, "utf8")));
  assert.deepEqual(open, ["server/broker/sign-in-listener.ts"]);
});
