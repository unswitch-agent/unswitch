import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { attachmentTransport, stagingOrigin } from "../server/broker/attachment-download.ts";
import { BrokerComposio } from "../server/broker/composio.ts";
import { CONNECT_URL } from "../server/connectors/composio/constants.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { syncComposioStatusFromBroker } from "../server/connectors/composio/oauth.ts";
import { RunSession } from "../server/engine/session.ts";
import { readChatFile, removeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const messageId = "msg_fixture_e2e_0001";
const freshAttId = "ANGjdJ_fixture_fresh_attachment_id_0001";
const folderId = "folder_fixture_invoices";

function fixtureChat(): Chat {
  return {
    id: "chat_e2e_fixture",
    title: "Attachment E2E",
    projectId: null,
    createdAt: 1,
    updatedAt: 1,
    model: null,
    pinned: false,
    memoryPaused: false,
    privateSources: [],
    running: false,
    waiting: null,
    preview: "",
  };
}

function signedR2Link(pathSuffix: string) {
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stagingOrigin}${pathSuffix}?` + new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Date": date,
    "X-Amz-Expires": "900",
    "X-Amz-Credential": `fixture/${date.slice(0, 8)}/auto/s3/aws4_request`,
    "X-Amz-Signature": "a".repeat(64),
    "X-Amz-SignedHeaders": "host",
  });
}

it("runs unmocked BrokerComposio + RunSession + FileTransfers end-to-end across a 2-tool batch, download, upload, revocation, and Web Policy", async t => {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const gmailHandle = "gmail_work-handle";
  const driveHandle = "googledrive_work-handle";
  const gmailConn = state.connections.find(c => c.app === "gmail")!;
  const driveConn = state.connections.find(c => c.app === "google-drive")!;
  Object.assign(gmailConn, {
    state: "ready",
    access: "ask",
    readPolicy: "allow",
    live: true,
    accounts: [{ id: gmailHandle, composioId: gmailHandle, status: "active", label: "work@example.test", connectedAt: 12 }],
    attachmentStorage: [{ accountId: gmailHandle, connectedAt: 12, policy: "allow" }],
  });
  Object.assign(driveConn, {
    state: "ready",
    access: "write",
    readPolicy: "allow",
    disclosurePolicy: "trust",
    live: true,
    accounts: [{ id: driveHandle, composioId: driveHandle, status: "active", label: "work@example.test", connectedAt: 24 }],
  });

  const pdfBytes = Buffer.from("%PDF-1.4\nunmocked broker pdf fixture\n%%EOF");
  const encodedMimeSize = Math.ceil(pdfBytes.length * 1.37);
  const link = signedR2Link("/org_fixture/GMAIL/gmail_get_attachment/response/attachment.pdf");

  type AttachmentMode =
    | "r2-file"
    | "r2-downloaded"
    | "r2-nested-url"
    | "r2-org-project-path"
    | "r2-no-response-path"
    | "r2-opaque-uuid-path"
    | "inline-base64"
    | "r2-401"
    | "missing-url"
    | "bad-path"
    | "bad-slug-path"
    | "bad-encoded-slash"
    | "bad-double-slash"
    | "bad-origin"
    | "bad-dup-query"
    | "offloaded-preview"
    | "pause-for-revoke";
  let attachmentMode: AttachmentMode = "r2-file";
  let expectedFetchUrl = link;
  let r2FetchCount = 0;
  let resumeR2: (() => void) | undefined;
  let r2Started: (() => void) | undefined;
  const uploadedChunks: Buffer[] = [];
  const uploadedPayloads: Record<string, unknown>[] = [];

  const broker = startTestBroker({
    attachmentFetch: async (input, init) => {
      r2FetchCount++;
      assert.equal(String(input), expectedFetchUrl);
      assert.equal(init?.method, "GET");
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      if (attachmentMode === "pause-for-revoke") {
        r2Started?.();
        await new Promise<void>(resolve => { resumeR2 = resolve; });
      }
      if (attachmentMode === "r2-401") return new Response("Unauthorized", { status: 401 });
      return new Response(pdfBytes, { headers: { "Content-Encoding": "Identity" } });
    },
  });
  t.after(() => broker.close());

  broker.vault.writeBlob("composio:oauth", {
    serverUrl: CONNECT_URL,
    tokens: { access_token: "fixture_access_token", token_type: "Bearer" },
  });
  await syncComposioStatusFromBroker();
  await broker.client.call("web.initialize", { apps: ["gmail", "google-drive"] });
  await broker.client.call("web.protectConnectors", { apps: ["gmail", "google-drive"] });

  // Installed connector Web Policy rules for Gmail/Drive must never block Composio's staging bucket.
  assert.doesNotThrow(() => broker.broker.authorizeProvider(new URL(link), "GET"));
  // Real attachmentTransport refuses non-staging origins before connecting.
  await assert.rejects(
    attachmentTransport(broker.broker.dataDir)("https://evil.example.test/file.pdf", { method: "GET" }),
    /could not verify.*link-origin/i,
  );

  // Stub ONLY the remote MCP client boundary (getComposioClient); BrokerComposio.composioCallTool,
  // callProvider, readAttachment, downloadListedFile, and FileTransfers all execute UNMOCKED.
  const composioProto = BrokerComposio.prototype as unknown as { getComposioClient(): Promise<unknown> };
  const mcpHook = t.mock.method(composioProto, "getComposioClient", async () => ({
    connectionState: "connected",
    close: async () => undefined,
    callTool: async (name: string, args: Record<string, unknown>) => {
      const textReply = (payload: unknown) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
      if (name === "COMPOSIO_SEARCH_TOOLS") {
        return textReply({ successful: true, data: { session: { id: "unmocked_drive_session" } } });
      }
      if (name === "COMPOSIO_REMOTE_WORKBENCH") {
        const code = String(args.code_to_execute);
        const chunk = /b64decode\("([^"]*)"/.exec(code);
        if (chunk) uploadedChunks.push(Buffer.from(chunk[1], "base64"));
        const marker = /USW_[0-9a-f]{32}=/.exec(code);
        return textReply({ successful: true, data: { stdout: marker ? `${marker[0]}drive-s3-key-unmocked=END` : "" } });
      }
      const steps = args.tools as { tool_slug: string; account?: string; arguments: Record<string, unknown> }[];
      const results = steps.map((step, index) => {
        if (step.tool_slug === "GMAIL_FETCH_EMAILS") {
          assert.equal(step.account, gmailHandle);
          return { index, tool_slug: step.tool_slug, response: { successful: true, data: { messages: [{ messageId, subject: "Invoice" }] } } };
        }
        if (step.tool_slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
          assert.equal(step.account, gmailHandle);
          return {
            index,
            tool_slug: step.tool_slug,
            response: {
              successful: true,
              data: {
                response_data: {
                  messageId,
                  payload: {
                    parts: [{ filename: "Invoice_Unmocked.pdf", mimeType: "application/pdf", body: { attachmentId: freshAttId, size: encodedMimeSize } }],
                  },
                  attachmentList: [{ attachmentId: freshAttId, filename: "Invoice_Unmocked.pdf", mimeType: "application/pdf" }],
                },
              },
            },
          };
        }
        if (step.tool_slug === "GOOGLEDRIVE_FIND_FOLDER") {
          assert.equal(step.account, driveHandle);
          return { index, tool_slug: step.tool_slug, response: { successful: true, data: { folders: [{ id: folderId, name: "Invoices" }] } } };
        }
        if (step.tool_slug === "GMAIL_GET_ATTACHMENT") {
          assert.equal(step.account, gmailHandle);
          assert.deepEqual(step.arguments, {
            user_id: "me",
            message_id: messageId,
            attachment_id: freshAttId,
            file_name: "attachment.pdf",
          });
          if (attachmentMode === "r2-downloaded") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { downloaded_file_content: { s3url: link } } } };
          }
          if (attachmentMode === "r2-nested-url") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { data: { file: { s3_url: link } } } } };
          }
          if (attachmentMode === "r2-org-project-path") {
            const url = signedR2Link("/org_fixture/proj_fixture/gmail/GMAIL_GET_ATTACHMENT/response/attachment.pdf");
            expectedFetchUrl = url;
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: url } } } };
          }
          if (attachmentMode === "r2-no-response-path") {
            const url = signedR2Link("/org_fixture/gmail/GMAIL_GET_ATTACHMENT/exec_001/attachment.pdf");
            expectedFetchUrl = url;
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: url } } } };
          }
          if (attachmentMode === "r2-opaque-uuid-path") {
            const url = signedR2Link("/files/0193f1a0-aaaa-7bbb-cccc-dddddddddddd/attachment%20copy.pdf").replace("Expires=900", "Expires=604800");
            expectedFetchUrl = url;
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: url } } } };
          }
          if (attachmentMode === "inline-base64") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { data: pdfBytes.toString("base64url"), size: pdfBytes.length } } };
          }
          if (attachmentMode === "missing-url") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { name: "attachment.pdf" } } } };
          }
          if (attachmentMode === "bad-path") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: signedR2Link("/org_fixture/outlook/GMAIL_GET_ATTACHMENT/response/attachment.pdf") } } } };
          }
          if (attachmentMode === "bad-slug-path") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: signedR2Link("/org_fixture/gmail/GOOGLEDRIVE_DOWNLOAD_FILE/response/attachment.pdf") } } } };
          }
          if (attachmentMode === "bad-encoded-slash") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: signedR2Link("/org_fixture/gmail%2F..%2Fsecret/attachment.pdf") } } } };
          }
          if (attachmentMode === "bad-double-slash") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: signedR2Link("/org_fixture//attachment.pdf") } } } };
          }
          if (attachmentMode === "bad-origin") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: link.replace(stagingOrigin, "https://other.example.test") } } } };
          }
          if (attachmentMode === "bad-dup-query") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { s3url: `${link}&x-amz-expires=1` } } } };
          }
          if (attachmentMode === "offloaded-preview") {
            return { index, tool_slug: step.tool_slug, response: { successful: true, data_preview: { file: { name: "attachment.pdf" } } } };
          }
          expectedFetchUrl = link;
          return { index, tool_slug: step.tool_slug, response: { successful: true, data: { file: { name: "attachment.pdf", mimetype: "application/pdf", s3url: link } } } };
        }
        if (step.tool_slug === "GOOGLEDRIVE_UPLOAD_FILE") {
          assert.equal(step.account, driveHandle);
          uploadedPayloads.push(args);
          return { index, tool_slug: step.tool_slug, response: { successful: true, data: { id: "drive_file_unmocked", name: "Invoice_Unmocked.pdf" } } };
        }
        assert.fail(`Unexpected tool slug: ${step.tool_slug}`);
      });
      return textReply({ successful: true, data: { results } });
    },
  }));
  t.after(() => mcpHook.mock.restore());

  const record = fixtureChat();
  state.chats.push(record);
  const offered = [
    { name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } },
    { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
    { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: { type: "object" } },
  ];
  // Uses real callComposioTool -> real BrokerClient -> real BrokerComposio!
  const tools = composioSpecs(LOCAL_USER, offered);
  const run = new RunSession(LOCAL_USER, record, { id: "test", name: "Test", provider: "test" }, tools);
  t.after(() => {
    run.stop();
    for (const a of state.artifacts) {
      if (a.file) removeChatFile(a.id);
    }
  });

  // 1. Fetch inbox list, then run a 2-tool batch (Gmail fetch + Drive find folder) omitting `account`.
  const inbox = await run.callTool("inbox", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }],
  }, AbortSignal.timeout(3000));
  assert.equal(inbox.isError, false, inbox.text);

  const twoToolBatch = await run.callTool("batch2", batch, {
    tools: [
      { tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: messageId, format: "full" } },
      { tool_slug: "GOOGLEDRIVE_FIND_FOLDER", arguments: { name_exact: "Invoices" } },
    ],
  }, AbortSignal.timeout(3000));
  assert.equal(twoToolBatch.isError, false, twoToolBatch.text);

  // 2. Download via R2 file.s3url, downloaded_file_content.s3url, nested s3_url, and inline Gmail base64url.
  const dl1 = await run.callTool("dl1", "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000));
  assert.equal(dl1.isError, false, dl1.text);
  assert.equal(r2FetchCount, 1);
  const saved = state.artifacts[0];
  assert.ok(saved?.file);
  assert.equal(saved.file.source, "connector");
  assert.deepEqual(readChatFile(saved.id), pdfBytes);

  attachmentMode = "r2-downloaded";
  assert.equal((await run.callTool("dl2", "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000))).isError, false);
  assert.equal(r2FetchCount, 2);

  attachmentMode = "r2-nested-url";
  assert.equal((await run.callTool("dl3", "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000))).isError, false);
  assert.equal(r2FetchCount, 3);

  for (const [id, mode] of [
    ["dl-org-proj", "r2-org-project-path"],
    ["dl-no-resp", "r2-no-response-path"],
    ["dl-uuid", "r2-opaque-uuid-path"],
  ] as const) {
    attachmentMode = mode;
    const res = await run.callTool(id, "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000));
    assert.equal(res.isError, false, res.text);
  }
  assert.equal(r2FetchCount, 6);

  attachmentMode = "inline-base64";
  const dl4 = await run.callTool("dl4", "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000));
  assert.equal(dl4.isError, false, dl4.text);
  assert.equal(r2FetchCount, 6);
  assert.deepEqual(readChatFile(state.artifacts[state.artifacts.length - 1].id), pdfBytes);

  // 3. Failure stages emit ONLY closed-set ASCII codes (zero URLs, hostnames, or X-Amz params).
  expectedFetchUrl = link;
  const failureCases: [AttachmentMode, RegExp][] = [
    ["r2-401", /could not verify the temporary file \(http-status-401\)/i],
    ["missing-url", /could not verify the temporary file \(missing-s3url\)/i],
    ["bad-path", /could not verify the temporary file \(link-path-toolkit\)/i],
    ["bad-slug-path", /could not verify the temporary file \(link-path-operation\)/i],
    ["bad-encoded-slash", /could not verify the temporary file \(link-path-encoding\)/i],
    ["bad-double-slash", /could not verify the temporary file \(link-path-segment\)/i],
    ["bad-origin", /could not verify the temporary file \(link-origin\)/i],
    ["bad-dup-query", /could not verify the temporary file \(link-query\)/i],
    ["offloaded-preview", /could not verify the temporary file \(batch-confirmed\)/i],
  ];
  for (const [mode, expected] of failureCases) {
    attachmentMode = mode;
    const before: number = r2FetchCount;
    const res = await run.callTool(`fail-${mode}`, "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000));
    assert.equal(res.isError, true);
    assert.match(res.text, expected);
    assert.equal(r2FetchCount, before + (mode === "r2-401" ? 1 : 0));
    assert.doesNotMatch(res.text, /X-Amz-|cloudflarestorage|example\.test|org_fixture|attachment\.pdf/i);
  }

  // 4. Upload the downloaded PDF into Google Drive via unmocked FileTransfers (voice one-time confirmation).
  const uploadPending = run.callTool("up", "google_drive_upload_chat_file", { file_id: saved.id, folder_id: folderId }, AbortSignal.timeout(4000));
  await setImmediate();
  const card = run.current.parts?.find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
  assert.ok(card);
  assert.match(JSON.stringify(card.fields), /Invoices \(folder_fixture_invoices\)/);
  assert.equal(run.decide({ partId: card.id, decision: "approve", via: "voice" }), true);
  const uploaded = await uploadPending;
  assert.equal(uploaded.isError, false, uploaded.text);
  assert.deepEqual(Buffer.concat(uploadedChunks), pdfBytes);
  assert.deepEqual(uploadedPayloads, [{
    session_id: "unmocked_drive_session",
    sync_response_to_workbench: false,
    tools: [{
      tool_slug: "GOOGLEDRIVE_UPLOAD_FILE",
      account: driveHandle,
      arguments: {
        folder_to_upload_to: folderId,
        file_to_upload: { name: "Invoice_Unmocked.pdf", mimetype: "application/pdf", s3key: "drive-s3-key-unmocked" },
      },
    }],
  }]);
  assert.doesNotMatch(JSON.stringify(run.current), /X-Amz-|cloudflarestorage/i);

  // 5. Mid-flight revocation of Gmail Temporary downloads fails closed via broker authority_check.
  attachmentMode = "pause-for-revoke";
  const started = new Promise<void>(resolve => { r2Started = resolve; });
  const inFlight = run.callTool("dl-revoke", "gmail_download_attachment", { message_id: messageId, attachment_id: freshAttId }, AbortSignal.timeout(3000));
  await started;
  gmailConn.attachmentStorage = [{ accountId: gmailHandle, connectedAt: 12, policy: "block" }];
  resumeR2?.();
  const revoked = await inFlight;
  assert.equal(revoked.isError, true);
  assert.match(revoked.text, /could not verify/i);
});

it("routes multi-account Gmail downloads via connected_account_id through unmocked BrokerComposio without cross-account leakage", async t => {
  resetUser(LOCAL_USER);
  const state = user(LOCAL_USER);
  const workId = "ca_gmail_work_e2e";
  const personalId = "ca_gmail_personal_e2e";
  const gmailConn = state.connections.find(c => c.app === "gmail")!;
  Object.assign(gmailConn, {
    state: "ready",
    access: "read",
    readPolicy: "allow",
    live: true,
    accounts: [
      { id: workId, composioId: workId, status: "active", label: "work@example.test", connectedAt: 10 },
      { id: personalId, composioId: personalId, status: "active", label: "personal@example.test", connectedAt: 20 },
    ],
    attachmentStorage: [{ accountId: workId, connectedAt: 10, policy: "allow" }],
  });

  const pdfBytes = Buffer.from("%PDF-1.4\nmulti-account fixture\n%%EOF");
  const link = signedR2Link("/org_fixture/gmail/GMAIL_GET_ATTACHMENT/response/attachment.pdf");
  const broker = startTestBroker({
    attachmentFetch: async (input) => {
      assert.equal(String(input), link);
      return new Response(pdfBytes);
    },
  });
  t.after(() => broker.close());

  broker.vault.writeBlob("composio:oauth", {
    serverUrl: CONNECT_URL,
    tokens: { access_token: "fixture_access_token", token_type: "Bearer" },
  });
  await syncComposioStatusFromBroker();

  const composioProto = BrokerComposio.prototype as unknown as { getComposioClient(): Promise<unknown> };
  const mcpHook = t.mock.method(composioProto, "getComposioClient", async () => ({
    connectionState: "connected",
    close: async () => undefined,
    callTool: async (_name: string, args: Record<string, unknown>) => {
      const [step] = args.tools as { tool_slug: string; connected_account_id?: string; arguments: Record<string, unknown> }[];
      assert.equal(step.connected_account_id, workId);
      const data = step.tool_slug === "GMAIL_FETCH_EMAILS"
        ? { messages: [{ messageId }] }
        : step.tool_slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"
          ? { messageId, attachmentList: [{ attachmentId: freshAttId, filename: "Statement.pdf", mimeType: "application/pdf", size: pdfBytes.length + 11 }] }
          : { file: { s3url: link } };
      return {
        content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results: [{ index: 0, tool_slug: step.tool_slug, response: { successful: true, data } }] } }) }],
      };
    },
  }));
  t.after(() => mcpHook.mock.restore());

  const record = fixtureChat();
  state.chats.push(record);
  const offered = [{
    name: batch,
    inputSchema: { type: "object", properties: { tools: { items: { properties: { connected_account_id: { type: "string" } } } } } },
  }];
  const run = new RunSession(LOCAL_USER, record, { id: "test", name: "Test", provider: "test" }, composioSpecs(LOCAL_USER, offered));
  t.after(() => {
    run.stop();
    for (const a of state.artifacts) {
      if (a.file) removeChatFile(a.id);
    }
  });

  assert.equal((await run.callTool("inbox", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", connected_account_id: workId, arguments: { query: "is:unread" } }],
  }, AbortSignal.timeout(3000))).isError, false);
  assert.equal((await run.callTool("msg", batch, {
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", connected_account_id: workId, arguments: { message_id: messageId, format: "full" } }],
  }, AbortSignal.timeout(3000))).isError, false);

  // Attempting to download from the other connected account must fail cleanly.
  assert.equal((await run.callTool("wrong-acct", "gmail_download_attachment", {
    account: personalId, message_id: messageId, attachment_id: freshAttId,
  }, AbortSignal.timeout(2000))).isError, true);

  // Downloading from the verified account that listed the attachment succeeds via connected_account_id.
  const dl = await run.callTool("ok-acct", "gmail_download_attachment", {
    account: workId, message_id: messageId, attachment_id: freshAttId,
  }, AbortSignal.timeout(3000));
  assert.equal(dl.isError, false, dl.text);
  assert.deepEqual(readChatFile(state.artifacts[0].id), pdfBytes);
});
