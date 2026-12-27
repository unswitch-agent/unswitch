// A real RunSession, broker IPC, saved grants and page revisions, driving a simulated browser guest.
// With `paired`, choices travel as signed requests from a paired browser and every broker prompt is recorded.
import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { Hono } from "hono";
import { browserBridge } from "../../plugins/browser/session-bridge.ts";
import { browserTools } from "../../plugins/browser/tools.ts";
import { registerBuiltInPlugins } from "../../plugins/index.ts";
import { withChatDispatch } from "../../server/broker/client.ts";
import { mountPluginRoutes } from "../../server/core/plugins.ts";
import { RunSession } from "../../server/engine/session.ts";
import { sessionRoutes } from "../../server/routes/session.ts";
import { settingsRoutes } from "../../server/routes/settings.ts";
import { commitSignedBrokerAction, PORT, sameOriginOnly, sessionOnly } from "../../server/security/gate.ts";
import { LOCAL_USER, resetUser, subscribe } from "../../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../../server/workers/framing.mjs";
import { browserConsent } from "../../shared/browser-navigation.ts";
import type { DispatchChoice, DispatchPermission } from "../../shared/dispatch-permissions.ts";
import type { ApprovalPart, Chat, DecisionBody } from "../../shared/types.ts";
import { startTestBroker } from "./broker-harness.ts";
import { deferred } from "./deferred.ts";
import { pairTestBrowser } from "./signed-request.ts";

export const origin = "https://portal.example.test";
export const sibling = "https://other.portal.example.test";
type Action = readonly [string, Record<string, unknown>];

