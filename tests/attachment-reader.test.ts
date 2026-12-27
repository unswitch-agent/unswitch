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
import { clearArtifactSearchCache, searchArtifacts } from "../server/files/artifact-search.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { connectionRoutes } from "../server/routes/connections.ts";
import { TOOLS } from "../server/tools/index.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";
import { assemblePdf } from "./helpers/pdf.ts";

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
function signedLink(path = "/fixture/gmail/GMAIL_GET_ATTACHMENT/response/attachment.txt") {
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return stagingOrigin + path + "?" + new URLSearchParams({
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
  for (const send of [async () => Response.redirect("https://example.test"), async () => new Response(""),
    async () => new Response("hello", { headers: { "content-length": "30000000" } }), async () => { throw new Error(link); }]) {
    await assert.rejects(downloadListedFile({ ...deps, send }, params, signal), e => e instanceof Error && !e.message.includes("X-Amz-"));
  }
  // Gmail payload.parts[].body.size can reflect MIME/base64 size larger than decoded bytes.
  const mimeLarger = await downloadListedFile({ ...deps, send: async () => new Response("ok") }, params, signal);
  assert.equal(Buffer.from(mimeLarger, "base64").toString(), "ok");
  // Google Drive file.size is exact and rejects truncated bodies.
  const driveLink = link.replace("gmail/GMAIL_GET_ATTACHMENT", "googledrive/GOOGLEDRIVE_DOWNLOAD_FILE");
  registry.observe(fileRoute("ca_drive_primary", "account"), { slug: "GOOGLEDRIVE_LIST_FILES", account: "ca_drive_primary", args: {} }, {
    files: [{ id, name: "Notes.txt", mimeType: "text/plain", size: "5" }],
  });
  await assert.rejects(downloadListedFile({
    files: registry,
    call: async () => ({ structured: response("GOOGLEDRIVE_DOWNLOAD_FILE", { downloaded_file_content: { s3url: driveLink } }) }),
    send: async () => new Response("tiny"),
  }, { account: "ca_drive_primary", app: "google-drive", selector: "account", id, name: "Notes.txt", mime: "text/plain", bytes: 5 }, signal), /could not verify/i);
  const failed = { ...deps, call: async () => ({ structured: { ...response("GMAIL_GET_ATTACHMENT", { file: { s3url: link } }), successful: false } }) };
  await assert.rejects(downloadListedFile(failed, params, signal));
  assert.equal(sends, 1);
});

it("preserves signed Gmail keys across storage layouts and checks decoded bytes before fetching", async () => {
  const registry = new ListedFiles();
  registry.observe(fileRoute(account, "account"), lookup, metadata);
  const sent: string[] = [];
  const download = (link: string, slug = "GMAIL_GET_ATTACHMENT") => downloadListedFile({
    files: registry,
    call: async () => ({ structured: response(slug, { file: { s3url: link } }) }),
    send: async target => {
      sent.push(String(target));
      return new Response("hello");
    },
  }, params, AbortSignal.timeout(3000));

  // The key starts after the leading slash. Escapes are part of the signature.
  const maxKey = "/files/" + "%C3%A9".repeat(509);
  const valid = [
    "/org/project/GMAIL/gmail_get_attachment/exec_001/attachment.txt",
    "/files/" + "folder/".repeat(17) + "report%20%231.txt",
    "/files/" + "x".repeat(300) + "/gmail_report.txt",
    "/files/fixture/Zoom",
    "/files/fixture/GMAIL_FETCH_EMAILS",
    maxKey,
  ].map(signedLink);
  for (const link of valid) assert.equal(await download(link), "aGVsbG8=");
  assert.deepEqual(sent, valid);

  for (const [key, reason] of [
    [maxKey + "x", "length"],
    ["/files//attachment.txt", "segment"],
    ["/files/fixture/", "segment"],
    ["/files/bad%ZZ", "encoding"],
    ["/files/%C3", "encoding"],
    ["/files/a%00b", "encoding"],
    ["/files/a%09b", "encoding"],
    ["/files/a%5Cb", "encoding"],
    ["/files/a%2fb", "encoding"],
    ["/files/%6Futlook/GMAIL_GET_ATTACHMENT/attachment.txt", "toolkit"],
    ["/files/one_drive/attachment.txt", "toolkit"],
    ["/files/gmail/GMAIL_%46ETCH_EMAILS/attachment.txt", "operation"],
    ["/files/gmail/OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT/attachment.txt", "operation"],
  ] as const) {
    await assert.rejects(download(signedLink(key)), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`(link-path-${reason})`), error.message);
      assert.doesNotMatch(error.message, /files|attachment\.txt|cloudflarestorage|x-amz/i);
      return true;
    });
  }
  await assert.rejects(download(signedLink("/files/%2e%2e/attachment.txt")), /link-canonical/);
  await assert.rejects(download(valid[0], "GMAIL_FETCH_EMAILS"), /batch-unconfirmed/);
  assert.deepEqual(sent, valid);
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

