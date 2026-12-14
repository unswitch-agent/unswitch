import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { downloadListedFile, fileRoute, stagingOrigin } from "../server/broker/attachment-download.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { ListedFiles } from "../server/connectors/composio/listed-files.ts";
import { unsupportedDelivery } from "../server/connectors/composio/operations.ts";
import { ReadReferences } from "../server/connectors/composio/read-references.ts";
import { planAccountReads } from "../server/connectors/read-policy.ts";
import { readTemporaryFiles } from "../server/documents/attachment.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const account = "ca_gmail_primary", message = "msg_fixture_0001", id = "att_fixture_0001";
const params = { account, app: "gmail", selector: "account", message, id, name: "Receipt.txt", mime: "text/plain", bytes: 5 };
const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const lookup = { slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { message_id: message, format: "full" }, account };
const files = [{ message_id: message, attachment_id: id }, { message_id: message, attachment_id: "att_fixture_0002" }];
const metadata = { messageId: message, attachmentList: [
  { attachmentId: id, filename: "Receipt.txt", mimeType: "text/plain", size: 5 },
  { attachmentId: files[1].attachment_id, filename: "Travel.txt", mimeType: "text/plain", size: 5 },
] };
const response = (slug: string, data: unknown) => ({ successful: true, data: {
  results: [{ index: 0, tool_slug: slug, response: { successful: true, data } }],
} });
const chat = (): Chat => ({ id: "chat_fixture", title: "Fixture", projectId: null, createdAt: 1, updatedAt: 1,
  model: null, pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "" });
function setup() {
  resetUser(LOCAL_USER);
  const conn = user(LOCAL_USER).connections.find(c => c.app === "gmail")!;
  Object.assign(conn, { state: "ready", access: "read", live: true, accounts: [
    { id: "fixture", composioId: account, status: "active", label: "Work", connectedAt: 12 },
  ] });
  return conn;
}
function signedLink() {
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return stagingOrigin + "/fixture/gmail/GMAIL_GET_ATTACHMENT/response/attachment.txt?" + new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Date": date, "X-Amz-Expires": "900",
    "X-Amz-Credential": "fixture/" + date.slice(0, 8) + "/auto/s3/aws4_request",
    "X-Amz-Signature": "a".repeat(64), "X-Amz-SignedHeaders": "host",
  });
}