export async function browserRunFixture(t: TestContext, { overflow = false, paired = false, interactive = false } = {}) {
  const prompts: DispatchPermission[] = [];
  const answer: { broker: DispatchChoice } = { broker: "deny" };
  registerBuiltInPlugins();
  const state = resetUser(LOCAL_USER);
  state.enabledExtensions.browser = true;
  const chat: Chat = { id: "chat_browser_actions", title: "Browser approvals", projectId: null, createdAt: 1,
    updatedAt: 1, model: null, pinned: false, memoryPaused: true, running: false, waiting: null, preview: "" };
  state.chats.push(chat);
  (state.disclosureEvidence ??= {})[chat.id] = { tokens: [], results: [], overflow };
  const commands: string[] = [];
  function pipe() {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    return Object.assign(new EventEmitter() as ChildProcessWithoutNullStreams, {
      stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()], kill: () => true,
    });
  }
  const broker = startTestBroker({
    classifyDisclosureForTest: async () => "uncertain",
    interactivePermissions: interactive,
    ...(paired ? { reviewPermissionForTest: async (p: DispatchPermission) => { prompts.push(p); return answer.broker; } } : {}),
    browserHooks: {
      getImageStatus: () => ({ ready: true, installed: true, disabled: false, imageDir: null,
        hardwareAccel: { available: true, engine: "hvf" } }),
      spawnProxyWorker: () => {
        const proxy = pipe();
        setImmediate(() => proxy.stdout.write(encodeJsonLine({ op: "ca", pem: "-----BEGIN CERTIFICATE-----" })));
        return proxy;
      },
      launchGuest: () => {
        const child = pipe();
        const page = { url: "about:blank", docEpoch: 1 };
        attachJsonLineReader(child.stdin, line => {
          const cmd = JSON.parse(line) as { op: string; id: number; url: string; points: { x: number; y: number }[] };
          if (cmd.op === "boot") return child.stdout.write(encodeJsonLine({ op: "ready", sandboxVerified: true }));
          commands.push(cmd.op);
          if (cmd.op === "open") { page.url = cmd.url; page.docEpoch++; }
          const result = cmd.op === "cookie_checkpoint" ? { cookies: [], storage: [] }
            : cmd.op === "inspect_points" ? { ...page, points: cmd.points.map(p =>
              ({ ...p, tag: "div", name: "Grid", isSubmit: p.x === 250 })) }
            : cmd.op === "snapshot" ? { ...page, elements: [
              { ref: "@e1", tag: "button", name: "Continue", isSubmit: true },
              { ref: "@e2", tag: "input", role: "textbox", name: "Product" },
              { ref: "@e3", tag: "button", name: "Delete" },
              { ref: "@e4", tag: "button", name: "Continue", formActionOrigin: sibling },
              { ref: "@e5", tag: "input", name: "Photos", isFileInput: true },
              { ref: "@e6", tag: "input", name: "Photos", isFileInput: true, formActionOrigin: sibling },
              { ref: "@e7", tag: "select", role: "combobox", name: "Size", options: ["Small", "Large"] },
            ] } : page;
          child.stdout.write(encodeJsonLine({ op: "reply", id: cmd.id, ok: true, result }));
        });
        setImmediate(() => child.stdout.write("UNSWITCH-BROWSER-GUEST/1\n"));
        return { child, proxyTunnel: new PassThrough(), shutdownComplete: Promise.resolve(), kill: () => {} };
      },
      dispatchBrowser: async () => assert.fail("Unexpected network request"),
    },
  });
  const run = new RunSession(LOCAL_USER, chat, { provider: "test", id: "fixture", name: "Fixture" }, browserTools());
  t.after(async () => {
    run.stop();
    try { await browserBridge.stopAll(); } finally { broker.close(); }
  });
  await broker.client.call("web.initialize", { apps: [] });
  if (paired) broker.broker["transactions"].grants.revoke(); // Each test starts without saved choices.
  run.recordPromptSource("notes", false, "Reference fixture-123456");

  // The same order as POST /api/chats/:id/decisions: check the displayed card, let the broker record the signed choice, then resume.
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", settingsRoutes);
  mountPluginRoutes(app);
  app.post("/api/chats/:id/decisions", async c => {
    const reservation = run.reserveDecision(await c.req.json<DecisionBody>());
    if (!reservation) return c.json({ ok: false }, 409);
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: reservation.commit() });
  });
  const browser = paired ? await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken()) : undefined;
  async function send(path: string, body: object, method = "POST") {
    assert.ok(browser);
    return browser.request("/api/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  let seq = 0;
  async function review([name, args]: Action) {
    const id = "step_" + ++seq;
    const pending = deferred<ApprovalPart>();
    const unsubscribe = subscribe(LOCAL_USER, event => {
      if (event.type === "part.upsert" && event.chatId === chat.id && event.part.type === "approval" &&
          event.part.status === "pending") pending.resolve(event.part);
    });
    const outcome = run.gate(id, name, args, t.signal);
    const card = await Promise.race([pending.promise, outcome.then(() => undefined)]).finally(unsubscribe);
    const decide = (choice: Omit<DecisionBody, "partId">) => {
      assert.ok(card, name + " should require approval");
      return run.decide({ partId: card.id, ...choice });
    };
    /** What the app sends for a displayed card, signed by the paired browser. */
    const choose = async (choice: Omit<DecisionBody, "partId">) => {
      assert.ok(card, name + " should require approval");
      const consent = choice.decision === "approve" ? browserConsent(card) : undefined;
      return (await send("chats/" + chat.id + "/decisions", { partId: card.id, ...(consent ? { browserConsent: consent } : {}), ...choice })).status === 200;
    };
    const execute = async () => {
      assert.equal(await outcome, null);
      return withChatDispatch(chat.id, () => run.execute(id, name, args, t.signal));
    };
    return { card, decide, choose, outcome, execute };
  }

  async function perform(action: Action, choice?: Omit<DecisionBody, "partId" | "decision">) {
    const step = await review(action);
    if (choice) assert.ok(await (paired ? step.choose : step.decide)({ decision: "approve", ...choice }));
    else assert.equal(step.card, undefined, "Unexpected approval for " + action[0]);
    const result = await step.execute();
    assert.ok(!result.isError, result.text);
    return step.card;
  }
  async function open(url: string) {
    await perform(["browser_open", { url }], { via: "voice" });
    await perform(["browser_snapshot", {}]);
  }
  await open(origin);
  return { broker, chat, state, commands, prompts, answer, send, review, perform, open };
}
