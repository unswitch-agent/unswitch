// The Inbox page with two mail accounts, a signed-in window and a vault. Only the mail server is made up.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { Hono } from "hono";
import { DirectAccounts } from "../../server/broker/direct-accounts.ts";
import { syncDirectAccountsFromBroker, syncDirectConnections } from "../../server/connectors/direct/store.ts";
import { noticeChange } from "../../server/pages/noticed-changes.ts";
import { pageRoutes } from "../../server/routes/pages.ts";
import { sessionRoutes } from "../../server/routes/session.ts";
import { PORT, sameOriginOnly, sessionOnly } from "../../server/security/gate.ts";
import { LOCAL_USER, resetUser } from "../../server/store/db.ts";
import type { DispatchPermissions } from "../../shared/dispatch-permissions.ts";
import type { InboxPage, OpenMessage, PageAccount } from "../../shared/pages.ts";
import { startTestBroker } from "./broker-harness.ts";
import { pairTestBrowser } from "./signed-request.ts";

export const at = Date.parse("2026-12-24T08:00:00Z");
export const row = (uid: number, over: object = {}) => ({ uid, uidValidity: "7", receivedAt: at + uid * 60_000, date: "", from: `Ana Sousa <ana@example.test>`, subject: "Dinner " + uid, unread: uid === 2, flagged: false, messageId: `<msg_fixture_000${uid}@example.test>`, ...over });
export const body = (over: object = {}) => ({ from: "", to: "reader@example.test", cc: "", subject: "", date: "", messageId: "", text: "Shall we meet at eight?", html: "", attachments: [], uidValidity: "7", ...over });

export async function inboxFixture(t: TestContext) {
  resetUser(LOCAL_USER);
  const cards: string[] = [];
  let verdict: "deny" | "once" = "deny";
  const broker = startTestBroker({ reviewPermissionForTest: async p => { cards.push(p.category); return verdict; } });
  t.after(() => { broker.close(); resetUser(LOCAL_USER); });
  broker.client.onAnswer(noticeChange);
  broker.broker["transactions"].grants.revoke();
  const enroll = (email: string) => broker.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount",
    { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", email, password: "fixture-password" });
  const first = await enroll("reader@example.test"), second = await enroll("other@example.test");
  assert.ok(await syncDirectAccountsFromBroker());
  syncDirectConnections(LOCAL_USER, "imap-mail");
  const asked: { op: unknown; account: unknown; args: unknown }[] = [];
  let answer: (op: string, account: string) => unknown = op => op === "read" ? body() : [row(2), row(1)];
  t.mock.method(DirectAccounts.prototype, "directMailOp", async (params: Record<string, unknown>) => {
    // Only the permission to use what is on this computer. The real one asks nobody either.
    if (params.kept === true) return true;
    asked.push({ op: params.op, account: params.accountId, args: params.args });
    return answer(String(params.op), String(params.accountId));
  });
  const app = new Hono();
  app.use("/api/*", sameOriginOnly);
  app.use("/api/*", sessionOnly);
  app.route("/api", sessionRoutes).route("/api", pageRoutes);
  const browser = await pairTestBrowser(app, "http://127.0.0.1:" + PORT, broker.broker.mintPairingToken());
  const send = (path: string, method = "GET", data?: object) => browser.request("/api/" + path, { method, ...(data ? { headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {}) });
  const known = ({ id, connectedAt }: { id: string; connectedAt: number }): PageAccount => ({ app: "imap-mail", accountId: id, connectedAt });
  const show = async (accounts: PageAccount[], on = true, page = "inbox") => {
    const response = await send(`pages/${page}/accounts`, "PUT", { accounts, show: on });
    return { status: response.status, page: await response.json() as InboxPage };
  };
  const open = async (id: string) => { const response = await send("pages/inbox/messages/" + id); return { status: response.status, message: await response.json() as OpenMessage }; };
  const saved = async () => (await broker.client.call<DispatchPermissions>("permissions.list")).saved;
  return { broker, cards, asked, first: known(first), second: known(second), send, show, open, saved, allow: () => { verdict = "once"; }, answers: (next: typeof answer) => { answer = next; } };
}

export const until = async (ready: () => boolean) => { for (let turn = 0; turn < 200 && !ready(); turn++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(ready()); };