it("reads and searches a text file that mentions the PDF marker, and still recognises a PDF without its name", async t => {
  const broker = startTestBroker();
  const state = resetUser(LOCAL_USER);
  t.after(() => { clearArtifactSearchCache(); broker.close(); });
  const mine = { ...chat(), projectId: "project_fixture" };
  state.chats.push(mine);
  const ctx = { userId: LOCAL_USER, chatId: mine.id, chatTitle: mine.title, projectId: mine.projectId, memoryAllowed: true };
  const tool = (name: string) => TOOLS.find(spec => spec.name === name)!;
  const words = "Every such file starts with %PDF-1.7 and then some zebra bytes.\n";
  const line = "BT /F 12 Tf 30 700 Td (Walrus invoice) Tj ET";
  const pdf = assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${line.length} >>\nstream\n${line}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);

  for (const [name, mime, bytes, text] of [
    ["notes.txt", "text/plain", Buffer.from(words), /zebra bytes/],
    ["notes.md", "application/octet-stream", Buffer.from("# Formats\n\n" + words), /zebra bytes/],
    ["download", "application/octet-stream", pdf, /Walrus invoice/],
    ["invoice.docx", "application/octet-stream", pdf, /Walrus invoice/],
  ] as const) {
    // Windows itself has no process sandbox to read a PDF in. There, the app does this inside WSL2.
    if (bytes === pdf && process.platform === "win32") continue;
    // Mail names every file it offers, and one without a known type is not read at all.
    if (name !== "download") assert.match((await readTemporaryFiles([{ name, mime }], async () => Buffer.from(bytes), {})).text, text, name);
    const file = storeChatFile(state, mine.id, name, mime, Buffer.from(bytes), "upload");
    assert.match((await tool("read_chat_file").run({ file_id: file.id }, ctx)).text, text, name);
    assert.match((await tool("search_saved_files").run({ file_id: file.id }, ctx)).text, text, name);
  }
  const { matches } = await searchArtifacts(LOCAL_USER, { query: "zebra" });
  assert.deepEqual(matches.map(({ id }) => state.artifacts.find(a => a.id === id)?.title).sort(), ["notes.md", "notes.txt"]);
});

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

