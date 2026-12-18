import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { liveDesktopController } from "../server/desktop/live-stream.ts";
import { unavailableHooks } from "../server/desktop/live-stream-tools.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { registerLiveDesktopAgentBridge } from "../server/engine/live-agent-registration.ts";
import { RunSession } from "../server/engine/session.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { liveDesktopRoutes } from "../server/routes/live-desktop.ts";
import { sessionRoutes } from "../server/routes/session.ts";
import { PORT, configureLanHttpsProxy, sameOriginOnly, sessionOnly } from "../server/security/gate.ts";
import { LOCAL_USER, emit, messagesForStorage, newId, subscribe, user } from "../server/store/db.ts";
import type { ServerEvent } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { MockLiveSocket } from "./helpers/live-socket.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";

process.env.NODE_ENV = "test";

async function tab(app: Hono, browser: PairedTestBrowser) {
  const res = await browser.request("/api/events/ticket", { method: "POST" });
  const { ticket } = await res.json() as { ticket: string };
  const events = await app.request(browser.origin + "/api/events?ticket=" + ticket, {
    headers: { host: browser.host, origin: browser.origin, cookie: browser.cookie },
  });
  assert.equal(events.status, 200);
  const reader = events.body!.getReader();
  const read = async (): Promise<ServerEvent> => {
    const { value, done } = await reader.read();
    assert.ok(!done);
    return JSON.parse(new TextDecoder().decode(value).replace(/^data:\s*/, ""));
  };
  const hello = await read();
  assert.equal(hello.type, "hello");
  return { token: hello.liveOwner, read, close: () => reader.cancel() };
}

const picture = Buffer.from("synthetic private review picture").toString("base64");

async function liveFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "unswitch-live-owner-"));
  const proxy = { proxySecret: randomBytes(32).toString("hex"), hostname: "my-mac.tail1234.ts.net", httpsPort: 8443 };
  const remoteHost = proxy.hostname + ":" + proxy.httpsPort;
  const sockets: MockLiveSocket[] = [];
  let indicator = false;
  const harness = startTestBroker({
    dataDir: dir, simulateDesktopEscape: true, lanProxyConfig: () => proxy,
    geminiLiveWsFactory: url => {
      assert.ok(indicator, "the host indicator must be ready before disclosing app names");
      const socket = new MockLiveSocket(url);
      sockets.push(socket);
      queueMicrotask(() => { socket.open(); queueMicrotask(() => socket.serverSend({ setupComplete: {} })); });
      return socket;
    },
  });
  const chatId = newId("chat");
  const path = "/api/chats/" + chatId + "/live-desktop/";
  const state = user(LOCAL_USER);
  state.chats.push({
    id: chatId, title: "Live fixture", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    model: { provider: "google", id: "gemini-4-hydrogen" }, memoryPaused: true, running: false, preview: "", waiting: null,
  });
  t.after(async () => {
    await liveDesktopController.stopAll();
    liveDesktopController.registerHooks(unavailableHooks);
    state.chats = state.chats.filter(chat => chat.id !== chatId);
    delete state.messages[chatId];
    configureLanHttpsProxy(null);
    harness.close();
    rmSync(dir, { recursive: true, force: true });
  });

  configureLanHttpsProxy(proxy);
  const app = new Hono();
  app.use("/api/*", async (c, next) => {
    if (c.req.header("host") === remoteHost) {
      c.req.raw.headers.set("x-unswitch-proxy-auth", proxy.proxySecret);
      c.req.raw.headers.set("x-unswitch-https-host", remoteHost);
    }
    return next();
  });
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", liveDesktopRoutes);
  app.route("/api", chatRoutes);
  const local = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, harness.broker.mintPairingToken());
  const phone = await pairTestBrowser(app, "https://" + remoteHost, harness.broker.mintPairingToken());
  const owner = await tab(app, local);
  const sibling = await tab(app, local);
  const remote = await tab(app, phone);
  t.after(async () => { await Promise.all([owner.close(), sibling.close(), remote.close()]); });
  assert.ok(owner.token && sibling.token);
  assert.notEqual(owner.token, sibling.token);
  assert.equal(remote.token, undefined);

  liveDesktopController.registerHooks({
    ...unavailableHooks,
    isEnabled: () => true,
    beforeConnect: async () => { indicator = true; },
    onSessionEnded: () => { indicator = false; },
    reviewAndExecuteTool: async (_chatId, call) => {
      assert.equal(call.name, "desktop_click");
      return { ok: false, tabAttempt: true, targetChanged: true, output: "Private window fixture", summary: "Private title fixture" };
    },
    captureFreshRedactedFrame: async () => ({
      ok: true, app: "Notes", windowTitle: "Synthetic", jpegBase64: picture, redacted: true, prePostVerified: true,
    }),
  });
  await harness.client.call("permissions.capabilities", { desktop: { enabled: true, fullControl: true, liveStreaming: true } });
  await harness.client.call("vault.setSecret", { id: "google", value: "fixture_google_test" });
  const post = (browser: PairedTestBrowser, operation: string, body: object) =>
    browser.request(path + operation, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const start = { selectedApps: ["Notes", "Google Chrome"], consentConfirmed: true, allowDelegation: false, shareResults: false };
  return { chatId, path, sockets, state, local, phone, owner, sibling, remote, post, start, indicator: () => indicator };
}