it("binds confirmed message and file pairs to one account and rejects partial previews, swapped IDs and raw download routes", () => {
  const refs = new ReadReferences();
  const preview = { successful: true, data: { results: [{ tool_slug: lookup.slug, response: { successful: true, data_preview: metadata } }] } };
  refs.observeBatch([account], [lookup], preview);
  assert.throws(() => refs.files.get(account, "gmail", message, id));
  refs.observeBatch([account], [lookup], response(lookup.slug, metadata));
  assert.equal(refs.files.get(account, "gmail", message, id).name, "Receipt.txt");
  assert.throws(() => refs.files.get(account, "gmail", "msg_fixture_0002", id));
  assert.throws(() => refs.files.get("another", "gmail", message, id));
  assert.ok(unsupportedDelivery("GMAIL_GET_ATTACHMENT", files[0]));
  assert.ok(unsupportedDelivery("OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT", files[0]));
  assert.ok(unsupportedDelivery("OUTLOOK_LIST_OUTLOOK_ATTACHMENTS", { response_detail: "full" }));
  assert.ok(unsupportedDelivery("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { format: "raw" }));
  const list = { slug: "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS", args: { message_id: message, response_detail: "minimal" } };
  refs.observeBatch(["outlook"], [list], response(list.slug, { response_data: { value: [
    { id, name: "report.pdf", contentType: "application/pdf", "@odata.type": "#microsoft.graph.fileAttachment" },
    { id: "external", name: "link.pdf", "@odata.type": "#microsoft.graph.referenceAttachment" },
  ] } }));
  assert.equal(refs.files.get("outlook", "outlook", message, id).name, "report.pdf");
  assert.throws(() => refs.files.get("outlook", "outlook", message, "external"));
});

it("fetches only the signed output of the confirmed download, never follows redirects or exposes transport details", async () => {
  const registry = new ListedFiles();
  registry.observe(fileRoute(account, "account"), lookup, metadata);
  const link = signedLink();
  const signal = AbortSignal.timeout(3000);
  let url = link, sends = 0, providerCalls = 0;
  const deps = {
    files: registry,
    call: async (tool: string, args: Record<string, unknown>) => {
      providerCalls++;
      assert.equal(tool, batch);
      assert.deepEqual(args, { sync_response_to_workbench: false, tools: [{ tool_slug: "GMAIL_GET_ATTACHMENT", account,
        arguments: { user_id: "me", message_id: message, attachment_id: id, file_name: "attachment.txt" } }] });
      return { structured: response("GMAIL_GET_ATTACHMENT", { file: { name: "attachment.txt", s3url: url } }) };
    },
    send: async (target: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sends++;
      assert.equal(String(target), link);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.headers, undefined);
      return new Response("hello");
    },
  };
  await assert.rejects(downloadListedFile(deps, { ...params, selector: "connected_account_id" }, signal));
  await assert.rejects(downloadListedFile(deps, { ...params, name: "Swapped.txt" }, signal));
  assert.equal(providerCalls, 0);
  const data = await downloadListedFile(deps, params, signal);
  assert.equal(Buffer.from(data, "base64").toString(), "hello");
  for (url of [link.replace(stagingOrigin, "https://files.example.test"), link.replace("https:", "http:"),
    link.replace("/gmail/", "/outlook/"), link.replace("Expires=900", "Expires=0"), link + "&X-Amz-Expires=1", link + "#fragment"]) {
    await assert.rejects(downloadListedFile(deps, params, signal), /could not verify/i);
  }
  assert.equal(sends, 1);
  url = link;
  for (const send of [async () => Response.redirect("https://example.test"), async () => new Response("tiny"),
    async () => new Response("hello", { headers: { "content-length": "30000000" } }), async () => { throw new Error(link); }]) {
    await assert.rejects(downloadListedFile({ ...deps, send }, params, signal), e => e instanceof Error && !e.message.includes("X-Amz-"));
  }
  const failed = { ...deps, call: async () => ({ structured: { ...response("GMAIL_GET_ATTACHMENT", { file: { s3url: link } }), successful: false } }) };
  await assert.rejects(downloadListedFile(failed, params, signal));
  assert.equal(sends, 1);
});

it("combines mailbox and file review while keeping temporary storage opt-in, revocable and enrollment-bound", async () => {
  const conn = setup();
  const read = { app: conn.app, accountId: account, connectedAt: 12, providerScope: "me", label: "Work",
    operation: "read", args: {}, temporaryStorage: true, files: [{ name: "Report.pdf" }] };
  const record = chat();
  const plan = () => planAccountReads([read], [conn], record);
  const change = async (policy: string, connectedAt = 12) => connectionRoutes.request("/connections/gmail", { method: "PATCH",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ attachmentStorageDecision: { accountId: account, connectedAt, policy } }) });
  assert.equal(plan().reviews.length, 1);
  conn.readPolicy = "chat";
  const first = plan().reviews;
  assert.equal(first.length, 1);
  assert.equal(first[0].accountConsent?.offer.kind, "account-read-auto");
  assert.ok(first[0].chatGrant);
  record.readGrants = [first[0].chatGrant];
  assert.equal(plan().reviews[0].request.readDuration, "once");
  assert.equal(plan().reviews[0].accountConsent?.offer.kind, "attachment-storage");
  assert.equal((await change("allow", 13)).status, 409);
  assert.equal((await change("allow")).status, 200);
  assert.equal(plan().reviews.length, 0);
  conn.readPolicy = "each";
  assert.equal(plan().reviews.length, 1);
  assert.equal((await change("block")).status, 200);
  assert.throws(plan, /blocked/);
  assert.equal((await change("ask")).status, 200);
  assert.equal(plan().reviews.length, 1);
});

