import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import tls from "node:tls";
import type { Chat } from "../shared/types.ts";
import {
  buildImapOptions, buildSmtpTransportOptions, normalizeImapError, type MailTransportAccount,
} from "../server/broker/direct-mail-transport.ts";
import { connectDirectAccount } from "../server/connectors/direct/index.ts";
import { buildDirectMailTools } from "../server/connectors/direct/mail.ts";
import { clearAllDirectSecretsAsync, listDirectSecrets, upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { planAccountReads } from "../server/connectors/read-policy.ts";
import { _setProviderPolicyForTest } from "../server/egress/dispatch.ts";
import { mailConnection, mailReader, verifyMailSubmission } from "../server/egress/mail.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { RunSession } from "../server/engine/session.ts";
import { detectProcessSandboxEngine } from "../server/security/process-sandbox.ts";
import { DIRECT_VAULT_KEY } from "../server/store/credentials.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { createTestTlsCa, issueTestDnsCert } from "./helpers/test-tls.ts";

const dataDir = process.env.UNSWITCH_DATA_DIR!;
const app = "imap-mail";
const userEmail = "reader+tag@example.test";
const account = { id: "fixture_a", app, connectedAt: 10, email: userEmail } as const;
const password = "fixture000000001";
const accessToken = "fixture-access";
const custom = { ...account, mailProvider: "custom", imapHost: "imap.example.test", smtpHost: "smtp.example.test", password } as const;
const gmail = { ...account, mailProvider: "gmail", password } as const;
const outlook = { ...account, mailProvider: "outlook", accessToken } as const;

test("IMAP/SMTP presets bind the correct credential and mandatory TLS mode to both servers", () => {
  for (const [mailbox, imapHost, smtpHost, port] of [
    [gmail, "imap.gmail.com", "smtp.gmail.com", 465],
    [outlook, "outlook.office365.com", "smtp-mail.outlook.com", 587],
    [{ ...outlook, mailProvider: "microsoft365" }, "outlook.office365.com", "smtp.office365.com", 587],
    [custom, custom.imapHost, custom.smtpHost, 587],
    [{ ...custom, smtpPort: 465 }, custom.imapHost, custom.smtpHost, 465],
  ] as const) {
    const imap = buildImapOptions(app, mailbox);
    const smtp = buildSmtpTransportOptions(app, mailbox);
    assert.equal(imap.host, imapHost);
    assert.equal(imap.port, 993);
    assert.equal(imap.secure, true);
    assert.equal(imap.doSTARTTLS, false);
    assert.equal(imap.logger, false);
    assert.equal(imap.tls?.rejectUnauthorized, true);
    assert.equal(smtp.host, smtpHost);
    assert.equal(smtp.port, port);
    assert.equal(smtp.secure, port === 465);
    assert.equal(smtp.requireTLS, port === 587);
    assert.equal(smtp.forceAuth, true);
    assert.equal(smtp.tls.rejectUnauthorized, true);
    const auth = "accessToken" in mailbox ? { user: userEmail, accessToken } : { user: userEmail, pass: password };
    assert.deepEqual(imap.auth, auth);
    assert.deepEqual(smtp.auth, "accessToken" in mailbox ? { type: "OAuth2", ...auth } : auth);
  }
});

test("rejects redirected credentials, substituted providers, unsafe hosts, downgrades and login injection", () => {
  const invalid: MailTransportAccount[] = [
    { ...gmail, smtpHost: custom.smtpHost }, { ...outlook, imapHost: custom.imapHost },
    { ...gmail, smtpPort: 587 }, { ...custom, imapHost: "imap.gmail.com" }, { ...custom, smtpHost: "smtp.office365.com" },
    { ...custom, imapPort: 143 }, { ...custom, smtpPort: 25 }, { ...custom, bridgeCertificate: "fixture" },
    { ...custom, accessToken }, { ...gmail, accessToken }, { ...outlook, password },
    { ...outlook, accessToken: "" }, { ...outlook, accessToken: "bad\x01field" },
    { ...custom, password: "line\r\nbreak" }, { ...custom, email: "one@example.test\nother@example.test" },
    { ...custom, app: "yahoo-mail" },
  ];
  for (const host of ["localhost", "sub.localhost", "host.local", "[::1]", "127.1", "0x7f000001", "169.254.169.254",
    "192.168.1.1", "host.example.test:993", "https://host.example.test", "host@example.test", "mail.example.test/path"]) {
    invalid.push({ ...custom, imapHost: host }, { ...custom, smtpHost: host });
  }
  for (const mailbox of invalid) {
    assert.throws(() => buildImapOptions(app, mailbox));
    assert.throws(() => buildSmtpTransportOptions(app, mailbox));
  }
  const reflected = new Error(`provider message: ${accessToken} ${password}`);
  assert.doesNotMatch(normalizeImapError(reflected).message, /fixture/);
  assert.doesNotMatch(normalizeImapError(reflected, true).message, /fixture/);
  assert.match(normalizeImapError({ authenticationFailed: true, message: reflected.message }).message, /rejected sign-in/);
  assert.match(normalizeImapError({ code: "EAUTH", message: reflected.message }).message, /rejected sign-in/);
});

function mockDns(t: TestContext, resolve: (name: string) => string[]) {
  const lookup = t.mock.method(dns, "lookup", async (name: string) => resolve(name).map(address => ({ address, family: net.isIP(address) })));
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  return lookup;
}

test("egress rechecks profiles and policy before DNS, and refuses mixed public/private answers before opening a socket", async t => {
  const lookup = mockDns(t, () => ["93.184.216.34", "10.0.0.1"]);
  const sockets = t.mock.method(net, "createConnection", () => { throw new Error("Unexpected socket"); });
  const previous = _setProviderPolicyForTest((url, method) => {
    if (url.hostname === custom.smtpHost && !url.port && method === "POST") throw new Error("Web Policy blocked SMTP");
  });
  t.after(() => { _setProviderPolicyForTest(previous); });
  const read = { protocol: "imap", operation: "read" } as const;
  await assert.rejects(mailConnection(dataDir, app, custom.imapHost, 993, undefined, read, outlook), /Unexpected mail endpoint/);
  await assert.rejects(mailConnection(dataDir, app, custom.smtpHost, 465, undefined, { protocol: "smtp" }, custom), /Unexpected mail endpoint/);
  await assert.rejects(mailConnection(dataDir, app, "127.0.0.1", 993, undefined, read, custom), /Unexpected mail endpoint/);
  await assert.rejects(verifyMailSubmission(dataDir, app, custom), /Web Policy blocked SMTP/);
  assert.equal(lookup.mock.callCount(), 0);
  await assert.rejects(mailReader(dataDir, app, custom, "read"), /private network/);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(sockets.mock.callCount(), 0);
});

test("two IMAP mailboxes get separate read reviews, stale grants expire and sends pick one reviewed account", async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ dataDir });
  t.after(() => broker.close());
  const work = { ...gmail, alias: "Work" };
  const initial = await upsertDirectSecretAsync(LOCAL_USER, work);
  await upsertDirectSecretAsync(LOCAL_USER, { ...gmail, alias: "Home", email: "second@example.test" });
  const { connections } = user(LOCAL_USER);
  const connection = connections.find(c => c.app === app)!;
  assert.equal(connection.accounts?.length, 2);
  assert.ok(!JSON.stringify(connection).includes(password));
  const tools = buildDirectMailTools(app);
  const search = tools.find(tool => tool.name === "imap_mail_search")!;
  const send = tools.find(tool => tool.name === "imap_mail_send")!;
  const chat: Chat = { id: "test-chat", title: "Inbox", projectId: null, createdAt: 1, updatedAt: 1, model: null, pinned: false,
    memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "" };
  const prompt = buildSystemPrompt(user(LOCAL_USER), LOCAL_USER, chat, { always: [], relevant: [] });
  assert.match(prompt, /imap_mail_\*/);
  assert.match(prompt, /Work \[account: [^\]]+\].*Home \[account: [^\]]+\]/);
  assert.ok(!prompt.includes(userEmail) && !prompt.includes(password));
  const ctx = { userId: LOCAL_USER, chatId: chat.id, chatTitle: chat.title, projectId: null, memoryAllowed: false };
  const reviews = (args = {}) => planAccountReads(search.accountReads!(args, ctx), connections, chat).reviews;
  const [first, second] = reviews();
  assert.ok(first.chatGrant && second.chatGrant && first.chatGrant !== second.chatGrant);
  chat.readGrants = [first.chatGrant];
  assert.equal(reviews({ account: "Work" }).length, 0);
  assert.equal(reviews().length, 1);
  chat.readGrants = [];
  assert.equal(reviews({ account: userEmail }).length, 1);
  chat.readGrants = [first.chatGrant];
  const message = { to: "to@example.test", subject: "Subject", body: "Hello" };
  assert.equal(send.review!(message, ctx).outcome, "refuse");
  const reviewed = send.review!({ ...message, account: "Home" }, ctx);
  assert.equal(reviewed.outcome, "ask");
  assert.equal(reviewed.request.account, "Home (second@example.test)");
  const replacement = await upsertDirectSecretAsync(LOCAL_USER, work);
  assert.equal(replacement.id, initial.id);
  assert.ok(replacement.connectedAt > initial.connectedAt);
  assert.equal(reviews().length, 2);

  const sent: string[] = [];
  t.mock.method(broker.client, "call", async (method: string, params: { accountId: string; connectedAt: number; op: string }) => {
    assert.equal(method, "direct.mailOp");
    assert.equal(params.connectedAt, replacement.connectedAt);
    assert.equal(params.op, "search");
    sent.push(params.accountId);
    return [];
  });
  const session = new RunSession(LOCAL_USER, chat, { provider: "test", id: "test", name: "Test" }, tools);
  t.after(() => session.stop());
  for (const decision of ["deny", "approve"] as const) {
    const pending = session.callTool(decision, search.name, { account: "Work" }, AbortSignal.timeout(3000));
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card?.type === "approval" && card.kind === "read" && card.account?.includes("Work"));
    assert.equal(session.decide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
    assert.equal(session.decide({ partId: card.id, decision, via: "voice" }), true);
    assert.equal((await pending).isError, decision === "deny");
    assert.deepEqual(sent, decision === "deny" ? [] : [replacement.id]);
  }
  assert.equal(reviews({ account: "Home" }).length, 1);
});