it("downloads a Gmail PDF attachment under Temporary downloads permission and uploads it to a Google Drive folder", async t => {
  const { createHash } = await import("node:crypto");
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { readChatFile, removeChatFile } = await import("../server/store/chat-files.ts");
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmailConn = state.connections.find(c => c.app === "gmail")!;
  const driveConn = state.connections.find(c => c.app === "google-drive")!;
  const driveAccount = "ca_drive_primary";
  const folderId = "folder_fixture_invoices";
  Object.assign(gmailConn, {
    state: "ready", access: "ask", readPolicy: "allow", live: true,
    accounts: [{ id: "work-mail", composioId: account, status: "active", label: "Work Mail", connectedAt: 12 }],
    attachmentStorage: [{ accountId: account, connectedAt: 12, policy: "allow" }],
  });
  Object.assign(driveConn, {
    state: "ready", access: "write", readPolicy: "allow", disclosurePolicy: "trust", live: true,
    accounts: [{ id: "work-drive", composioId: driveAccount, status: "active", label: "Work Drive", connectedAt: 24 }],
  });
  const pdfBytes = Buffer.from("%PDF-1.4\nfixture invoice bytes\n%%EOF");
  const pdfMeta = {
    messageId: message,
    payload: {
      parts: [{ filename: "PO_00001_fixture.pdf", mimeType: "application/pdf", body: { attachmentId: id, size: pdfBytes.length } }],
    },
    // Attachment list omits size; ListedFiles must retain the exact byte count from payload.parts.
    attachmentList: [{ attachmentId: id, filename: "PO_00001_fixture.pdf", mimeType: "application/pdf" }],
  };
  const uploadedPayloads: Record<string, unknown>[] = [];
  const uploadedChunks: Buffer[] = [];
  const provider = async (name: string, args: Record<string, unknown>) => {
    if (name === "COMPOSIO_SEARCH_TOOLS") return { text: "", structured: { data: { session: { id: "drive_session" } } } };
    if (name === "COMPOSIO_REMOTE_WORKBENCH") {
      const code = String(args.code_to_execute);
      const chunk = /b64decode\("([^"]*)"/.exec(code);
      if (chunk) uploadedChunks.push(Buffer.from(chunk[1], "base64"));
      const marker = /USW_[0-9a-f]{32}=/.exec(code);
      return { text: marker ? marker[0] + "drive-s3-key=END" : "", structured: { successful: true } };
    }
    const [step] = args.tools as { tool_slug: string; arguments: Record<string, unknown> }[];
    if (step.tool_slug === "GMAIL_FETCH_EMAILS") {
      return { text: "", structured: response(step.tool_slug, { messages: [{ messageId: message, subject: "Invoice" }] }) };
    }
    if (step.tool_slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      return { text: "", structured: response(step.tool_slug, pdfMeta) };
    }
    if (step.tool_slug === "GOOGLEDRIVE_FIND_FOLDER") {
      return { text: "", structured: response(step.tool_slug, { folders: [{ id: folderId, name: "Invoices" }] }) };
    }
    uploadedPayloads.push(args);
    return { text: "Uploaded to Google Drive", structured: response("GOOGLEDRIVE_UPLOAD_FILE", { id: "drive_file_0001", name: "PO_00001_fixture.pdf" }) };
  };
  t.mock.method(BrokerComposio.prototype as unknown as { callProvider: typeof provider }, "callProvider", provider);
  const broker = startTestBroker();
  t.after(() => broker.close());
  const origCall = broker.client.call.bind(broker.client);
  let readCalls = 0;
  t.mock.method(broker.client, "call", async (method: string, payload?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
    if (method === "composio.readAttachment") {
      readCalls++;
      const req = payload ?? {};
      assert.equal(req.app, "gmail");
      assert.equal(req.account, account);
      assert.equal(req.message, message);
      assert.equal(req.id, id);
      assert.equal(req.bytes, pdfBytes.length);
      return pdfBytes.toString("base64");
    }
    return origCall(method, payload, opts);
  });

  const record = chat();
  state.chats.push(record);
  const offered = [
    { name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } },
    { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
    { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: { type: "object" } },
  ];
  const tools = composioSpecs(LOCAL_USER, offered, provider);
  const run = new RunSession(LOCAL_USER, record, { id: "test", name: "Test", provider: "test" }, tools);
  t.after(() => {
    run.stop();
    for (const a of state.artifacts) {
      if (a.file) removeChatFile(a.id);
    }
  });

  // 1. List Gmail inbox, read full message metadata, & find Drive destination folder.
  const inbox = await run.callTool("inbox", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }],
  }, AbortSignal.timeout(2000));
  assert.equal(inbox.isError, false, inbox.text);
  const mailRead = await run.callTool("mail", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: message, format: "full" } }],
  }, AbortSignal.timeout(2000));
  assert.equal(mailRead.isError, false, mailRead.text);
  const folderRead = await run.callTool("folder", batch, {
    tools: [{ tool_slug: "GOOGLEDRIVE_FIND_FOLDER", arguments: { name_exact: "Invoices" } }],
  }, AbortSignal.timeout(2000));
  assert.equal(folderRead.isError, false, folderRead.text);

  // 2. Download raw PDF attachment: Temporary downloads = Allow + Reads = Allow -> no approval prompt!
  const downloaded = await run.callTool("dl", "gmail_download_attachment", { message_id: message, attachment_id: id }, AbortSignal.timeout(2000));
  assert.equal(downloaded.isError, false, downloaded.text);
  assert.equal(readCalls, 1);
  assert.equal(run.current.parts?.filter(p => p.type === "approval").length ?? 0, 0);
  const savedArtifact = state.artifacts[0];
  assert.ok(savedArtifact?.file);
  assert.equal(savedArtifact.file.source, "connector");
  assert.match(downloaded.text, new RegExp(savedArtifact.id));
  assert.deepEqual(readChatFile(savedArtifact.id), pdfBytes);

  // 3. Upload downloaded PDF to Google Drive folder via one-time review (supports voice Yes too).
  const uploadPending = run.callTool("up", "google_drive_upload_chat_file", {
    file_id: savedArtifact.id,
    folder_id: folderId,
  }, AbortSignal.timeout(3000));
  await setImmediate();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card);
  assert.equal(card.kind, "write");
  assert.equal(card.canAlways, false);
  assert.equal(card.oneTimeReason, "one-time-upload");
  assert.match(JSON.stringify(card.fields), /Invoices \(folder_fixture_invoices\)/);
  assert.match(card.details!, /Downloaded from connected app/);
  assert.ok(card.details!.includes(createHash("sha256").update(pdfBytes).digest("hex")));
  assert.equal(run.decide({ partId: card.id, decision: "approve", via: "voice" }), true);
  const uploaded = await uploadPending;
  assert.equal(uploaded.isError, false, uploaded.text);
  assert.deepEqual(Buffer.concat(uploadedChunks), pdfBytes);
  assert.deepEqual(uploadedPayloads, [{
    session_id: "drive_session",
    sync_response_to_workbench: false,
    tools: [{
      tool_slug: "GOOGLEDRIVE_UPLOAD_FILE",
      account: driveAccount,
      arguments: {
        folder_to_upload_to: folderId,
        file_to_upload: { name: "PO_00001_fixture.pdf", mimetype: "application/pdf", s3key: "drive-s3-key" },
      },
    }],
  }]);

  // 4. Temporary downloads = Ask prompts with download copy; Block refuses cleanly.
  gmailConn.attachmentStorage = [];
  const askDownload = run.callTool("dl-ask", "gmail_download_attachment", { message_id: message, attachment_id: id }, AbortSignal.timeout(2000));
  await setImmediate();
  const dlCard = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(dlCard?.temporaryStorage);
  assert.match(dlCard.title, /Download 1 file from Gmail/);
  assert.match(JSON.stringify(dlCard.fields), /encrypted copy in this chat/);
  assert.equal(run.decide({ partId: dlCard.id, decision: "deny" }), true);
  assert.equal((await askDownload).isError, true);

  gmailConn.attachmentStorage = [{ accountId: account, connectedAt: 12, policy: "block" }];
  assert.equal((await run.callTool("dl-block", "gmail_download_attachment", { message_id: message, attachment_id: id })).isError, true);
  assert.equal(readCalls, 1);

  // 5. Cross-run replay of attachment download is rejected.
  gmailConn.attachmentStorage = [{ accountId: account, connectedAt: 12, policy: "allow" }];
  const other = new RunSession(LOCAL_USER, record, { id: "test", name: "Test", provider: "test" }, tools);
  t.after(() => other.stop());
  assert.equal((await other.callTool("replay", "gmail_download_attachment", { message_id: message, attachment_id: id })).isError, true);
  assert.equal(readCalls, 1);
});

