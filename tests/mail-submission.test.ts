// What becomes of an email that the mail server doesn't clearly take, from the vault's request to the server's answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { it, type TestContext } from "node:test";
import timers from "node:timers/promises";
import tls from "node:tls";
import { ImapFlow } from "imapflow";
import { canKeepDraft, canRetry, isServerCode, SEND_PROBLEMS, surelyUnsent } from "../shared/mail-send.ts";
import { withProviderDispatch } from "../server/broker/client.ts";
import { sendFailure } from "../server/broker/mail-submission.ts";
import { isInSentMail } from "../server/connectors/direct/imap-operations.ts";
import { _setProviderPolicyForTest } from "../server/egress/dispatch.ts";
import { detectProcessSandboxEngine } from "../server/security/process-sandbox.ts";
import { sanitizeMessagesForChat } from "../server/store/data-transfer-sanitize.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";

const skip = detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap";
const credentials = { app: "imap-mail", email: "writer@example.test", password: "fixture000000001" } as const;
const ACCOUNTS = {
  gmail: { ...credentials, mailProvider: "gmail" },
  custom: { ...credentials, mailProvider: "custom", imapHost: "imap.example.test", smtpHost: "smtp.example.test", smtpPort: 465 },
} as const;
const SECRET = "hidden@example.test";

/** `after`: what the server does once it has the whole message. */
interface Script { auth?: string; recipient?: string; after?: string | "close"; closeAt?: number; unreachable?: boolean; signInFails?: boolean; filed?: boolean; checks?: number }

