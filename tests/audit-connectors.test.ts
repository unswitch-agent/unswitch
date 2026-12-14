import assert from "node:assert/strict";
import { it } from "node:test";
import { execFileSync } from "node:child_process";
import type { Chat } from "../shared/types.ts";
import { parseSafeRecipients, formatRecipients } from "../shared/mail-address.ts";
import { hasStandingGrant, standingGrant } from "../shared/standing-grants.ts";
import { htmlText } from "../server/html-text.ts";
import { parseDuckDuckGoHtml } from "../server/tools/web.ts";
import { addressesNeedReview, judge, setOtherApp } from "../server/connectors/access.ts";
import { composioSpecs, reviewFor } from "../server/connectors/composio/index.ts";
import { inlineReadPreview } from "../server/connectors/composio/read-references.ts";
import { applyConnectionStates } from "../server/connectors/composio/status.ts";
import { buildSingleActionCard } from "../server/connectors/review-card.ts";
import { assertReviewedPlacement, mailPlacement, changeMessage } from "../server/connectors/direct/imap-operations.ts";
import type { ImapFlow } from "imapflow";
import { DATA_DIR, flush, LOCAL_USER, resetUser, user } from "../server/store/db.ts";

it("uses provider toolkit identity and the first operation word for unlisted tools", () => {
  resetUser(LOCAL_USER);
  applyConnectionStates(LOCAL_USER, { items: [{ toolkit: "fixture" }, { toolkit: "fixture_mail" }, { toolkit: "gmail_archive" }] });
  setOtherApp(LOCAL_USER, "fixture_mail", "read");
  setOtherApp(LOCAL_USER, "gmail_archive", "off");
  const check = (slug: string) => judge(LOCAL_USER, [{ slug, args: {} }])[0].verdict;
  assert.equal(check("FIXTURE_MAIL_LIST_CONTACTS"), "refuse");
  for (const word of ["FOLLOW", "VOID", "REFUND", "TRANSITION", "MUTE"]) assert.equal(check("FIXTURE_MAIL_GET_" + word), "refuse");
  assert.equal(check("FIXTURE_MAIL_ITEMS_LIST"), "refuse");
  assert.equal(check("UNKNOWN_LIST_RECORDS"), "ask");
  assert.equal(check("GMAIL_ARCHIVE_LIST_MESSAGES"), "refuse");
});

it("requires review for untyped address forms and uninspectable arguments", () => {
  for (const url of ["//docs.example.test", "docs.example.test/a", "docs.example.test"]) {
    assert.equal(addressesNeedReview({ callbackUrl: url }, {}), true);
    assert.equal(addressesNeedReview({ callbackUrl: url }, { userRequestText: "Open " + url }), false);
  }
  assert.equal(addressesNeedReview([[[[[[[{ title: "fixture" }]]]]]]], {}), true);
});

it("renders the same recipient objects that mail delivery accepts", () => {
  const recipients = parseSafeRecipients("Ada <ada@example.test>, sam@example.test", "to");
  assert.deepEqual(parseSafeRecipients(recipients, "to"), recipients);
  assert.equal(formatRecipients(recipients), "Ada <ada@example.test>, sam@example.test");
  for (const name of ["A(da)", "A[da]", "A@da", "A\\da"]) assert.throws(() => parseSafeRecipients(name + " <ada@example.test>", "to"));
});

it("shows each top-level action field, distinguishes harness labels, and flags mixed-script domains", () => {
  const card = buildSingleActionCard({ kind: "share", app: "mcp", targetName: "Fixture", actionLabel: "Share", args: {
    ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["item" + i, i])),
    Account: "other", acl: { role: "member" }, host: "cаt.example", ["a".repeat(90)]: "last", spacer: "a" + " ".repeat(10) + "b",
  } });
  assert.equal(card.fields.filter(f => f.label.startsWith("Item")).length, 24);
  assert.ok(card.fields.some(f => f.label === "Argument · Account"));
  assert.ok(card.fields.every(f => f.label.length <= 80));
  assert.ok(card.fields.some(f => /mixed-script.*xn--/.test(f.value)));
  assert.ok(card.fields.some(f => f.value === "a⟨10 blanks⟩b"));
});