test("Live requires an attached local tab, scopes events and actions to it and closes on its disconnect", { timeout: 10_000 }, async t => {
  const { chatId, path, sockets, local, phone, owner, sibling, remote, post, start, indicator } = await liveFixture(t);
  assert.equal((await post(local, "start", start)).status, 409);
  assert.equal((await phone.request("/api/live-desktop/apps")).status, 403);
  assert.equal((await phone.request(path + "status")).status, 403);
  assert.equal((await post(phone, "start", { ...start, liveOwner: owner.token })).status, 403);
  assert.equal(sockets.length, 0);

  const started = await post(local, "start", { ...start, liveOwner: owner.token });
  assert.equal(started.status, 200);
  const { state: { sessionId, historyId } } = await started.json() as { state: { sessionId: string; historyId: string } };
  assert.ok(sessionId);
  assert.ok(historyId && historyId !== sessionId);
  assert.equal((await owner.read()).type, "live.desktop");
  assert.equal((await post(local, "start", { ...start, liveOwner: sibling.token })).status, 409);
  assert.equal(sockets.length, 1);
  assert.equal((await post(local, "heartbeat", { liveOwner: owner.token, sessionId })).status, 200);
  for (const operation of ["heartbeat", "audio", "hold", "pause", "resume", "stop"]) {
    assert.equal((await post(local, operation, { liveOwner: sibling.token, sessionId })).status, 409);
    assert.equal((await post(phone, operation, { liveOwner: owner.token, sessionId })).status, 403);
  }
  const status = await (await local.request(path + "status")).json() as { session: { sessionId: string | null } };
  assert.equal(status.session.sessionId, null);
  sockets[0]!.serverSend({ serverContent: { outputTranscription: { text: "Fixture transcript" } } });
  sockets[0]!.serverSend({ toolCall: { functionCalls: [
    { id: "click-chrome", name: "desktop_click", args: { ref: "@t00000001:e1" } },
  ] } });
  let gotTranscript = false;
  for (;;) {
    const event = await owner.read();
    assert.equal(event.type, "live.desktop");
    if (event.event.kind === "transcript") gotTranscript = event.event.text === "Fixture transcript";
    if (event.event.kind !== "state" || !event.event.state.lastActivity) continue;
    assert.equal(event.event.state.historyId, historyId);
    assert.equal(event.event.state.lastActivity.action, "tab");
    assert.equal(event.event.state.lastActivity.issue, "changed");
    assert.doesNotMatch(JSON.stringify(event), /Private (window|title)/);
    break;
  }
  assert.ok(gotTranscript);
  await new Promise<void>(resolve => setImmediate(resolve));
  emit(LOCAL_USER, { type: "notes.changed" });
  assert.equal((await sibling.read()).type, "notes.changed");
  assert.equal((await remote.read()).type, "notes.changed");
  await sibling.close();
  assert.equal(sockets[0]!.readyState, 1);
  await owner.close();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(sockets[0]!.readyState, 3);
  assert.equal(indicator(), false);
  assert.equal(liveDesktopController.hasSession(chatId), false);
  const receipt = await remote.read();
  assert.equal(receipt.type, "message.upsert");
  assert.equal(receipt.message.id, historyId);
  assert.equal(receipt.message.liveDesktop?.steps[0]?.issue, "changed");
  assert.doesNotMatch(JSON.stringify(receipt), /Fixture transcript|Private|Chrome|@t00000001|glive_/);
  assert.equal((await post(local, "resume", { liveOwner: owner.token, sessionId })).status, 409);
});