/** Both servers of one account. The relay, the certificate checks and the mail libraries run as they do for a person. */
async function servers(t: TestContext) {
  const harness = startTestBroker({});
  t.after(harness.close);
  const ca = createTestTlsCa(), cert = issueTestDnsCert(ca, ["imap.gmail.com", "smtp.gmail.com", "imap.example.test", "smtp.example.test"]);
  const options = { cert: cert.certPem, key: cert.keyPem }, roots = tls.getCACertificates();
  tls.setDefaultCACertificates([ca.caCertPem]);
  const previous = _setProviderPolicyForTest(() => {});
  let script: Script = {}, message = "", drafts = "", looks = 0, waited = 0;
  const smtp = tls.createServer(options, socket => {
    let data = false, rest = "", size = 0;
    socket.on("error", () => {});
    socket.write("220 Ready\r\n");
    socket.on("data", chunk => {
      rest += chunk.toString("latin1");
      if (data) {
        size += chunk.length;
        if (script.closeAt && size > script.closeAt) { socket.destroy(); return; }
        if (!rest.endsWith("\r\n.\r\n")) return;
        message = rest; rest = ""; data = false;
        if (script.after === "close") socket.destroy(); else socket.write(script.after ?? "250 2.0.0 OK\r\n");
        return;
      }
      for (let end = rest.indexOf("\r\n"); end >= 0; end = rest.indexOf("\r\n")) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        if (line.startsWith("EHLO")) socket.write("250-Hello\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH")) socket.write(script.auth ?? "235 2.7.0 Yes\r\n");
        else if (line.startsWith("RCPT")) socket.write(script.recipient ?? "250 OK\r\n");
        else if (line === "DATA") { data = true; socket.write("354 Go on\r\n"); }
        else if (line === "QUIT") socket.end("221 Bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
  });
  const imap = tls.createServer(options, socket => {
    let rest = "", literal: { tag: string; size: number } | undefined;
    socket.on("error", () => {});
    socket.write("* OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN NAMESPACE] Ready\r\n");
    socket.on("data", chunk => {
      rest += chunk.toString("latin1");
      for (;;) {
        if (literal) {
          if (rest.length < literal.size + 2) return;
          drafts = rest.slice(0, literal.size);
          rest = rest.slice(literal.size + 2);
          socket.write(`${literal.tag} OK [APPENDUID 7 1] Done\r\n`);
          literal = undefined;
        }
        const end = rest.indexOf("\r\n");
        if (end < 0) return;
        const line = rest.slice(0, end), [tag = "", first = "", second = ""] = line.split(" "), command = first === "UID" ? second : first;
        rest = rest.slice(end + 2);
        if (command === "CAPABILITY") socket.write("* CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN NAMESPACE\r\n");
        if (command === "AUTHENTICATE" && script.signInFails) { socket.write(`${tag} NO [AUTHENTICATIONFAILED] No\r\n`); continue; }
        if (command === "NAMESPACE") socket.write('* NAMESPACE (("" "/")) NIL NIL\r\n');
        if (command === "LIST" || command === "LSUB") socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Sent) "/" "Sent Mail"\r\n* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"\r\n');
        if (command === "EXAMINE" || command === "SELECT") { assert.equal(command, "EXAMINE", "looking changes nothing"); assert.match(line, /EXAMINE "Sent Mail"$/); socket.write("* FLAGS (\\Seen)\r\n* 1 EXISTS\r\n* OK [UIDVALIDITY 7] Valid\r\n* OK [UIDNEXT 2] Next\r\n"); }
        if (command === "SEARCH") {
          looks++;
          const [, id = "?"] = /message-id "?(<[^>]+>)/i.exec(line) ?? [];
          assert.ok(message.includes("Message-ID: " + id), "it asks for the message it just wrote, and for nothing else");
          socket.write(script.filed ? "* SEARCH 1\r\n" : "* SEARCH\r\n");
        }
        if (command === "APPEND") { literal = { tag, size: Number(/\{(\d+)\}$/.exec(line)?.[1]) }; socket.write("+ Go on\r\n"); continue; }
        if (command === "LOGOUT") socket.write("* BYE Bye\r\n");
        socket.write(`${tag} OK Done\r\n`);
      }
    });
  });
  const ports = new Map<number, number>();
  for (const [port, server] of [[993, imap], [465, smtp]] as const) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    ports.set(port, address.port);
  }
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const wait = t.mock.method(timers, "setTimeout", async (ms: number) => { waited += ms; });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); wait.mock.restore(); syncBuiltinESMExports(); tls.setDefaultCACertificates(roots); _setProviderPolicyForTest(previous); });
  const open = net.createConnection;
  t.mock.method(net, "createConnection", (dest: net.TcpNetConnectOpts) => open({ host: "127.0.0.1", port: script.unreachable ? 1 : ports.get(dest.port) ?? 1 }));

  const call = async (name: keyof typeof ACCOUNTS, op: "send" | "draft" | "placement", args: Record<string, unknown>, next: Script = {}) => {
    script = next; message = drafts = ""; looks = waited = 0;
    const { id, connectedAt } = await harness.client.call<{ id: string; connectedAt: number }>("direct.upsertAccount", ACCOUNTS[name]);
    let checks = 0;
    const check = () => { if (next.checks && ++checks > next.checks) throw new Error("The account was disconnected."); };
    const answer = await withProviderDispatch(check, undefined, () => harness.client.call<Record<string, unknown>>("direct.mailOp", { app: "imap-mail", accountId: id, connectedAt, op, args }), () => op === "placement" ? "read" : op === "draft" ? "write" : "send");
    return { id, answer, message, drafts, looks, waited };
  };
  const accepted = (accountId: string, effectId: string) => harness.client.call<boolean>("direct.submissionAccepted", { accountId, effectId });
  return { call, accepted };
}

const mail = { to: "ana@example.test", bcc: SECRET, subject: "Agenda", body: "See the file." };
const file = (size: number) => {
  const content = Buffer.alloc(size, "agenda ");
  return { filename: "agenda.txt", contentType: "text/plain", contentBase64: content.toString("base64"), sha256: createHash("sha256").update(content).digest("hex") };
};