it("binds grants to one account and connection, and keeps drafts separate from ordinary write grants", async () => {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER), conn = state.connections.find(c => c.app === "gmail")!;
  Object.assign(conn, { state: "ready", access: "ask", accounts: ["a", "b"].map(id => ({ id, composioId: id, status: "active", label: id, connectedAt: 42 })) });
  assert.equal(standingGrant(conn, "send", "a"), undefined, "send cannot hold a standing grant");
  const grant = standingGrant(conn, "write", "a")!;
  conn.standing.push(grant);
  assert.equal(hasStandingGrant(conn, standingGrant(conn, "write", "a")), true);
  assert.equal(hasStandingGrant(conn, standingGrant(conn, "write", "b")), false);
  conn.accounts![0].connectedAt = 43;
  assert.equal(hasStandingGrant(conn, standingGrant(conn, "write", "a")), false);
  conn.access = "write";
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const tool = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }], async () =>
    ({ text: "Saved", structured: { data: { results: [{ tool_slug: "GMAIL_CREATE_EMAIL_DRAFT", response: { successful: true, data: { id: "fixture-draft" } } }] } } })).find(s => s.name === batch)!;
  const ctx = { userId: LOCAL_USER, chatId: "fixture-chat", chatTitle: "Draft", memoryAllowed: false, projectId: null };
  state.chats.push({ id: ctx.chatId } as Chat);
  const operation = (slug: string, args: Record<string, unknown>, account = "a") => ({ tools: [{ tool_slug: slug, account, arguments: args }] });
  const create = operation("GMAIL_CREATE_EMAIL_DRAFT", { to: "ada@example.test", subject: "Meeting" });
  for (const slug of ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT"]) {
    const review = reviewFor(LOCAL_USER, operation(slug, {}));
    assert.ok(review.outcome === "ask" && !review.grant);
    assert.deepEqual(review.sensitiveGrants?.map(g => g.sensitive), [{ effect: "draft", target: null }]);
  }
  await tool.run(create, { ...ctx, reviewedTarget: await tool.targetIdentity!(create, ctx) });
  const send = operation("GMAIL_SEND_DRAFT", { draft_id: "fixture-draft" });
  assert.equal(tool.review!(send, ctx).outcome, "refuse");
  await assert.rejects(async () => tool.run(send, ctx), /draft version/);
});

it("retires account grants across disconnects and restarts", t => {
  t.mock.method(Date, "now", () => 1_700_000_000_000);
  resetUser(LOCAL_USER);
  const conn = user(LOCAL_USER).connections.find(c => c.app === "gmail")!;
  const status = (active: boolean) => applyConnectionStates(LOCAL_USER, { toolkit: "gmail", accounts: [
    { connected_account_id: "fixture", email: "one@example.test", is_active: active, connected_at: 42 },
  ] });
  status(true);
  const original = standingGrant(conn, "write", "fixture")!;
  assert.ok(original);
  conn.standing.push(original);
  status(false);
  flush();
  // Restart from the disconnected state after a clock adjustment and an identical provider timestamp.
  const restored = execFileSync(process.execPath, ["--import", "tsx", "--import", "./tests/disposable-keyring.mjs", "--input-type=module", "-e", `
    import { applyConnectionStates } from "./server/connectors/composio/status.ts";
    import { LOCAL_USER, user } from "./server/store/db.ts";
    Date.now = () => 1699999999000;
    applyConnectionStates(LOCAL_USER, { toolkit: "gmail", accounts: [
      { connected_account_id: "fixture", email: "one@example.test", is_active: true, connected_at: 42 },
    ] });
    process.stdout.write(String(user(LOCAL_USER).connections.find(c => c.app === "gmail").accounts[0].connectedAt));
  `], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: DATA_DIR, UNSWITCH_DATA_DIR: DATA_DIR } });
  assert.ok(Number(restored) > original.connectedAt);
  status(true); status(true);
  assert.deepEqual(conn.standing, []);
  assert.notEqual(standingGrant(conn, "send", "fixture")?.connectedAt, original.connectedAt);
});

