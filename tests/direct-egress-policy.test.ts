import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { withProviderDispatch } from "../server/broker/client.ts";
import { _setProviderPolicyForTest, isolatedFetch } from "../server/egress/dispatch.ts";
import { mailConnection } from "../server/egress/mail.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const dataDir = process.env.UNSWITCH_DATA_DIR!;
const credentials = { email: "reader@example.test", password: "fixture-password" };
const mail = { app: "imap-mail", imapHost: "in.example.test", smtpHost: "out.example.test", ...credentials } as const;

/** Exercise actual broker policy with no outbound sockets. An allowed request reaches only the DNS fixture. */
async function policyFixture(t: TestContext) {
  const harness = startTestBroker({ providerFetch: null });
  t.after(harness.close);
  await harness.client.call("web.initialize", { apps: [] });
  const policy = t.mock.method(harness.broker, "authorizeProvider");
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "127.0.0.1", family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const check = async (target: string, access: "read" | "write", run: () => Promise<unknown>) => {
    for (const deny of ["read", "write"]) {
      harness.vault.writeBlob("policy:web-rules:v1", [{ scope: "site", target, access: deny, decision: "deny" }]);
      lookup.mock.resetCalls();
      policy.mock.resetCalls();
      await assert.rejects(run());
      const calls = policy.mock.calls.filter(call => call.arguments[0].origin === target);
      assert.ok(calls.length > 0, "Expected Web Policy check for " + target);
      if (deny === access) {
        assert.match(String(calls[0]?.error), /Web Policies blocks/);
        assert.equal(lookup.mock.callCount(), 0);
      } else {
        assert.equal(calls[0]?.error, undefined);
        assert.equal(lookup.mock.callCount(), 1);
      }
    }
  };
  return { client: harness.client, check };
}

test("mail egress separates IMAP reads and mutations while pinning each operation to its own protocol", async t => {
  const { client, check } = await policyFixture(t);
  const { id, connectedAt } = await client.call<{ id: string; connectedAt: number }>("direct.upsertAccount", mail);
  for (const [op, effect] of [
    ["listFolders", "read"], ["placement", "read"], ["search", "read"], ["read", "read"], ["attachment", "read"],
    ["draft", "write"], ["update", "write"], ["delete", "delete"], ["send", "send"],
  ] as const) {
    const args = op === "update" ? { action: "mark_read" } : { to: "recipient@example.test", subject: "Sample", body: "Fixture" };
    const answers: unknown[] = [];
    const run = async () => {
      const answer = await withProviderDispatch(() => {}, undefined, () =>
        client.call("direct.mailOp", { app: mail.app, accountId: id, connectedAt, op, args }), () => effect);
      answers.push(answer);
      // A send that got nowhere says so in its answer.
      if (op === "send") throw new Error("not sent");
    };
    const host = effect === "send" ? mail.smtpHost : mail.imapHost;
    const port = effect === "send" ? 587 : 993;
    const access = effect === "read" ? "read" : "write";
    await check("https://" + host, access, run);
    await check("https://" + host + ":" + port, access, run);
    const blocked = { failure: "stopped" }, unreachable = { failure: "connection" };
    assert.deepEqual(answers, op === "send" ? [unreachable, blocked, unreachable, blocked] : []);
  }
  await assert.rejects(mailConnection(dataDir, mail.app, mail.smtpHost, 587, undefined,
    { protocol: "imap", operation: "draft" }, mail), /Unexpected mail endpoint/);
  await assert.rejects(mailConnection(dataDir, mail.app, mail.imapHost, 993, undefined,
    { protocol: "imap", operation: "send" }, mail), /requires SMTP/);
});

test("CalDAV and iCloud use read rules for discovery, queries and GET, and write rules for event changes", async t => {
  const { client, check } = await policyFixture(t);
  const event = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example//Test//EN", "BEGIN:VEVENT", "UID:fixture-event",
    "DTSTAMP:20260301T120000Z", "DTSTART:20260302T120000Z", "SUMMARY:Review", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  for (const [app, origin] of [["caldav-calendar", "https://dav.example.test"], ["icloud-calendar", "https://caldav.icloud.com"]]) {
    const caldavUrl = origin + "/dav/";
    const { id, connectedAt } = await client.call<{ id: string; connectedAt: number }>("direct.upsertAccount", { app, ...credentials, caldavUrl });
    for (const [method, effect] of [
      ["PROPFIND", "read"], ["REPORT", "read"], ["GET", "read"], ["PUT", "write"], ["DELETE", "delete"],
    ] as const) {
      const url = method === "PROPFIND" || method === "REPORT" ? caldavUrl : caldavUrl + "event.ics";
      const headers = { "If-Match": '"v1"' };
      const body = method === "PUT" ? event : undefined;
      await check(origin, effect === "read" ? "read" : "write", () => withProviderDispatch(() => {}, undefined, () =>
        client.call("direct.caldavOp", { app, accountId: id, connectedAt, method, url, headers, body }), () => effect));
    }
    const generic = isolatedFetch(dataDir, { authorize: () => {} });
    for (const method of ["PROPFIND", "REPORT"]) await check(origin, "write", () => generic(caldavUrl, { method }));
  }
});

test("DAV policy checks leave the method and body intact on the wire",
  { skip: !["darwin", "linux"].includes(process.platform), timeout: 20_000 }, async t => {
    const wire: string[] = [];
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      wire.push(req.method + " " + body);
      res.writeHead(207).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const previous = _setProviderPolicyForTest((_url, method) => { assert.equal(method, "GET"); });
    t.after(() => { _setProviderPolicyForTest(previous); });
    const send = isolatedFetch(dataDir, { loopback: true, caldav: true, authorize: url => { assert.equal(url.origin, origin); } });
    for (const method of ["PROPFIND", "REPORT"]) {
      const response = await send(origin + "/dav/", { method, body: "<query/>" });
      assert.equal(response.status, 207);
      await response.text();
    }
    assert.deepEqual(wire, ["PROPFIND <query/>", "REPORT <query/>"]);
  });