function onLine(socket: net.Socket, handle: (line: string) => void) {
  let pending = "";
  socket.on("error", () => socket.destroy());
  socket.on("data", chunk => {
    pending += chunk.toString();
    const lines = pending.split("\r\n");
    pending = lines.pop()!;
    for (const line of lines) handle(line);
  });
}

test("pinned relay verifies IMAP, SMTP over TLS and STARTTLS with SASL credentials and no test message", {
  timeout: 25_000, skip: detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap",
}, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ dataDir });
  t.after(() => broker.close());
  await clearAllDirectSecretsAsync();
  const ca = createTestTlsCa();
  const cert = issueTestDnsCert(ca, [custom.imapHost, custom.smtpHost, "outlook.office365.com", "smtp-mail.outlook.com"]);
  const options = { cert: cert.certPem, key: cert.keyPem };
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([ca.caCertPem]);
  const previous = _setProviderPolicyForTest(() => {});
  t.after(() => { tls.setDefaultCACertificates(roots); _setProviderPolicyForTest(previous); });
  const seen: string[] = [];
  const imap = tls.createServer(options, socket => {
    socket.write("* OK IMAP4rev1 ready\r\n");
    let pendingTag = "";
    onLine(socket, line => {
      const [tag, command, mechanism, token] = line.split(" ");
      if (pendingTag) {
        seen.push("IMAP " + Buffer.from(line, "base64").toString());
        socket.write(`${pendingTag} OK Authenticated\r\n`);
        pendingTag = "";
        return;
      }
      if (command === "CAPABILITY") socket.write("* CAPABILITY IMAP4rev1 SASL-IR AUTH=XOAUTH2 AUTH=PLAIN NAMESPACE\r\n");
      if (command === "AUTHENTICATE") {
        if (mechanism === "PLAIN") {
          pendingTag = tag;
          socket.write("+ \r\n");
          return;
        }
        assert.equal(mechanism, "XOAUTH2");
        seen.push("IMAP " + Buffer.from(token, "base64").toString());
      }
      if (command === "NAMESPACE") socket.write('* NAMESPACE (("" "/")) NIL NIL\r\n');
      if (command === "STATUS") socket.write('* STATUS "INBOX" (MESSAGES 2 UNSEEN 1)\r\n');
      if (command === "LOGOUT") socket.write("* BYE Exit\r\n");
      socket.write(`${tag} OK Done\r\n`);
    });
  });
  const smtp = (socket: tls.TLSSocket) => onLine(socket, line => {
    const [command, , value] = line.split(" ");
    if (command === "EHLO") socket.write("250-Hello\r\n250 AUTH PLAIN XOAUTH2\r\n");
    else if (command === "AUTH") {
      seen.push("SMTP " + Buffer.from(value, "base64").toString());
      socket.write("235 2.7.0 Authenticated\r\n");
    } else if (command === "QUIT") socket.end("221 Bye\r\n");
    else assert.fail("Unexpected SMTP delivery attempt");
  });
  const implicit = tls.createServer(options, socket => { smtp(socket); socket.write("220 Ready\r\n"); });
  let refuseUpgrade = false;
  const upgrade = net.createServer(socket => {
    socket.write("220 Ready\r\n");
    onLine(socket, line => {
      if (line.startsWith("EHLO ")) socket.write("250-Hello\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n");
      else if (line === "STARTTLS") {
        if (refuseUpgrade) { socket.end("454 TLS unavailable\r\n"); return; }
        socket.removeAllListeners("data");
        socket.write("220 Start TLS\r\n");
        smtp(new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext(options) }));
      } else assert.fail("Credentials were sent before STARTTLS");
    });
  });
  const ports = new Map<number, number>();
  for (const [port, server] of [[993, imap], [465, implicit], [587, upgrade]] as const) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    ports.set(port, address.port);
  }

  // The mock maps only validated numeric socket destinations to loopback. The relay,
  // hostname/certificate checks, protocol libraries and authentication all run unchanged.
  const lookup = mockDns(t, () => ["93.184.216.34"]);
  const open = net.createConnection;
  t.mock.method(net, "createConnection", (dest: net.TcpNetConnectOpts) => {
    assert.equal(dest.host, "93.184.216.34");
    const port = ports.get(dest.port);
    assert.ok(port);
    return open({ host: "127.0.0.1", port });
  });
  refuseUpgrade = true;
  await assert.rejects(connectDirectAccount(LOCAL_USER, app, custom), /verify both mail servers/);
  assert.equal(listDirectSecrets(app).length, 0);
  refuseUpgrade = false;
  const { accountId } = await connectDirectAccount(LOCAL_USER, app, custom);
  const [saved] = broker.vault.readBlob<MailTransportAccount[]>(DIRECT_VAULT_KEY)!;
  assert.equal(saved.id, accountId);
  assert.equal(saved.imapHost, custom.imapHost);
  assert.equal(saved.smtpHost, custom.smtpHost);
  assert.equal(saved.password, password);
  assert.equal(listDirectSecrets(app)[0].password, undefined);
  const client = await mailReader(dataDir, app, outlook, "read");
  try {
    await client.connect();
    const status = await client.status("INBOX", { messages: true, unseen: true });
    assert.ok(status && status.messages === 2 && status.unseen === 1);
    await client.logout();
  } finally { client.close(); }
  await verifyMailSubmission(dataDir, app, outlook);
  await verifyMailSubmission(dataDir, app, { ...custom, smtpPort: 465 });
  await assert.rejects(verifyMailSubmission(dataDir, app, { ...custom, smtpHost: "wrong.example.test", smtpPort: 465 }), /cert|hostname|TLS/i);
  assert.equal(lookup.mock.callCount(), 8);
  const plain = `\0${userEmail}\0${password}`;
  const bearer = `user=${userEmail}\x01auth=Bearer ${accessToken}\x01\x01`;
  assert.deepEqual(seen, [`IMAP ${plain}`, `IMAP ${plain}`, `SMTP ${plain}`, `IMAP ${bearer}`, `SMTP ${bearer}`, `SMTP ${plain}`]);
});