it("says why a message did not go out, and never passes on what the server wrote", { timeout: 60_000, skip }, async t => {
  const { call } = await servers(t);
  const taken = await call("gmail", "send", mail);
  assert.deepEqual(taken.answer["visible"], { accepted: ["ana@example.test"], rejected: [], unconfirmed: [] });
  assert.doesNotMatch(taken.message, /hidden@/, "a sent message doesn't name its blind copies");
  const large = { ...mail, attachments: [file(3_000_000)] };
  for (const [args, script, expected] of [
    [mail, { after: `552-5.7.0 This message was blocked for ${SECRET}\r\n552 5.7.0 Read more at https://example.test\r\n` }, { failure: "blocked", code: "552 5.7.0" }],
    [mail, { after: `550 5.4.5 Daily limit exceeded for ${SECRET}\r\n` }, { failure: "limit", code: "550 5.4.5" }],
    [mail, { after: "421 4.7.0 Try again later\r\n" }, { failure: "later", code: "421 4.7.0" }],
    [mail, { recipient: `550 5.1.1 No such user ${SECRET}\r\n` }, { failure: "recipients", code: "550 5.1.1" }],
    [mail, { auth: `535 5.7.8 Wrong ${credentials.password}\r\n` }, { failure: "signIn" }],
    [large, { closeAt: 500_000 }, { failure: "interrupted" }],
    [mail, { unreachable: true }, { failure: "connection" }],
    [large, { checks: 40 }, { failure: "stopped" }],
  ] as const) {
    const { answer, looks } = await call("gmail", "send", args, script);
    assert.deepEqual(answer, expected);
    assert.equal(looks, 0, "when it surely didn't go out, there is nothing to look for");
  }
});

it("looks in Sent Mail when the server took the whole message and then said nothing", { timeout: 60_000, skip }, async t => {
  const { call, accepted } = await servers(t);
  for (const [account, script, expected, looks] of [
    ["gmail", { filed: true }, "found", 1], ["custom", { filed: true }, "found", 1],
    ["gmail", {}, "missing", 3], ["custom", {}, "unconfirmed", 3],
    ["gmail", { signInFails: true }, "unconfirmed", 0],
  ] as const) {
    const effect = `effect-${account}-${expected}`;
    const seen = await call(account, "send", { ...mail, deliveryEffectId: effect }, { after: "close", ...script });
    const why = `${account}: ${expected}`;
    if (expected === "found") assert.ok(seen.message.includes(`Message-ID: ${String(seen.answer["found"])}`), why);
    else assert.deepEqual(seen.answer, { failure: expected }, why);
    assert.equal(seen.looks, looks, why);
    assert.equal(await accepted(seen.id, effect), expected === "found", why);
  }
});

it("keeps a draft whole, with its files, its blind copies and what it answers", { timeout: 60_000, skip }, async t => {
  const { call } = await servers(t);
  const placement = (await call("gmail", "placement", { action: "draft" })).answer;
  assert.equal(placement["folder"], "Drafts");
  const { answer, drafts, message } = await call("gmail", "draft", { ...mail, in_reply_to: "<fixture-0001@example.test>", attachments: [file(14)], reviewedPlacement: placement });
  assert.deepEqual(answer, { folder: "Drafts" });
  assert.equal(message, "", "nothing is sent");
  for (const part of [/^To: ana@example\.test\r$/m, /^Bcc: hidden@example\.test\r$/m, /^In-Reply-To: <fixture-0001@example\.test>\r$/m, /filename=agenda\.txt/, /YWdlbmRhIGFnZW5kYSA=/]) assert.match(drafts, part);
});

it("reads a refusal by its codes", () => {
  const read = (response: string, command = "DATA", code = "EMESSAGE") => sendFailure({ code, command, response, responseCode: Number(response.slice(0, 3)) }, { handedOver: true });
  for (const [response, command, failure, shown = response.slice(0, 9)] of [
    ["552 5.3.4 Message too big", "DATA", "size"], ["552 5.2.3 Too big", "MAIL FROM", "size"], ["552 Too big", "DATA", "size", "552"],
    ["550 5.7.1 Rejected as spam", "DATA", "blocked"], ["554 5.6.0 Broken", "DATA", "blocked"], ["554 No", "DATA", "blocked", "554"],
    ["550 5.7.60 Not yours to send as", "DATA", "sender", "550 5.7.60"], ["553 5.7.1 Not yours", "MAIL FROM", "sender"],
    ["451 4.3.0 Busy", "DATA", "later"], ["450 4.2.1 Mailbox busy", "RCPT TO", "later"], ["452 4.5.3 Too many recipients", "RCPT TO", "limit"],
    ["550 No", "RCPT TO", "recipients", "550"], ["550 No", "DATA", "refused", "550"],
    ["550-5.7.26 Not signed\n550 5.7.26 Read more", "DATA", "blocked", "550 5.7.26"], ["550 5.7.1x No", "DATA", "refused", "550"],
  ] as const) assert.deepEqual(read(response, command), { failure, code: shown }, response);
  assert.deepEqual(sendFailure({ code: "EMESSAGE", command: "MAIL FROM", message: "Message size larger than allowed 1000" }, {}), { failure: "size" });
  assert.deepEqual(read("250 2.0.0 OK"), { failure: "unconfirmed" }, "a yes is no refusal");
  assert.deepEqual(sendFailure(new Error("lost"), {}), { failure: "interrupted" });
  assert.deepEqual(sendFailure("lost", { handedOver: true }), { failure: "unconfirmed" });
  assert.deepEqual(sendFailure("lost", { handedOver: true, stopped: true }), { failure: "stopped" }, "what waited here when the app stopped it never left");
});

