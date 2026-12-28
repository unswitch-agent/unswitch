import { fileTarget } from "../server/files/target.mjs";
import { realpathSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import assert from "node:assert/strict";
import ICAL from "ical.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

const dataDir = mkdtempSync(path.join(os.tmpdir(), "unswitch-direct-"));
process.env.UNSWITCH_DATA_DIR = dataDir;

const { buildICloudCalendarTools, buildVEventIcs, veventComponents } = await import("../server/connectors/direct/caldav.ts");
const { assertSafeICloudUrl } = await import("../server/connectors/direct/caldav-url.ts");
const { buildDirectMailTools, validateLoopbackHost } = await import("../server/connectors/direct/mail.ts");
const { parseSafeRecipients } = await import("../shared/mail-address.ts");
const { resolveMailEndpoints, validateMailHeaderValue, validateMessageId } = await import("../server/connectors/direct/mail-rules.ts");
const {
  MAX_INLINE_MAIL_BYTES,
  readMailBodies,
  readMailBody,
  buildSmtpTransportOptions,
} = await import("../server/broker/direct-mail-transport.ts");
const { parseReadUids } = await import("../server/connectors/direct/mail-rules.ts");
const { pickRicherEmailBody } = await import("../server/html-text.ts");
const { buildICloudDriveTools } = await import("../server/connectors/direct/icloud-drive.ts");
const {
  clearAllDirectSecretsAsync,
  listDirectSecrets,
  removeDirectAccountAsync,
  setDirectAccountAliasAsync,
  upsertDirectSecretAsync,
} = await import("../server/connectors/direct/store.ts");
const { clearConnections } = await import("../server/connectors/composio/status.ts");
const { listExtensions } = await import("../server/core/plugins.ts");
const { unshareable } = await import("../server/files/grants.ts");
const { buildSystemPrompt } = await import("../server/engine/prompt.ts");
const { flush, LOCAL_USER, resetUser, user } = await import("../server/store/db.ts");
const { startTestBroker } = await import("./helpers/broker-harness.ts");

const broker = startTestBroker({ dataDir });

after(async () => {
  await clearAllDirectSecretsAsync().catch(() => undefined);
  broker.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("direct local connectors (iCloud, Proton Mail, Yahoo Mail)", () => {
  it("stores credentials strictly in vault.enc, supports multiple accounts, and survives Composio sign-out", async () => {
    resetUser(LOCAL_USER);
    await clearAllDirectSecretsAsync();

    const work = await upsertDirectSecretAsync(LOCAL_USER, {
      app: "icloud-mail",
      email: "alice@icloud.com",
      password: "super-secret-apple-app-pass",
      alias: "Personal",
    });
    const second = await upsertDirectSecretAsync(LOCAL_USER, {
      app: "icloud-mail",
      email: "family@icloud.com",
      password: "second-secret-apple-app-pass",
      alias: "Family",
    });

    const conn = user(LOCAL_USER).connections.find((c) => c.app === "icloud-mail")!;
    assert.equal(conn.state, "ready");
    assert.equal(conn.connector, "direct");
    assert.equal(conn.accounts?.length, 2);
    assert.equal(conn.account, "Personal (alice@icloud.com), Family (family@icloud.com)");

    // Ensure passwords NEVER leak into state.json.
    flush();
    const stateRaw = readFileSync(path.join(dataDir, "state.json"), "utf8");
    assert.equal(stateRaw.includes("super-secret-apple-app-pass"), false);
    assert.equal(stateRaw.includes("second-secret-apple-app-pass"), false);

    // Signing out of Composio must NOT wipe direct local accounts.
    clearConnections(LOCAL_USER);
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "icloud-mail")?.state, "ready");
    assert.equal(listDirectSecrets("icloud-mail").length, 2);

    // Renaming and removing individual accounts works cleanly.
    assert.equal(await setDirectAccountAliasAsync(LOCAL_USER, "icloud-mail", work.id, "Main"), true);
    assert.match(user(LOCAL_USER).connections.find((c) => c.app === "icloud-mail")!.account!, /Main \(alice@icloud\.com\)/);

    assert.equal(await removeDirectAccountAsync(LOCAL_USER, "icloud-mail", second.id), true);
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "icloud-mail")?.accounts?.length, 1);

    assert.equal(await removeDirectAccountAsync(LOCAL_USER, "icloud-mail", work.id), true);
    assert.equal(user(LOCAL_USER).connections.find((c) => c.app === "icloud-mail")?.state, "needs-setup");
  });

  it("enforces hardcoded TLS endpoints for iCloud/Yahoo and strict loopback-only host for Proton Bridge", () => {
    const icloud = resolveMailEndpoints("icloud-mail", { imapHost: "evil.example", imapPort: 1234 });
    assert.equal(icloud.imapHost, "imap.mail.me.com");
    assert.equal(icloud.imapPort, 993);
    assert.equal(icloud.smtpHost, "smtp.mail.me.com");
    assert.equal(icloud.smtpPort, 587);
    assert.equal(icloud.allowSelfSignedLoopback, false);

    const yahoo = resolveMailEndpoints("yahoo-mail", { imapHost: "evil.example", imapPort: 1234 });
    assert.equal(yahoo.imapHost, "imap.mail.yahoo.com");
    assert.equal(yahoo.imapPort, 993);
    assert.equal(yahoo.smtpHost, "smtp.mail.yahoo.com");
    assert.equal(yahoo.smtpPort, 465);
    assert.equal(yahoo.allowSelfSignedLoopback, false);

    const proton = resolveMailEndpoints("proton-mail", { imapHost: "127.0.0.1", imapPort: 1144, smtpHost: "localhost", smtpPort: 1026 });
    assert.equal(proton.imapHost, "127.0.0.1");
    assert.equal(proton.imapPort, 1144);
    assert.equal(proton.smtpHost, "localhost");
    assert.equal(proton.smtpPort, 1026);
    assert.equal(proton.allowSelfSignedLoopback, true);

    assert.throws(() => validateLoopbackHost("proton.evil.example"), /loopback/i);
    assert.throws(() => validateLoopbackHost("10.0.0.5"), /loopback/i);
    assert.throws(() => resolveMailEndpoints("proton-mail", { imapPort: 99999 }), /port/i);

    // iCloud Mail SMTP (port 587) MUST enforce requireTLS: true and rejectUnauthorized: true.
    const icloudSmtp = buildSmtpTransportOptions("icloud-mail", {
      id: "ic1",
      app: "icloud-mail",
      email: "alice@icloud.com",
      password: "app-pw",
      connectedAt: 1,
    });
    assert.equal(icloudSmtp.secure, false);
    assert.equal(icloudSmtp.requireTLS, true);
    assert.equal(icloudSmtp.tls.rejectUnauthorized, true);

    assert.throws(() => buildSmtpTransportOptions("proton-mail", { id: "p", app: "proton-mail", email: "user@localhost", password: "fixture", connectedAt: 1 }), /certificate/);
    const protonSmtp = buildSmtpTransportOptions("proton-mail", {
      id: "pr1",
      bridgeCertificate: rootCertificates[0],
      app: "proton-mail",
      email: "alice@proton.me",
      password: "pw",
      connectedAt: 1,
    });
    assert.equal(protonSmtp.requireTLS, true);
    assert.equal(protonSmtp.tls.rejectUnauthorized, true);
    const pin = protonSmtp.tls.checkServerIdentity!;
    assert.equal(pin("localhost", { fingerprint256: new X509Certificate(rootCertificates[0]).fingerprint256 } as never), undefined);
    assert.ok(pin("localhost", { fingerprint256: new X509Certificate(rootCertificates[1]).fingerprint256 } as never) instanceof Error);
  });

  it("fetches only bounded inline mail text and leaves attachment contents on the IMAP server", async () => {
    const fixture = (size: number) => ({
      mailbox: { uidValidity: 3n },
      async fetchOne(_uid: string, query: unknown) {
        assert.deepEqual(query, { envelope: true, bodyStructure: true });
        return { envelope: { subject: "Fixture" }, bodyStructure: { type: "multipart/mixed", childNodes: [
          { type: "text/plain", part: "1" }, { type: "text/plain", part: "2", disposition: "attachment", dispositionParameters: { filename: "notes.txt" } },
        ] } };
      },
      async download(_uid: string, part: string, options: { maxBytes: number }) {
        assert.equal(part, "1");
        assert.equal(options.maxBytes, MAX_INLINE_MAIL_BYTES + 1);
        return { content: Readable.from([Buffer.alloc(size, 97)]) };
      },
    });
    await assert.rejects(readMailBody(fixture(3) as never, 1, "2"), /Mailbox changed/);
    const result = await readMailBody(fixture(3) as never, 1, "3");
    assert.equal(result.text, "aaa");
    assert.equal(result.attachments[0].filename, "notes.txt");
    await assert.rejects(readMailBody(fixture(MAX_INLINE_MAIL_BYTES + 1) as never, 1, "3"), /2 MiB/);

    // 600 KB HTML email succeeds cleanly now (previously failed at 512 KiB).
    const bigHtml = `<html><body><p>${"X".repeat(600 * 1024)}</p></body></html>`;
    const bigResult = await readMailBody({
      mailbox: { uidValidity: 3n },
      async fetchOne() {
        return { envelope: { subject: "Big Newsletter" }, bodyStructure: { type: "text/html", part: "1" } };
      },
      async download() {
        return { content: Readable.from([Buffer.from(bigHtml, "utf8")]) };
      },
    } as never, 1, "3");
    assert.equal(bigResult.html, bigHtml);

    // windows-1252 charset decodes accented characters accurately, and named inline text/html is not misclassified as attachment.
    const latinBytes = Buffer.from([0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x3c, 0x2f, 0x70, 0x3e]); // "<p>café €</p>" in windows-1252
    const charsetResult = await readMailBody({
      mailbox: { uidValidity: 3n },
      async fetchOne() {
        return {
          envelope: { subject: "Windows-1252 inline HTML" },
          bodyStructure: {
            type: "multipart/mixed",
            childNodes: [
              { type: "text/html", part: "1", disposition: "inline", parameters: { name: "body.html", charset: "windows-1252" } },
              { type: "application/pdf", part: "2", parameters: { name: "statement.pdf" } },
            ],
          },
        };
      },
      async download(_uid: string, part: string) {
        assert.equal(part, "1");
        return { content: Readable.from([latinBytes]) };
      },
    } as never, 1, "3");
    assert.equal(charsetResult.html, "<p>café €</p>");
    assert.deepEqual(charsetResult.attachments.map((a) => a.filename), ["statement.pdf"]);

    assert.equal(
      pickRicherEmailBody("View this email in your browser.", "EL | → | 18.41% | DDOG | → | 18.05%"),
      "EL | → | 18.41% | DDOG | → | 18.05%",
    );
  });

  it("validates single and batched mail read UIDs and isolates recoverable per-message errors", async () => {
    assert.deepEqual(parseReadUids({ uid: 7 }), [7]);
    assert.deepEqual(parseReadUids({ uids: [9, 7, 9, 12] }), [9, 7, 12]);
    assert.deepEqual(parseReadUids({ uid: 5, uids: [5, 8] }), [5, 8]);
    assert.throws(() => parseReadUids({}), /valid positive message UID/);
    assert.throws(() => parseReadUids({ uids: "1,2" }), /list of positive message UIDs/);
    assert.throws(() => parseReadUids({ uids: [0] }), /valid positive message UID/);
    assert.throws(() => parseReadUids({ uids: Array.from({ length: 11 }, (_, i) => i + 1) }), /at most 10/);

    const batchClient = {
      mailbox: { uidValidity: 3n },
      async fetchOne(uid: string) {
        if (uid === "2") return null;
        return {
          envelope: { subject: `Message ${uid}` },
          bodyStructure: { type: "text/plain", part: "1" },
        };
      },
      async download(uid: string) {
        if (uid === "3") return { content: Readable.from([Buffer.alloc(MAX_INLINE_MAIL_BYTES + 1, 97)]) };
        return { content: Readable.from([Buffer.from(`Body ${uid}`, "utf8")]) };
      },
    };
    const entries = await readMailBodies(batchClient as never, [1, 2, 3], "3");
    assert.equal(entries.length, 3);
    assert.equal(entries[0].ok, true);
    if (entries[0].ok) assert.equal(entries[0].message.text, "Body 1");
    assert.deepEqual(entries[1], { uid: 2, ok: false, error: "Message unavailable." });
    assert.deepEqual(entries[2], { uid: 3, ok: false, error: "Message text exceeds the 2 MiB limit." });

    await assert.rejects(readMailBodies(batchClient as never, [1], "99"), /Mailbox changed/);
  });

  it("redacts JWT links in direct mail single/batch reads and isolates a sibling containing a raw API key", async (t) => {
    const { credentialFinding } = await import("../server/disclosure/precheck.ts");
    const { resolveMailLink } = await import("../server/connectors/mail-links.ts");
    const { _setBrokerClientForTest } = await import("../server/broker/client.ts");
    const state = resetUser(LOCAL_USER);
    const conn = state.connections.find(c => c.app === "icloud-mail")!;
    conn.readPolicy = "allow";
    await upsertDirectSecretAsync(LOCAL_USER, {
      app: "icloud-mail",
      email: "alex@icloud.test",
      alias: "Primary",
      password: "fixture-pw-1",
    });

    const b64u = (v: string) => Buffer.from(v).toString("base64url");
    const jwt = [b64u('{"alg":"HS256"}'), b64u('{"sub":"survey_fixture"}'), b64u("A1b2C3d4E5f6G7h8I9j0K1l2")].join(".");
    const jwtUrl = `https://survey.example.test/invite?loginToken=${jwt}`;
    const apiKey = ["sk-", "proj-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4"].join("");
    const msg1 = {
      from: "research@example.test",
      to: "alex@icloud.test",
      subject: "Survey invite",
      date: "2026-12-22T09:00:00Z",
      text: `Please open ${jwtUrl}`,
      html: `<p><a href="${jwtUrl}">Open survey</a></p>`,
      attachments: [],
      uidValidity: "3",
    };
    const msg2 = {
      from: "ops@example.test",
      to: "alex@icloud.test",
      subject: "Leaked key",
      date: "2026-12-22T09:01:00Z",
      text: `Here is ${apiKey}`,
      html: "",
      attachments: [],
      uidValidity: "3",
    };
    const msg3 = {
      from: "team@example.test",
      to: "alex@icloud.test",
      subject: "Clean note",
      date: "2026-12-22T09:02:00Z",
      text: "Basic PartnerQ/Advisory meeting at 3pm.",
      html: "",
      attachments: [],
      uidValidity: "3",
    };

    const broker = _setBrokerClientForTest({
      call: async (method: string, params: Record<string, unknown>) => {
        assert.equal(method, "direct.mailOp");
        if (params.op === "read") return msg1;
        if (params.op === "readBatch") {
          return [
            { uid: 1, ok: true, message: msg1 },
            { uid: 2, ok: true, message: msg2 },
            { uid: 3, ok: true, message: msg3 },
          ];
        }
        throw new Error(`Unexpected op: ${String(params.op)}`);
      },
    } as never);
    t.after(() => _setBrokerClientForTest(broker));

    const readTool = buildDirectMailTools("icloud-mail").find(tool => tool.name === "icloud_mail_read")!;
    const runIdentity = {};
    const ctx = {
      userId: LOCAL_USER,
      chatId: "direct-mail-jwt",
      chatTitle: "Inbox",
      projectId: null,
      runIdentity,
      memoryAllowed: true,
      privateDataRead: false,
      externalUntrustedRead: false,
    };

    const single = await readTool.run({ uid: 1, uid_validity: "3" }, ctx);
    assert.equal(credentialFinding(single.text), undefined);
    assert.equal(single.text.includes(jwt), false);
    const ref = single.text.match(/@mail:[a-f0-9]+/)?.[0];
    assert.ok(ref);
    assert.equal(resolveMailLink(ctx, ref), jwtUrl);

    const batch = await readTool.run({ uids: [1, 2, 3], uid_validity: "3" }, ctx);
    assert.equal(credentialFinding(batch.text), undefined);
    assert.equal(batch.text.includes(jwt), false);
    assert.equal(batch.text.includes(apiKey), false);
    assert.match(batch.text, /Survey invite/);
    assert.match(batch.text, /Message body withheld because it contains text that looks like a credential or secret/);
    assert.match(batch.text, /Basic PartnerQ\/Advisory meeting at 3pm\./);
  });

  it("blocks CRLF header injection, RFC 5322 address group smuggling, and builds safe RFC 822 drafts", async () => {
    assert.throws(() => validateMailHeaderValue("Hello\r\nBcc: evil@attacker.test", "subject"), /line breaks/i);
    assert.throws(() => validateMailHeaderValue("Null\0Byte", "subject"), /line breaks|control/i);
    assert.throws(() => parseSafeRecipients("alice@example.com\r\nBcc: spy@evil.test", "to", true), /line breaks/i);
    assert.throws(() => parseSafeRecipients("Team: alice@example.com, spy@evil.test;", "to", true), /group syntax/i);
    assert.throws(() => validateMessageId("<bad\r\nid@example.com>"), /line breaks/i);
    assert.throws(() => validateMessageId("not-a-msgid"), /Message-ID/i);

    assert.deepEqual(parseSafeRecipients("Alice <alice@example.com>, bob@example.com", "to", true), [
      { name: "Alice", address: "alice@example.com" },
      { name: "", address: "bob@example.com" },
    ]);
    assert.equal(validateMessageId("<msg-123@example.com>"), "<msg-123@example.com>");

    const { rawMail } = await import("../server/broker/mail-submission.ts");
    const raw = await rawMail({
      from: "alice@icloud.com",
      to: parseSafeRecipients("bob@example.com", "to", true),
      cc: parseSafeRecipients("carol@example.com", "cc"),
      bcc: parseSafeRecipients("dave@example.com", "bcc"),
      subject: "Quarterly Update",
      text: "Hi Bob,\nHere are the numbers.",
      attachments: [{ filename: "numbers.csv", contentType: "text/csv", content: Buffer.from("a,b\n1,2\n") }],
    });
    const text = raw.toString("utf8");
    assert.match(text, /^From: alice@icloud\.com\r\n/m);
    assert.match(text, /^To: bob@example\.com\r\n/m);
    assert.match(text, /^Cc: carol@example\.com\r\n/m);
    assert.match(text, /^Subject: Quarterly Update\r\n/m);
    assert.match(text, /^Bcc: dave@example\.com\r\n/m, "a draft keeps its blind copies");
    assert.match(text, /filename=numbers\.csv[\s\S]*YSxiCjEsMgo=/);
  });

  it("validates iCloud CalDAV URLs strictly to *.icloud.com HTTPS and round-trips VEVENT .ics payloads", () => {
    assert.equal(assertSafeICloudUrl("/12345/principal/"), "https://caldav.icloud.com/12345/principal/");
    assert.equal(assertSafeICloudUrl("https://p22-caldav.icloud.com:443/12345/calendars/"), "https://p22-caldav.icloud.com/12345/calendars/");
    assert.throws(() => assertSafeICloudUrl("http://caldav.icloud.com/123"), /non-HTTPS/i);
    assert.throws(() => assertSafeICloudUrl("https://evil.example.com/123"), /unexpected host/i);
    assert.throws(() => assertSafeICloudUrl("https://icloud.com.evil.example/123"), /unexpected host/i);

    const ics = buildVEventIcs({
      uid: "evt-1@unswitch",
      title: "Design review, Q3",
      start: "2026-06-15T14:00:00Z",
      end: "2026-06-15T15:00:00Z",
      location: "Room 4B",
      description: "Walk through roadmap\nBring slides",
      attendees: ["bob@example.com"],
      organizerEmail: "alice@icloud.com",
    });
    const parsed = veventComponents(ics).map(component => new ICAL.Event(component));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].uid, "evt-1@unswitch");
    assert.equal(parsed[0].summary, "Design review, Q3");
    assert.equal(parsed[0].startDate.toString(), "2026-06-15T14:00:00Z");
    assert.equal(parsed[0].endDate.toString(), "2026-06-15T15:00:00Z");
    assert.equal(parsed[0].location, "Room 4B");
    assert.equal(parsed[0].description, "Walk through roadmap\nBring slides");
    assert.deepEqual(parsed[0].attendees.map(attendee => attendee.getFirstValue()), ["mailto:bob@example.com"]);
  });

  it("permits ~/Library/Mobile Documents/com~apple~CloudDocs while keeping other ~/Library paths blocked", () => {
    const home = os.homedir();
    const cloudDocs = path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
    const notesContainer = path.join(home, "Library", "Mobile Documents", "com~apple~Notes");
    const mailDir = path.join(home, "Library", "Mail");

    assert.equal(unshareable(cloudDocs), null);
    assert.equal(unshareable(path.join(cloudDocs, "Projects")), null);
    assert.notEqual(unshareable(notesContainer), null);
    assert.notEqual(unshareable(mailDir), null);
  });

  it("gates direct mail/calendar/drive actions cleanly, enforces multi-account clarity, and unlocks equivalent skills", async () => {
    resetUser(LOCAL_USER);
    await clearAllDirectSecretsAsync();

    await upsertDirectSecretAsync(LOCAL_USER, { app: "proton-mail", email: "alice@proton.me", password: "pw1", alias: "Private" });
    await upsertDirectSecretAsync(LOCAL_USER, { app: "proton-mail", email: "work@proton.me", password: "pw2", alias: "Work" });
    await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-calendar", email: "alice@icloud.com", password: "pw3" });

    // Equivalent skills unlock when Proton Mail + iCloud Calendar are ready (even without Gmail / Google Calendar).
    user(LOCAL_USER).enabledExtensions["inbox-triage"] = true;
    user(LOCAL_USER).enabledExtensions["meeting-prep"] = true;
    const exts = listExtensions(LOCAL_USER);
    assert.equal(exts.find((e) => e.id === "inbox-triage")?.state, "ready");
    assert.equal(exts.find((e) => e.id === "meeting-prep")?.state, "ready");

    // Sending from a multi-account direct mail app without specifying `account` refuses cleanly.
    const protonTools = buildDirectMailTools("proton-mail");
    const sendTool = protonTools.find((t) => t.name === "proton_mail_send")!;
    const ctx = { userId: LOCAL_USER, chatId: "c1", chatTitle: "T", projectId: null, memoryAllowed: false };
    const ambiguous = sendTool.review!({ to: "bob@example.com", subject: "Hi", body: "Hello" }, ctx);
    assert.equal(ambiguous.outcome, "refuse");
    assert.match(ambiguous.reason, /Multiple Proton Mail accounts/);

    // Specifying `account` builds an approval card with the resolved human label and includes in_reply_to.
    const clear = sendTool.review!(
      { to: "bob@example.com", subject: "Hi", body: "Hello", in_reply_to: "<prev-1@example.com>", account: "Work" },
      ctx,
    );
    assert.equal(clear.outcome, "ask");
    assert.equal(clear.request.account, "Work (work@proton.me)");
    assert.ok(clear.request.fields.some((f) => f.value === "<prev-1@example.com>"));

    // iCloud Calendar create with attendees classifies as "invite".
    const calTools = buildICloudCalendarTools();
    const createEvt = calTools.find((t) => t.name === "icloud_calendar_create_event")!;
    const calAccount = user(LOCAL_USER).connections.find(c => c.app === "icloud-calendar")!.accounts![0];
    const inviteReview = createEvt.review!(
      { title: "Sync", start: "2026-06-15T14:00:00Z", end: "2026-06-15T14:30:00Z", attendees: ["bob@example.com"] },
      { ...ctx, reviewedTarget: JSON.stringify({ accountId: calAccount.id, connectedAt: calAccount.connectedAt, name: "Home", url: "https://caldav.icloud.com/home/" }) },
    );
    assert.equal(inviteReview.outcome, "ask");
    assert.equal(inviteReview.request.kind, "invite");

    // iCloud Drive refuses shell scripts even under "write" access.
    const driveRoot = mkdtempSync(path.join(os.tmpdir(), "unswitch-icloud-drive-"));
    try {
      mkdirSync(path.join(driveRoot, "scripts"), { recursive: true });
      writeFileSync(path.join(driveRoot, "notes.md"), "hello");
      await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-drive", folderPath: driveRoot, alias: "iCloud" });
      user(LOCAL_USER).connections.find((c) => c.app === "icloud-drive")!.access = "write";
      const driveTools = buildICloudDriveTools();
      const writeTool = driveTools.find((t) => t.name === "icloud_drive_write")!;

      const plainReview = writeTool.review!({ path: "notes.md", content: "updated" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(realpathSync(driveRoot), "notes.md"))) });
      assert.equal(plainReview.outcome, "allow");

      const scriptReview = writeTool.review!({ path: "scripts/run.sh", content: "#!/bin/sh\necho hi" }, { ...ctx, reviewedTarget: JSON.stringify(fileTarget(path.join(realpathSync(driveRoot), "scripts/run.sh"))) });
      assert.equal(scriptReview.outcome, "refuse");
    } finally {
      rmSync(driveRoot, { recursive: true, force: true });
    }

    // System prompt mentions directly connected apps even when Composio is signed out.
    const chat = {
      id: "c1",
      title: "Test",
      projectId: null,
      model: null,
      pinned: false,
      memoryPaused: false,
      running: false,
      waiting: null,
      preview: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const prompt = buildSystemPrompt(user(LOCAL_USER), LOCAL_USER, chat, { always: [], relevant: [] });
    assert.match(prompt, /Directly connected apps \(Proton Mail, iCloud Calendar, iCloud Drive\)/);
    assert.match(prompt, /Proton Mail: connected \(2 accounts: Private \[account: [^\]]+\]; Work \[account: [^\]]+\]\)/);
    assert.equal(prompt.includes("alice@proton.me"), false, "system prompt minimizes raw email addresses");
    assert.equal(prompt.includes("work@proton.me"), false, "system prompt minimizes raw email addresses");
  });
});