it("reads two Gmail files after one review, keeps the original out of Files and blocks cross-run replay", async t => {
  const conn = setup();
  const broker = startTestBroker();
  t.after(() => broker.close());
  let reads = 0;
  t.mock.method(broker.client, "call", async (method: string) => {
    assert.equal(method, "composio.readAttachment");
    reads++;
    return Buffer.from("total").toString("base64");
  });
  const tools = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: {
    tools: { items: { properties: { account: { type: "string" } } } },
  } } }], async () => ({ text: "", structured: response("GMAIL_FETCH_EMAILS", { messages: [metadata] }) }));
  const make = () => new RunSession(LOCAL_USER, chat(), { id: "test", name: "Test", provider: "test" }, tools);
  const run = make();
  t.after(() => run.stop());
  const start = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] };
  const result = await run.callTool("list", batch, start, AbortSignal.timeout(2000));
  assert.equal(result.isError, false, result.text);
  const read = run.callTool("read", "gmail_read_attachments", { files }, AbortSignal.timeout(2000));
  await setImmediate();
  const cards = () => run.current.parts?.filter((p): p is ApprovalPart => p.type === "approval") ?? [];
  const card = cards()[0];
  assert.ok(card?.temporaryStorage);
  assert.deepEqual(card.remember, { kind: "attachment-storage", app: "gmail" });
  assert.match(JSON.stringify(card.fields), /Cloudflare R2/);
  assert.equal(reads, 0);
  assert.equal(run.decide({ partId: card.id, decision: "approve", via: "voice", always: true }), false);
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "click", always: true }));
  const out = await read;
  assert.equal(out.isError, false, out.text);
  assert.equal(card.savedConsent, true);
  assert.deepEqual(conn.attachmentStorage, [{ accountId: account, connectedAt: 12, policy: "allow" }]);
  assert.equal(conn.accountReadGrants, undefined);
  assert.match(out.text, /external information/);
  assert.equal(reads, 2);
  assert.equal(cards().length, 1);
  assert.equal(user(LOCAL_USER).artifacts.length, 0);
  const other = make();
  t.after(() => other.stop());
  assert.ok((await other.callTool("replay", "gmail_read_attachments", { files }, AbortSignal.timeout(500))).isError);
  assert.equal(reads, 2);
  conn.attachmentStorage = [{ accountId: account, connectedAt: 12, policy: "block" }];
  assert.ok((await run.callTool("blocked", "gmail_read_attachments", { files })).isError);
  assert.equal(reads, 2);
});