test("a delegated model review with a screenshot reaches only the owning tab, even during chat reloads", { timeout: 20_000 }, async t => {
  const { chatId, sockets, state, local, phone, owner, sibling, remote, post, start } = await liveFixture(t);
  const model = { provider: "google", id: "gemini-helium", name: "Gemini Helium" };
  const resultMarker = "fixture-private-review-result";
  const shared: string[] = [];
  const unsubscribe = subscribe(LOCAL_USER, event => shared.push(JSON.stringify(event)));
  t.after(unsubscribe);
  registerModelProvider({
    id: "google", displayName: "Fixture", order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: "google", name: "Google", product: "Fixture", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, completeOnce: async () => "{}",
    runTurn: async ({ session }, mode) => {
      assert.ok(session instanceof RunSession);
      assert.equal(mode.images?.[0]?.data, picture);
      session.toolStarted("fixture-call", "fixture_read", { filter: resultMarker }, "Read " + resultMarker);
      session.toolFinished("fixture-call", "fixture_read", { text: resultMarker, isError: false, details: { summary: resultMarker } });
      session.toolStarted("fixture-failed", "fixture_read", { filter: resultMarker });
      session.toolFinished("fixture-failed", "fixture_read", { text: resultMarker, isError: true });
      const outgoing = { messages: [
        { role: "user", content: [{ type: "text", text: mode.content }, ...(mode.images ?? [])] },
        { role: "toolResult", toolCallId: "fixture-call", toolName: "fixture_read", content: [{ type: "text", text: resultMarker }] },
      ] };
      // An opaque result always requires a review, independently of the installed offline reviewer.
      const blocked = await session.reviewModelDisclosure(outgoing, session.stopSignal, true, ["tools"]);
      assert.ok(blocked);
      return { failure: null };
    },
  });
  registerLiveDesktopAgentBridge();
  const response = await post(local, "start", { ...start, allowDelegation: true, liveOwner: owner.token });
  assert.equal(response.status, 200);
  sockets[0]!.serverSend({ toolCall: { functionCalls: [
    { id: "delegate", name: "run_agent_task", args: { task: "Review the sample", include_screen: true } },
  ] } });
  const assertPrivate = (value: string) => {
    assert.ok(!value.includes(picture) && !value.includes(resultMarker), "private preview reached a shared surface");
  };
  const nextReceipt = async (tab: typeof remote, status: "pending" | "denied") => {
    for (;;) {
      const event = await tab.read();
      assertPrivate(JSON.stringify(event));
      if (event.type === "part.upsert" && event.part.type === "live-review" && event.part.status === status) return event.part;
    }
  };
  let partId: string;
  for (;;) {
    const event = await owner.read();
    if (event.type !== "live.desktop" || event.event.kind !== "review") continue;
    assert.equal(liveDesktopController.snapshot(chatId).approvalPaused, true);
    const card = event.event.card;
    assert.equal(card.type, "approval");
    assert.ok(card.details?.includes(picture) && card.details.includes(resultMarker));
    partId = card.id;
    break;
  }
  const pending = { type: "live-review", id: partId, status: "pending" };
  for (const other of [sibling, remote]) assert.deepEqual(await nextReceipt(other, "pending"), pending);
  for (const browser of [local, phone]) {
    const res = await browser.request("/api/chats/" + chatId);
    assert.equal(res.status, 200);
    const text = await res.text();
    assertPrivate(text);
    assert.match(text, /live-review/);
  }
  assertPrivate(JSON.stringify(messagesForStorage(state.messages)));
  const decide = (browser: PairedTestBrowser, liveOwner: string | undefined, via = "click") =>
    browser.request("/api/chats/" + chatId + "/decisions", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ liveOwner, partId, decision: "deny", via }) });
  assert.equal((await decide(phone, owner.token)).status, 403);
  assert.equal((await decide(local, sibling.token)).status, 403);
  assert.equal((await decide(local, owner.token, "voice")).status, 409);
  assert.equal((await decide(local, owner.token)).status, 200);
  for (const other of [sibling, remote]) assert.deepEqual(await nextReceipt(other, "denied"), { ...pending, status: "denied" });
  assertPrivate(shared.join("\n"));
  assertPrivate(JSON.stringify(state.messages[chatId]));
});