test("a wrong Proton Mail Bridge password is told apart from a Bridge that can't be reached", {
  timeout: 25_000, skip: detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap",
}, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ dataDir });
  t.after(async () => { await clearAllDirectSecretsAsync(); broker.close(); });
  await clearAllDirectSecretsAsync();
  // Bridge signs its own certificate, and the person picks that file.
  const bridge = createTestTlsCa("127.0.0.1", { server: true });
  const secureContext = tls.createSecureContext({ cert: bridge.caCertPem, key: bridge.caKeyPem });
  let refuse = true;
  const server = net.createServer(socket => {
    socket.write("* OK [CAPABILITY IMAP4rev1 STARTTLS] Ready\r\n");
    onLine(socket, line => {
      const [tag, command] = line.split(" ");
      if (command !== "STARTTLS") { socket.write(`${tag} OK Done\r\n`); return; }
      socket.removeAllListeners("data");
      socket.write(`${tag} OK Begin TLS\r\n`);
      const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
      onLine(secure, request => {
        const [id, name] = request.split(" ");
        if (name === "CAPABILITY") secure.write(`* CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN\r\n${id} OK Done\r\n`);
        else if (name !== "AUTHENTICATE") secure.write(`${id} OK Done\r\n`);
        else if (refuse) secure.write(`${id} NO [AUTHENTICATIONFAILED] Wrong ${password}\r\n`);
        else secure.destroy();
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connect = () => connectDirectAccount(LOCAL_USER, "proton-mail", {
    email: userEmail, password, bridgeCertificate: bridge.caCertPem, imapPort: address.port, smtpPort: address.port,
  });
  await assert.rejects(connect(), (error: Error) => {
    assert.match(error.message, /^Proton Mail Bridge rejected the sign-in\./);
    assert.doesNotMatch(error.message, /fixture/, "what the server wrote stays out of the message");
    return true;
  });
  // A connection that is lost during the sign-in says nothing about the password.
  refuse = false;
  await assert.rejects(connect(), /^Error: Could not connect to Proton Mail Bridge/);
  assert.equal(listDirectSecrets("proton-mail").length, 0);
});

test("a refused iCloud or Yahoo password asks for an app password", {
  timeout: 25_000, skip: detectProcessSandboxEngine() === "none" && "Requires Seatbelt or bubblewrap",
}, async t => {
  resetUser(LOCAL_USER);
  const broker = startTestBroker({ dataDir });
  t.after(async () => { await clearAllDirectSecretsAsync(); broker.close(); });
  await clearAllDirectSecretsAsync();
  const ca = createTestTlsCa();
  const cert = issueTestDnsCert(ca, ["imap.mail.me.com", "imap.mail.yahoo.com"]);
  const roots = tls.getCACertificates();
  tls.setDefaultCACertificates([ca.caCertPem]);
  const previous = _setProviderPolicyForTest(() => {});
  t.after(() => { tls.setDefaultCACertificates(roots); _setProviderPolicyForTest(previous); });
  const server = tls.createServer({ cert: cert.certPem, key: cert.keyPem }, socket => {
    socket.write("* OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN] Ready\r\n");
    onLine(socket, line => {
      const [tag, command] = line.split(" ");
      socket.write(command === "AUTHENTICATE" ? `${tag} NO [AUTHENTICATIONFAILED] Wrong ${password}\r\n` : `${tag} OK Done\r\n`);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  mockDns(t, () => ["93.184.216.34"]);
  const open = net.createConnection;
  t.mock.method(net, "createConnection", (dest: net.TcpNetConnectOpts) => {
    assert.equal(dest.port, 993);
    return open({ host: "127.0.0.1", port: address.port });
  });
  for (const [mailApp, expected] of [
    ["icloud-mail", /^iCloud Mail rejected the sign-in\. .*App-Specific Password/],
    ["yahoo-mail", /^Yahoo Mail rejected the sign-in\. .*App Password/],
  ] as const) {
    await assert.rejects(connectDirectAccount(LOCAL_USER, mailApp, { email: userEmail, password }), (error: Error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /fixture/, "what the server wrote stays out of the message");
      return true;
    });
    assert.equal(listDirectSecrets(mailApp).length, 0);
  }
});