for (const app of ["outlook", "google-drive"] as const) {
  it("routes " + app + " file reads only to the account and file selected, with no extra prompts after opt-in", async t => {
    resetUser(LOCAL_USER);
    const conn = user(LOCAL_USER).connections.find(c => c.app === app)!;
    const drive = app === "google-drive";
    const owner = drive ? "ca_drive_primary" : "ca_outlook_primary", other = "ca_secondary";
    Object.assign(conn, { state: "ready", live: true, access: "read", readPolicy: "allow",
      accounts: [owner, other].map((composioId, i) => ({ id: "fixture" + i, composioId, status: "active", label: "Work" + i, connectedAt: 12 })),
      attachmentStorage: [{ accountId: owner, connectedAt: 12, policy: "allow" }],
    });
    const listing = drive ? "GOOGLEDRIVE_LIST_FILES" : "OUTLOOK_LIST_OUTLOOK_ATTACHMENTS";
    const download = drive ? "GOOGLEDRIVE_DOWNLOAD_FILE" : "OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT";
    const mime = "text/plain", name = "Notes.txt";
    const data = drive ? { files: [{ id, name, mimeType: mime, size: "5" },
      { id: "native", name: "Notes", mimeType: "application/vnd.google-apps.document" }] }
      : { response_data: { value: [{ id, name, contentType: mime, size: 17, "@odata.type": "#microsoft.graph.fileAttachment" }] } };
    const file = drive ? { file_id: id } : { message_id: message, attachment_id: id };
    const tool = drive ? "google_drive_read_files" : "outlook_read_attachments";
    const listArgs = drive ? {} : { message_id: message, response_detail: "minimal" };
    const schema = { name: batch, inputSchema: { type: "object", properties: {
      tools: { items: { properties: { connected_account_id: { type: "string" } } } },
    } } };
    const registry = new ListedFiles();
    let count = 0;
    const broker = startTestBroker();
    t.after(() => broker.close());
    const link = signedLink().replace("gmail/GMAIL_GET_ATTACHMENT", (drive ? "googledrive/" : "outlook/") + download);
    t.mock.method(broker.client, "call", async (method: string, payload: Record<string, unknown>) => {
      assert.equal(method, "composio.readAttachment");
      return downloadListedFile({
        files: registry,
        call: async (slug, args) => {
          assert.equal(slug, batch);
          const fields = drive ? { fileId: id } : { user_id: "me", message_id: message, attachment_id: id, file_name: "attachment.txt" };
          assert.deepEqual(args.tools, [{ tool_slug: download, connected_account_id: owner, arguments: fields }]);
          return { structured: response(download, { [drive ? "downloaded_file_content" : "file"]: { s3url: link } }) };
        },
        send: async target => { assert.equal(String(target), link); count++; return new Response("hello"); },
      }, payload, AbortSignal.timeout(2000));
    });
    let needMessages = !drive;
    const tools = composioSpecs(LOCAL_USER, [schema], async (_name, args) => {
      if (needMessages) {
        needMessages = false;
        assert.deepEqual(args.tools, [{ tool_slug: "OUTLOOK_LIST_MESSAGES", arguments: { top: 10 }, connected_account_id: owner }]);
        return { text: "", structured: response("OUTLOOK_LIST_MESSAGES", { value: [{ id: message }] }) };
      }
      assert.deepEqual(args.tools, [{ tool_slug: listing, arguments: listArgs, connected_account_id: owner }]);
      registry.observe(fileRoute(owner, "connected_account_id"), { slug: listing, account: owner, args: listArgs }, data);
      return { text: "", structured: response(listing, data) };
    });
    const run = new RunSession(LOCAL_USER, chat(), { id: "test", name: "Test", provider: "test" }, tools);
    t.after(() => run.stop());
    let invocation = 0;
    const call = (name: string, args: Record<string, unknown>) => run.callTool(name + ++invocation, name, args, AbortSignal.timeout(2400));
    if (!drive) {
      const messages = await call(batch, { tools: [{ tool_slug: "OUTLOOK_LIST_MESSAGES", account: owner, arguments: { top: 10 } }] });
      assert.equal(messages.isError, false, messages.text);
    }
    const listed = await call(batch, { tools: [{ tool_slug: listing, account: owner, arguments: listArgs }] });
    assert.equal(listed.isError, false, listed.text);
    assert.ok((await call(tool, { files: [file], account: other })).isError);
    assert.ok((await call(tool, { files: [drive ? { file_id: "native" } : { ...file, message_id: "msg_fixture_0002" }], account: owner })).isError);
    assert.equal(count, 0);
    const result = await call(tool, { files: [file], account: owner });
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /hello/);
    assert.equal(count, 1);
    assert.doesNotMatch(JSON.stringify(run.current), /X-Amz-|cloudflarestorage/);
    assert.equal(run.current.parts?.filter(p => p.type === "approval").length, 0);
  });
}

it("wipes temporary buffers on partial failure and cancellation", async () => {
  const good = Buffer.from("ok"), bad = Buffer.from([0, 1]);
  const info = { name: "a.txt" };
  const result = await readTemporaryFiles([info, { name: "b.txt" }], async file => file === info ? good : bad, {});
  assert.match(result.text, /ok/);
  assert.match(result.text, /Could not extract/);
  assert.ok(good.every(v => !v) && bad.every(v => !v));
  const cancelled = Buffer.from("stop");
  const abort = new AbortController();
  await assert.rejects(readTemporaryFiles([info], async () => { abort.abort(); return cancelled; }, {}, abort.signal));
  assert.ok(cancelled.every(v => !v));
});