it("sends only schema and toolkit identifiers and keeps payload paths out of offload handling", async () => {
  resetUser(LOCAL_USER);
  const sent: unknown[] = [];
  const specs = composioSpecs(LOCAL_USER, ["COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_GET_TOOL_SCHEMAS"].map(name =>
    ({ name, inputSchema: { type: "object", properties: { toolkits: { type: "array" }, action: { enum: ["list"] } } } })), async (_, args) => { sent.push(args); return { text: "", structured: {} }; });
  const ctx = { userId: LOCAL_USER, chatId: "c", chatTitle: "", projectId: null, memoryAllowed: false };
  const manage = specs.find(s => s.name === "COMPOSIO_MANAGE_CONNECTIONS")!;
  await manage.run({ toolkits: ["gmail"], note: "fixture" }, ctx);
  await manage.run({ toolkits: ["GOOGLECONTACTS"], note: "fixture" }, ctx);
  await manage.run({ app: "Slack" }, ctx);
  await specs.find(s => s.name === "COMPOSIO_GET_TOOL_SCHEMAS")!.run({ tool_slugs: ["GMAIL_GET_DRAFT"], note: "fixture" }, ctx);
  assert.deepEqual(sent, [{ action: "list", toolkits: ["gmail"] }, { action: "list", toolkits: ["googlecontacts"] }, { action: "list", toolkits: ["slack"] }, { tool_slugs: ["GMAIL_GET_DRAFT"] }]);
  // F13: unlisted toolkits ask for review until discovered/known; known built-in and discovered toolkits auto-allow in a clean chat.
  assert.equal(manage.review!({ toolkits: ["GOOGLECONTACTS"] }, ctx).outcome, "ask");
  user(LOCAL_USER).knownComposioToolkits = ["googlecontacts"];
  assert.equal(manage.review!({ toolkits: ["GOOGLECONTACTS"] }, ctx).outcome, "allow");
  assert.equal(manage.review!({ app: "Slack" }, ctx).outcome, "allow");
  assert.equal(manage.review!({ toolkits: ["not a slug"] }, ctx).outcome, "refuse");
  assert.equal(manage.review!({ toolkits: ["gmail"], app: "slack" }, ctx).outcome, "refuse");
  const preview = inlineReadPreview(
    [{ slug: "GMAIL_FETCH_EMAILS", args: {} }],
    {
      successful: true,
      data: {
        remote_file_info: { file_path: "/mnt/files/fixture.json" },
        results: [{ tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data_preview: { messages: [{ id: "m1" }] } } }],
      },
    },
  );
  assert.ok(preview && preview.structured.partial === true && !preview.text.includes("/mnt/files/fixture.json"));
});

it("preserves bounded search parsing and handles deeply nested HTML and localized IMAP folders", async () => {
  assert.equal(htmlText("start" + "<div>".repeat(260) + "deep" + "</div>".repeat(260) + "finish").text.replace(/\s/g, ""), "startfinish");
  assert.deepEqual(parseDuckDuckGoHtml("<a href='https://example.test/a' class='result__a'>One &amp; two</a><div class='result__snippet'>From <b>here</b></div>"),
    [{ url: "https://example.test/a", title: "One & two", snippet: "From here" }]);
  assert.throws(() => parseDuckDuckGoHtml(" ".repeat(512 * 1024 + 1)), /size/);
  const client = { list: async () => [{ path: "Papelera", specialUseSource: "extension", specialUse: "\\Trash" }, { path: "Inbox" }] } as unknown as ImapFlow;
  assert.deepEqual(await mailPlacement(client, "move", "Papelera"), { folder: "Papelera", kind: "delete" });
  assert.deepEqual(await mailPlacement(client, "move", "Inbox"), { folder: "Inbox", kind: "share" });
});

it("rechecks a mail folder's exact path and effect when publishing a draft or moving the existing message", async () => {
  let folder = "Team/Old", kind = "\\Archive";
  const moved: string[] = [];
  const mailbox = { path: "INBOX", uidValidity: 42n };
  const client = { mailbox, capabilities: new Map([["MOVE", true]]), enabled: new Set(), list: async () => [{ path: folder, flags: new Set([kind]) }],
    getMailboxLock: async () => ({ release() {} }),
    messageMove: async (_uid: string, path: string) => moved.push(path),
  } as unknown as ImapFlow;
  const args = { uid: 1, uid_validity: "42", action: "archive" };
  const reviewed = await mailPlacement(client, "archive", undefined);
  folder = "Team/New";
  await assert.rejects(changeMessage(client, "update", args, reviewed), /destination folder changed/);
  assert.deepEqual(moved, []);
  await changeMessage(client, "update", args, await mailPlacement(client, "archive", undefined));
  assert.deepEqual(moved, [folder]);
  const before = await mailPlacement(client, "move", folder);
  kind = "\\Junk";
  await assert.rejects(changeMessage(client, "update", { ...args, action: "move", destination_folder: folder }, before), /destination folder changed/);
  assert.deepEqual(moved, [folder]);
  kind = "\\Drafts";
  const draft = await mailPlacement(client, "draft", undefined);
  folder = "Other/Drafts";
  const current = await mailPlacement(client, "draft", undefined);
  assert.throws(() => assertReviewedPlacement(current, draft), /destination folder changed/);
  assert.doesNotThrow(() => assertReviewedPlacement(current, current));
});