it("exposes and runs attachment downloads for Composio toolkit handles (gmail_*, outlook_*, googledrive_*) while rejecting invalid handles", async t => {
  const { isVerifiedStorageAccountId, verifiedStorageAccount } = await import("../shared/attachment-storage.ts");
  const { readChatFile, removeChatFile } = await import("../server/store/chat-files.ts");

  // Positive and negative storage account ID checks.
  assert.equal(verifiedStorageAccount("gmail_work-handle", 12, "gmail"), true);
  assert.equal(verifiedStorageAccount("outlook_work-handle", 12, "outlook"), true);
  assert.equal(verifiedStorageAccount("googledrive_work-handle", 12, "google-drive"), true);
  assert.equal(verifiedStorageAccount("ca_gmail_primary", 12, "gmail"), true);
  assert.equal(verifiedStorageAccount("googledrive_work-handle", 12, "gmail"), false);
  assert.equal(verifiedStorageAccount("gmail_work-handle", 12, "google-drive"), false);
  assert.equal(verifiedStorageAccount("GMAIL_GET_ATTACHMENT", 12, "gmail"), false);
  assert.equal(verifiedStorageAccount("default:gmail", 12, "gmail"), false);
  assert.equal(verifiedStorageAccount("acct:alice@example.test", 12, "gmail"), false);
  assert.equal(verifiedStorageAccount("gmail_", 12, "gmail"), false);
  assert.equal(verifiedStorageAccount(" gmail_work-handle ", 12, "gmail"), false);
  assert.equal(isVerifiedStorageAccountId("gmail_work-handle", "outlook"), false);

  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmailHandle = "gmail_work-handle";
  const driveHandle = "googledrive_work-handle";
  const gmailConn = state.connections.find(c => c.app === "gmail")!;
  const driveConn = state.connections.find(c => c.app === "google-drive")!;
  Object.assign(gmailConn, {
    state: "ready", access: "ask", readPolicy: "allow", live: true,
    accounts: [{ id: gmailHandle, composioId: gmailHandle, status: "active", label: "work@example.test", connectedAt: 12 }],
  });
  Object.assign(driveConn, {
    state: "ready", access: "write", readPolicy: "allow", live: true,
    accounts: [{ id: driveHandle, composioId: driveHandle, status: "active", label: "work@example.test", connectedAt: 24 }],
  });

  // Connections route accepts attachmentStorage updates for toolkit-scoped handles.
  const patchRes = await connectionRoutes.request("/connections/gmail", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ attachmentStorageDecision: { accountId: gmailHandle, connectedAt: 12, policy: "allow" } }),
  });
  assert.equal(patchRes.status, 200);
  assert.deepEqual(gmailConn.attachmentStorage, [{ accountId: gmailHandle, connectedAt: 12, policy: "allow" }]);

  const pdfBytes = Buffer.from("%PDF-1.4\nhandle fixture\n%%EOF");
  const encodedMimeSize = Math.ceil(pdfBytes.length * 1.37);
  const responseDataMeta = {
    response_data: {
      id: message,
      attachmentList: [{ attachmentId: id, filename: "Invoice.pdf", mimeType: "application/pdf", size: encodedMimeSize }],
    },
  };
  const registry = new ListedFiles();
  const link = signedLink();
  const broker = startTestBroker();
  t.after(() => broker.close());
  t.mock.method(broker.client, "call", async (method: string, payload: Record<string, unknown>) => {
    assert.equal(method, "composio.readAttachment");
    return downloadListedFile({
      files: registry,
      call: async (slug, args) => {
        assert.equal(slug, batch);
        assert.deepEqual(args.tools, [{
          tool_slug: "GMAIL_GET_ATTACHMENT",
          account: gmailHandle,
          arguments: { user_id: "me", message_id: message, attachment_id: id, file_name: "attachment.pdf" },
        }]);
        return { structured: response("GMAIL_GET_ATTACHMENT", { file: { s3url: link } }) };
      },
      send: async target => {
        assert.equal(String(target), link);
        return new Response(pdfBytes);
      },
    }, payload, AbortSignal.timeout(2000));
  });

  // Broker rejects cross-app handle or tool-slug spoofing.
  await assert.rejects(
    downloadListedFile({
      files: registry,
      call: async () => assert.fail("must not call provider"),
      send: async () => assert.fail("must not fetch"),
    }, { ...params, account: driveHandle, app: "gmail" }, AbortSignal.timeout(1000)),
    /could not verify/i,
  );

  const offered = [
    { name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } },
    { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
    { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: { type: "object" } },
  ];
  const tools = composioSpecs(LOCAL_USER, offered, async (_name, args) => {
    const [step] = args.tools as { tool_slug: string; arguments: Record<string, unknown> }[];
    if (step.tool_slug === "GMAIL_FETCH_EMAILS") {
      return { text: "", structured: response(step.tool_slug, { messages: [{ messageId: message }] }) };
    }
    registry.observe(fileRoute(gmailHandle, "account"), { slug: step.tool_slug, account: gmailHandle, args: step.arguments }, responseDataMeta);
    return { text: "", structured: response(step.tool_slug, responseDataMeta) };
  });

  // Both Gmail and Google Drive attachment tools MUST be exposed for toolkit handles.
  const toolNames = new Set(tools.map(spec => spec.name));
  assert.ok(toolNames.has("gmail_read_attachments"));
  assert.ok(toolNames.has("gmail_download_attachment"));
  assert.ok(toolNames.has("google_drive_read_files"));
  assert.ok(toolNames.has("google_drive_download_file"));
  assert.ok(toolNames.has("google_drive_upload_chat_file"));

  const record = chat();
  state.chats.push(record);
  const run = new RunSession(LOCAL_USER, record, { id: "test", name: "Test", provider: "test" }, tools);
  t.after(() => {
    run.stop();
    for (const a of state.artifacts) {
      if (a.file) removeChatFile(a.id);
    }
  });
  assert.equal((await run.callTool("inbox", batch, { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] })).isError, false);
  assert.equal((await run.callTool("msg", batch, { tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: message, format: "full" } }] })).isError, false);
  const dl = await run.callTool("dl", "gmail_download_attachment", { message_id: message, attachment_id: id }, AbortSignal.timeout(2000));
  assert.equal(dl.isError, false, dl.text);
  const saved = state.artifacts[0];
  assert.ok(saved?.file);
  assert.deepEqual(readChatFile(saved.id), pdfBytes);
});
