import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Hono } from "hono";
import type { DispatchPermission, DispatchPermissions } from "../../shared/dispatch-permissions.ts";
import { withChatDispatch, withProviderDispatch } from "../../server/broker/client.ts";
import { DirectAccounts } from "../../server/broker/direct-accounts.ts";
import { startTestBroker } from "./broker-harness.ts";
import { pairTestBrowser } from "./signed-request.ts";
import { PORT, sameOriginOnly, sessionOnly, commitSignedBrokerAction } from "../../server/security/gate.ts";
import { sessionRoutes } from "../../server/routes/session.ts";
import { connectionRoutes } from "../../server/routes/connections.ts";
import { settingsRoutes } from "../../server/routes/settings.ts";
import { scheduleRoutes } from "../../server/routes/schedules.ts";
import { user, LOCAL_USER } from "../../server/store/db.ts";

export async function pairedReadFixture(t: TestContext, interactive = false) {
  const prompts: DispatchPermission[] = [];
  const broker = startTestBroker({
    interactivePermissions: interactive,
    reviewPermissionForTest: async p => { prompts.push(p); return "deny"; },
    confirmHostPermission: async () => { throw new Error("host confirmation"); },
  });
  t.after(broker.close);
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", connectionRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", scheduleRoutes);
  app.post("/api/chats/:id/messages", async c => {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  });
  app.post("/api/chats/:id/decisions", async c => {
    await commitSignedBrokerAction(c, true);
    return c.json({ ok: true });
  });
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const request = (path: string, body: object, method = "POST") => browser.request("/api/" + path, { method,
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const sign = async (path: string, body: object, method = "POST") => {
    const response = await request(path, body, method);
    assert.equal(response.status, 200, await response.text());
  };
  const mail = { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test",
    email: "reader@example.test", password: "fixture-password" } as const;
  const enroll = (email: string) => broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount", { ...mail, email });
  const account = await enroll(mail.email);
  const other = await enroll("other@example.test");
  const conn = user(LOCAL_USER).connections.find(c => c.app === mail.app)!;
  const original = structuredClone(conn);
  t.after(() => Object.assign(conn, original));
  Object.assign(conn, { state: "ready", accounts: await broker.client.call("direct.listAccounts", { app: mail.app }),
    readPolicy: "chat", accountReadGrants: [], disconnected: false, uninstalled: false });
  const calls = t.mock.method(DirectAccounts.prototype, "directMailOp", async () => []);
  const read = (op = "search", chat = "first", target = account) => withChatDispatch(chat,
    () => withProviderDispatch(() => {}, undefined, () => broker.client.call("direct.mailOp", {
      app: mail.app, op, accountId: target.id, connectedAt: target.connectedAt, args: { query: chat },
    }), () => "read"));
  const list = () => broker.client.call<DispatchPermissions>("permissions.list");
  const change = (readPolicy: string) => sign("connections/imap-mail", { readPolicy }, "PATCH");
  return { broker, prompts, calls, account, other, conn, enroll, request, sign, read, list, change };
}