describe("iCloud Calendar delete only reaches events this app has listed", () => {
  it("refuses a calendar address, an unlisted event and anything appended, and shows the event's real title", async () => {
    const { assertICloudEventUrl } = await import("../server/connectors/direct/caldav-url.ts");
    const calendar = "https://p22-caldav.icloud.com/12345/calendars/home/";
    const event = `${calendar}ABC-123.ics`;

    // A calendar (a folder address) is never an event: deleting it would delete everything in it.
    assert.throws(() => assertICloudEventUrl(calendar), /single calendar event/);
    assert.throws(() => assertICloudEventUrl("https://p22-caldav.icloud.com/12345/calendars/"), /single calendar event/);
    assert.throws(() => assertICloudEventUrl(`${event}?x=1`), /single calendar event/);
    assert.throws(() => assertICloudEventUrl(`${event}/`), /single calendar event/);
    assert.throws(() => assertICloudEventUrl("https://evil.example.com/a.ics"), /unexpected host/i);
    assert.equal(assertICloudEventUrl(event), event);

    const del = buildICloudCalendarTools().find((t) => t.name === "icloud_calendar_delete_event")!;
    const ctx = { userId: LOCAL_USER, chatId: "c", chatTitle: "t", projectId: null, memoryAllowed: false } as never;
    const refused = del.review!({ event_href: calendar, title: "Old lunch" }, ctx);
    assert.equal(refused.outcome, "refuse");
    const unlisted = del.review!({ event_href: `${calendar}NEVER-LISTED.ics`, title: "Old lunch" }, ctx);
    assert.equal(unlisted.outcome, "refuse");
  });
});