it("offers what can help, and warns only when it may have gone out", () => {
  const those = (test: (problem: typeof SEND_PROBLEMS[number]) => boolean) => SEND_PROBLEMS.filter(problem => !test(problem));
  assert.deepEqual(those(surelyUnsent), ["unconfirmed", "missing"]);
  assert.deepEqual(those(canRetry), ["signIn", "recipients", "sender", "blocked", "size"]);
  assert.deepEqual(those(canKeepDraft), ["signIn"]);
  for (const code of ["552", "552 5.7.0", "421 4.7.28"]) assert.ok(isServerCode(code));
  for (const code of ["250", "552 5.7.0 " + SECRET, "552-5.7.0", "", 552]) assert.ok(!isServerCode(code));
});

it("brings a card about an unsent email back from an export, without anything a server could have written", () => {
  const part = { type: "unsent", id: "part_fixture", app: "imap-mail", account: "writer@example.test", subject: "Agenda", problem: "blocked", code: "552 5.7.0" };
  const read = (over: object) => sanitizeMessagesForChat([{ id: "msg_fixture", role: "assistant", createdAt: 1, status: "done", parts: [{ ...part, ...over }] }], "chat_fixture", new Map(), new Map(), new Set())[0]?.parts?.map(({ id: _id, ...rest }) => rest);
  const { id: _id, code: _code, ...plain } = part;
  assert.deepEqual(read({}), [{ ...plain, code: part.code }]);
  assert.deepEqual(read({ code: "552 5.7.0 " + SECRET, extra: SECRET }), [plain]);
  assert.deepEqual(read({ problem: "other" }), []);
});

it("tells a message that the service renamed by what it says", async () => {
  const startedAt = Date.parse("2026-03-01T12:00:00.900Z"), to = [{ address: "Ana@example.test" }, { address: "bo@example.test" }];
  const row = (subject: string, people: string[], internalDate: string) => ({ envelope: { subject, to: people.map(address => ({ address })) }, internalDate: new Date(internalDate) });
  const look = (rows: object[]) => {
    let asked = "";
    const client = Object.assign(new ImapFlow({ host: "imap.example.test", port: 993, secure: true, logger: false }), {
      list: async () => [{ path: "Sent Items", name: "Sent Items", flags: new Set(["\\Sent"]), specialUse: "\\Sent" }], noop: async () => {}, getMailboxLock: async () => ({ release() {} }), mailbox: { exists: 40 },
      search: () => assert.fail("its Message-ID is another one now"), fetch: async function* (range: string) { asked = range; yield* rows; } });
    return isInSentMail(client, { messageId: "<a@example.test>", subject: "Agenda", to, startedAt, renamed: true }, [0]).then(found => [found, asked]);
  };
  assert.deepEqual(await look([row("Agenda", ["bo@example.test", "ana@example.test"], "2026-03-01T12:00:00Z")]), [true, "31:*"]);
  for (const [other, why] of [[row("Agenda", ["ana@example.test", "bo@example.test"], "2026-03-01T11:59:59Z"), "an earlier one with the same words"],
    [row("Agenda 2", ["ana@example.test", "bo@example.test"], "2026-03-01T12:00:05Z"), "another subject"], [row("Agenda", ["ana@example.test"], "2026-03-01T12:00:05Z"), "other people"]] as const)
    assert.deepEqual((await look([other]))[0], false, why);
});
