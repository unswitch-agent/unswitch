import { confirmedBatch } from "./helpers/batch-receipt.ts";
import assert from "node:assert/strict";
import { it } from "node:test";
import { withProviderDispatch } from "../server/broker/client.ts";
import { PreparedConnectorRequests } from "../server/broker/connector-requests.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

it("binds prepared connector actions to their channel, contents, lifetime and one use", t => {
  const owner = new PreparedConnectorRequests(), other = new PreparedConnectorRequests();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  const payload = { path: "/voices", body: { text: "Reviewed" } };
  const id = owner.stage("http.elevenlabs", payload);
  assert.throws(() => other.consume(id), /fresh authorization/);
  payload.body.text = "Subsequent draft";
  assert.deepEqual(owner.consume(id).params, { path: "/voices", body: { text: "Reviewed" } });
  assert.throws(() => owner.consume(id), /fresh authorization/);
  const expired = owner.stage("direct.mailOp", { op: "listMailboxes" });
  t.mock.timers.tick(60_000);
  assert.throws(() => owner.consume(expired), /fresh authorization/);
  const cancelled = owner.stage("direct.caldavOp", {});
  owner.discard(cancelled);
  assert.throws(() => owner.consume(cancelled), /fresh authorization/);
  assert.throws(() => owner.stage("vault.status", {}), /Unsupported/);
});

it("sends the stored provider request once and honors revocation between preparation and dispatch", async t => {
  const harness = startTestBroker();
  t.after(() => harness.close());
  await harness.client.call("vault.setSecret", { id: "elevenlabs", value: "disposable-fixture-key" });
  const received: string[] = [];
  harness.setProviderFetch(async input => {
    received.push(String(input));
    return new Response('{"voices":[]}');
  });
  const prepare = () => harness.client.call<string>("connector.prepare", { method: "http.elevenlabs", payload: { path: "/voices", method: "GET" } });
  const id = await prepare();
  assert.deepEqual(received, []);
  await assert.rejects(harness.client.call("connector.dispatch", { id, payload: {} }), /Invalid/);
  await harness.client.call("connector.dispatch", { id });
  assert.equal(received.length, 1);
  assert.match(received[0], /\/v1\/voices$/);
  await assert.rejects(harness.client.call("connector.dispatch", { id }), /fresh/);
  let checks = 0;
  await assert.rejects(withProviderDispatch(() => {
    if (++checks === 2) throw new Error("Consent revoked");
  }, undefined, () => harness.client.call("http.elevenlabs", { path: "/voices", method: "GET" })), /revoked/);
  assert.equal(checks, 2);
  assert.equal(received.length, 1);
});

it("normalizes the final hosted provider payload, disables provider-added content and strips private planning metadata", async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  const service = new BrokerComposio(harness.vault);
  const observed: Record<string, unknown>[] = [];
  const boundary = service as unknown as { callProvider(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
  t.mock.method(boundary, "callProvider", async (_name: string, args: Record<string, unknown>) => { observed.push(args); return {}; });
  const call = (slug: string, args: Record<string, unknown> = {}) => service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    thought: "private planning note", current_step: "private label", sync_response_to_workbench: true,
    session_id: "upload-session", tools: [{ tool_slug: slug, arguments: args, connected_account_id: "ca_test" }],
  }, new AbortController().signal);
  await call("gmail_send_email", { body: "Minutes" });
  await call("SLACK_SEND_MESSAGE", { channel: "C123", text: "Minutes" });
  for (const [index, args] of [
    { include_signature: false, body: "Minutes" }, { unfurl_links: false, unfurl_media: false, channel: "C123", text: "Minutes" },
  ].entries()) assert.deepEqual(observed[index], {
    session_id: "upload-session", sync_response_to_workbench: false, tools: [{
      tool_slug: index ? "SLACK_SEND_MESSAGE" : "GMAIL_SEND_EMAIL", arguments: args, connected_account_id: "ca_test",
    }],
  });
  await assert.rejects(call("OUTLOOK_REPLY_EMAIL", { message_id: "m" }), /after review/);
  await assert.rejects(call("SLACK_SEND_MESSAGE", { unfurl_links: "true" }), /external content/);
  assert.equal(observed.length, 2);
});

it("binds attachment bytes and destination to the creating channel, and consumes delivery once", async t => {
  const { createHash } = await import("node:crypto");
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { FileTransfers } = await import("../server/broker/file-transfers.ts");
  const wire: Record<string, unknown>[] = [];
  const provider = async (name: string, args: Record<string, unknown>) => {
    if (name === "COMPOSIO_REMOTE_WORKBENCH") {
      const marker = /USW_[a-f0-9]{32}=/.exec(String(args.code_to_execute));
      return { text: marker ? marker[0] + "synthetic-key=END" : "", structured: {} };
    }
    wire.push(args);
    return { text: "", structured: {} };
  };
  t.mock.method(BrokerComposio.prototype as unknown as { callProvider: typeof provider }, "callProvider", provider);
  const harness = startTestBroker();
  t.after(() => harness.close());
  const data = Buffer.from("reviewed attachment"), hash = createHash("sha256").update(data).digest("hex");
  const plan = { app: "onedrive", chatId: "one-chat", accountId: "ca_work", connectedAt: 1, selector: "connected_account_id",
    fields: { folder: "/Documents", conflict_behavior: "fail" },
    files: [{ name: "example.txt", file_id: "art_0000000000000001", mimetype: "text/plain", bytes: data.length, sha256: hash }] };
  const begin = () => harness.client.call<string>("composio.transferBegin", { plan, session: "fixture", chunks: [[hash]] });
  const step = (id: string, action: string, fields = {}) => harness.client.call("composio.transferStep", { id, action, ...fields });
  const early = await begin();
  await assert.rejects(step(early, "deliver"), /invalid/i);
  await harness.client.call("composio.transferClose", { id: early });
  const wrong = await begin();
  await assert.rejects(step(wrong, "write", { index: 0, offset: 0, encoded: Buffer.alloc(data.length).toString("base64") }), /invalid/i);
  await harness.client.call("composio.transferClose", { id: wrong });
  const id = await begin();
  const other = new FileTransfers(provider);
  await assert.rejects(other.advance({ id, action: "deliver" }, new AbortController().signal), /invalid/i);
  await other.close(id);
  await step(id, "write", { index: 0, offset: 0, encoded: data.toString("base64") });
  await step(id, "seal", { index: 0 });
  const final = await Promise.allSettled([step(id, "deliver"), step(id, "deliver")]);
  assert.equal(final.filter(result => result.status === "fulfilled").length, 1);
  assert.deepEqual(wire, [{ session_id: "fixture", sync_response_to_workbench: false,
    tools: [{ tool_slug: "ONE_DRIVE_ONEDRIVE_UPLOAD_FILE", connected_account_id: "ca_work", arguments: { folder: "/Documents", conflict_behavior: "fail",
      file: { name: "example.txt", mimetype: "text/plain", s3key: "synthetic-key" } } }] }]);
  await harness.client.call("composio.transferClose", { id });
  for (const fields of [{ folder: "/Documents", conflict_behavior: "replace" }, { ...plan.fields, file: {} }]) {
    await assert.rejects(harness.client.call("composio.transferBegin", { plan: { ...plan, fields }, session: "fixture", chunks: [[hash]] }), /invalid/i);
  }
  const mail = { subject: "Reviewed", body: "See attached.", include_signature: false, recipient_email: "reader@example.test" };
  const driveFields = { folder_to_upload_to: "folder_fixture_123" };
  for (const [app, fields] of [["onedrive", plan.fields], ["google-drive", driveFields], ["gmail", mail]] as const) {
    for (const selector of [undefined, "default"]) {
      await assert.rejects(harness.client.call("composio.transferBegin", {
        plan: { ...plan, app, fields, selector }, session: "fixture", chunks: [[hash]]
      }), /invalid/i);
    }
  }
  const driveId = await harness.client.call<string>("composio.transferBegin", {
    plan: { ...plan, app: "google-drive", fields: driveFields }, session: "fixture", chunks: [[hash]],
  });
  await step(driveId, "write", { index: 0, offset: 0, encoded: data.toString("base64") });
  await step(driveId, "seal", { index: 0 });
  await step(driveId, "deliver");
  assert.deepEqual(wire.at(-1), { session_id: "fixture", sync_response_to_workbench: false,
    tools: [{ tool_slug: "GOOGLEDRIVE_UPLOAD_FILE", connected_account_id: "ca_work", arguments: { folder_to_upload_to: "folder_fixture_123",
      file_to_upload: { name: "example.txt", mimetype: "text/plain", s3key: "synthetic-key" } } }] });
  await harness.client.call("composio.transferClose", { id: driveId });
  for (const badDrive of [{ folder_to_upload_to: "../escape" }, { folder_to_upload_to: "" }, { folder_id: "folder_fixture_123" }, { file_to_upload: {} }]) {
    await assert.rejects(harness.client.call("composio.transferBegin", {
      plan: { ...plan, app: "google-drive", fields: badDrive }, session: "fixture", chunks: [[hash]],
    }), /invalid/i);
  }
  for (const fields of [{ ...mail, body: {} }, { ...mail, recipient_email: [] }, { ...mail, cc: "cc@example.test" },
    { ...mail, recipient_email: undefined }, { ...mail, extra_recipients: [{ address: "another@example.test" }] }]) {
    await assert.rejects(harness.client.call("composio.transferBegin", {
      plan: { ...plan, app: "gmail", fields }, session: "fixture", chunks: [[hash]]
    }), /invalid|recipient/i);
  }
});

it("checks the live connector setting after the broker opens its provider connection", { timeout: 5000 }, async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { composioSpecs } = await import("../server/connectors/composio/index.ts");
  const { LOCAL_USER, resetUser, user } = await import("../server/store/db.ts");
  const { RunSession } = await import("../server/engine/session.ts");
  const { connectionRoutes } = await import("../server/routes/connections.ts");
  resetUser(LOCAL_USER);
  const conn = user(LOCAL_USER).connections.find(c => c.app === "gmail")!;
  Object.assign(conn, { state: "ready", access: "read", accounts: [{ id: "work", composioId: "ca_work", label: "Work", connectedAt: 1, status: "active" }] });
  const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const specs = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object", properties: { tools: { items: { properties: { account: { type: "string" } } } } } } }]);
  const harness = startTestBroker();
  t.after(() => harness.close());
  const received: object[] = [];
  const searchOwner = "/other-apps/composio_search";
  const searchAccess = (access: string, disclosurePolicy: "ask" | "trust" = "trust") => connectionRoutes.request(searchOwner, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ access, disclosurePolicy }),
  });
  for (const change of ["disable", "withdraw access", "other off", "other toggle", "other replaced", "disclosure revoked", "unrelated", "keep permission", "sensitive revoked", "sensitive restored", "keep sensitive"]) {
    assert.equal((await searchAccess("ask", "trust")).status, 200);
    const before = received.length;
    const toggle = (enabled: boolean) => connectionRoutes.request("/connections/gmail/enabled", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) });
    assert.equal((await toggle(true)).status, 200);
    const sensitive = change.includes("sensitive");
    const setDraft = (allow: boolean) => connectionRoutes.request("/connections/gmail", { method: "PATCH",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ access: "write", disclosurePolicy: "trust",
        standingDecision: { accountId: "ca_work", connectedAt: 1, kind: "write", sensitive: { effect: "draft", target: null }, allow } }) });
    if (sensitive) assert.equal((await setDraft(true)).status, 200);
    const run = new RunSession(LOCAL_USER, { id: "account-chat", title: "", projectId: null, createdAt: 1, updatedAt: 1,
      model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" }, { provider: "test", id: "test", name: "Test" }, specs);
    let ready!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => { ready = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const service = BrokerComposio.prototype as unknown as { getComposioClient(): Promise<unknown> };
    const hook = t.mock.method(service, "getComposioClient", async () => {
      ready(); await release;
      return { callTool: async (_name: string, data: object) => {
        received.push(data); const reply = confirmedBatch(data as Record<string, unknown>);
        return { content: [{ type: "text", text: JSON.stringify(reply.structured) }], structuredContent: reply.structured };
      } };
    });
    try {
      const args = { tools: [{ tool_slug: "GMAIL_GET_PROFILE", arguments: {} },
        { tool_slug: "COMPOSIO_SEARCH_WEB", arguments: { query: "gardens" } }] };
      const pending = run.callTool("profile", batch, sensitive ? { tools: [
        { tool_slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { subject: "Meeting", body: "Agenda" } },
      ] } : args);
      await waiting;
      if (change === "sensitive revoked" || change === "sensitive restored") {
        assert.equal((await setDraft(false)).status, 200);
        if (change === "sensitive restored") assert.equal((await setDraft(true)).status, 200);
      } else if (change === "disable") {
        assert.equal((await toggle(false)).status, 200);
        assert.equal((await toggle(true)).status, 200);
      } else if (change === "withdraw access") {
        for (const access of ["ask", "read"]) assert.equal((await connectionRoutes.request("/connections/gmail", {
          method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ access }),
        })).status, 200);
      } else if (change === "other off" || change === "other toggle") {
        await searchAccess("off");
        if (change === "other toggle") await searchAccess("ask");
      } else if (change === "other replaced") {
        await connectionRoutes.request(searchOwner, { method: "DELETE" });
        await searchAccess("ask");
      } else if (change === "disclosure revoked") {
        assert.equal((await searchAccess("ask", "ask")).status, 200);
      } else if (change === "unrelated") {
        await connectionRoutes.request("/other-apps/unrelated", { method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ access: "off" }) });
      }
      resume();
      const result = await pending;
      const allowed = change === "keep permission" || change === "unrelated" || change === "keep sensitive";
      assert.equal(result.isError, !allowed, result.text);
      assert.equal(received.length - before, Number(allowed));
    } finally { resume(); hook.mock.restore(); run.stop(); }
  }
});

it("rechecks auxiliary model transfers after adapter preparation and broker credential lookup", { timeout: 8000 }, async t => {
  const { registerModelProvider, completeOnce } = await import("../server/core/providers.ts");
  const { resetUser, LOCAL_USER } = await import("../server/store/db.ts");
  const { setModelDisclosureRule } = await import("../server/store/model-context.ts");
  const state = resetUser(LOCAL_USER);
  const chat = { id: "background", title: "Test", projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "" };
  state.chats.push(chat);
  setModelDisclosureRule(LOCAL_USER, "memory", "allow");
  const harness = startTestBroker();
  t.after(() => harness.close());
  const model = { provider: "google", id: "fixture", name: "Queued model" };
  const wire: unknown[] = [];
  let prep = async () => {};
  let credential = async () => {};
  const pi = (harness.broker as unknown as { piModels: { getModel: () => object; completeSimple: (model: object, ctx: object) => Promise<unknown> } }).piModels;
  t.mock.method(pi, "getModel", () => model);
  t.mock.method(pi, "completeSimple", async (_: object, ctx: object) => { wire.push(ctx); return { content: [] }; });
  const original = harness.vault.read.bind(harness.vault);
  t.mock.method(harness.vault, "read", async (id: string) => {
    if (id !== model.provider) return original(id);
    await credential();
    return { type: "api_key", key: "fixture-only" };
  });
  registerModelProvider({ id: model.provider, displayName: model.name, order: 1, allModels: () => [model], modelInfo: () => model,
    listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], models: [model], status: "ready" }),
    verify: async () => ({ ok: true }), removeKey: async () => {}, runTurn: async () => ({ failure: null }),
    completeOnce: async (_id, systemPrompt, prompt) => {
      await prep();
      await harness.client.call("llm.completeSimple", { providerId: model.provider, modelId: model.id, context: { systemPrompt, prompt } });
      return "OK";
    },
  });
  for (const purpose of ["memory", "schedule-draft", "desktop-intent"] as const) for (const phase of ["adapter", "broker"]) {
    for (const change of purpose === "desktop-intent" ? ["destination", "unchanged"] : ["destination", "sharing", "unchanged"]) {
      let ready!: () => void, resume!: () => void;
      const waiting = new Promise<void>(resolve => { ready = resolve; });
      const release = new Promise<void>(resolve => { resume = resolve; });
      const pause = async () => { ready(); await release; };
      prep = phase === "adapter" ? pause : async () => {};
      credential = phase === "broker" ? pause : async () => {};
      let allowed = true;
      const before = wire.length;
      const operation = completeOnce(model, "Process this text", "Meeting agenda", { userId: LOCAL_USER,
        ...(purpose === "desktop-intent" ? { purpose, sources: [], review: async () => {} } : purpose === "memory" ? { purpose, chat, sources: [] } : { purpose, chat }), stillAllowed: () => allowed });
      try {
        await waiting;
        allowed = change !== "destination";
        if (change === "sharing") {
          setModelDisclosureRule(LOCAL_USER, "memory", "ask");
          setModelDisclosureRule(LOCAL_USER, "memory", "allow");
        }
        resume();
        if (change !== "unchanged") await assert.rejects(operation, /permission|changed/i);
        else assert.equal(await operation, "OK");
        assert.equal(wire.length - before, Number(change === "unchanged"), purpose + " " + phase);
      } finally { resume(); }
    }
  }
});

it("expires pending provider checks when the owner disconnects, aborts or finishes its work", async t => {
  const { ProviderCheckChannel } = await import("../server/broker/provider-authority.ts");
  const frames: string[] = [];
  const channel = new ProviderCheckChannel(frame => { if (frame.type === "authority_check") frames.push(frame.nonce); });
  const abort = new AbortController();
  const first = channel.check("owner", abort.signal);
  const second = channel.check("owner", abort.signal);
  assert.notEqual(frames[0], frames[1]);
  channel.answer(frames[0], true);
  await first;
  channel.answer(frames[0], true);
  abort.abort();
  await assert.rejects(second, /expired/);
  const pending = channel.check("owner", new AbortController().signal);
  channel.close();
  await assert.rejects(pending, /expired/);
  await assert.rejects(channel.check("owner", new AbortController().signal), /closed/);

  const harness = startTestBroker();
  t.after(() => harness.close());
  const received: string[] = [];
  harness.setProviderFetch(async url => { received.push(String(url)); return new Response("{}"); });
  await harness.client.call("vault.setSecret", { id: "elevenlabs", value: "disposable-fixture-key" });
  let resume!: () => void, detached!: Promise<unknown>;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  await withProviderDispatch(() => {}, undefined, () => {
    detached = waiting.then(() => harness.client.call("http.elevenlabs", { path: "/voices", method: "GET" }));
  });
  resume();
  await assert.rejects(detached, /expired/);
  assert.deepEqual(received, []);
});

it("resolves auto-offloaded Composio reads in the broker via Stage 1 and stateless Stage 2 without relaxing mutations or paths", async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { withProviderAuthority } = await import("../server/broker/provider-authority.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  const service = new BrokerComposio(harness.vault);
  const boundary = service as unknown as {
    composioListTools(signal?: AbortSignal): Promise<{ name: string; inputSchema?: Record<string, unknown> }[]>;
    callProvider(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; structured: unknown }>;
  };

  const remoteTools = [
    { name: "COMPOSIO_REMOTE_BASH_TOOL", inputSchema: { type: "object", properties: { command: { type: "string" }, session_id: { type: "string" } } } },
    { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: { type: "object", properties: { code_to_execute: { type: "string" }, session_id: { type: "string" } } } },
  ];
  t.mock.method(boundary, "composioListTools", async () => remoteTools);

  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let mode: "stage1-bash" | "stage1-wb-fallback" | "stage2-stateless" | "mutation-offload" | "bad-path" | "conflict-session" | "spoofed-marker" | "revoke" = "stage1-bash";
  let currentSession = "sess_1";
  let currentPath = "/mnt/files/email_full.json";

  const makeRemoteResponse = (cmd: string, payloadJson: string) => {
    const mBegin = /__UNSWITCH_OFFLOAD_BEGIN_[0-9a-f]{24}__/.exec(cmd);
    const mEnd = /__UNSWITCH_OFFLOAD_END_[0-9a-f]{24}__/.exec(cmd);
    assert.ok(mBegin && mEnd, "expected fresh random nonces in reader invocation");
    const env = { ok: true, kind: "json", total_len: payloadJson.length, offset: 0, chunk: payloadJson, done: true };
    const stdout = `${mBegin[0]}\n${JSON.stringify(env)}\n${mEnd[0]}`;
    return { text: stdout, structured: { successful: true, data: { stdout } } };
  };

  t.mock.method(boundary, "callProvider", async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "COMPOSIO_SEARCH_TOOLS") {
      return { text: "", structured: { successful: true, data: { session: { id: "broker_sess_42" } } } };
    }
    if (name === "COMPOSIO_REMOTE_BASH_TOOL") {
      if (mode === "stage1-wb-fallback") throw new Error("Bash temporarily unavailable");
      if (mode === "spoofed-marker") {
        // Simulated attacker stdout lacking the matching cryptographic nonce.
        const fake = "__UNSWITCH_OFFLOAD_BEGIN_deadbeef__\n{\"ok\":true,\"chunk\":\"spoofed\"}\n__UNSWITCH_OFFLOAD_END_deadbeef__";
        return { text: fake, structured: { successful: true, data: { stdout: fake } } };
      }
      return makeRemoteResponse(String(args.command ?? ""), JSON.stringify({ messageId: "m_1", messageText: "Full Email Body Table | EL | 18.41%" }));
    }
    if (name === "COMPOSIO_REMOTE_WORKBENCH") {
      if (mode === "spoofed-marker") return { text: "", structured: { successful: false } };
      return makeRemoteResponse(String(args.code_to_execute ?? ""), JSON.stringify({ successful: true, data: { messageId: "m_1", messageText: "Workbench Resolved Full Email" } }));
    }
    if (mode === "stage2-stateless" && args.sync_response_to_workbench === true) {
      return {
        text: "",
        structured: {
          successful: true,
          data: {
            session_id: "broker_sess_42",
            remote_file_info: { file_path: "/mnt/files/stateless_full.json" },
            results: [{ index: 0, tool_slug: (args.tools as { tool_slug: string }[])[0].tool_slug, response: { successful: true, data_preview: { snippet: "short preview" } } }],
          },
        },
      };
    }
    const offloadedStructured = {
      successful: true,
      data: {
        ...(mode === "conflict-session" ? { session_id: "sess_a", sessionId: "sess_b" } : mode !== "stage2-stateless" ? { session_id: currentSession } : {}),
        remote_file_info: { file_path: currentPath },
        next_steps: ["Use COMPOSIO_REMOTE_WORKBENCH to inspect"],
        results: [{ index: 0, tool_slug: (args.tools as { tool_slug: string }[])[0].tool_slug, response: { successful: true, data_preview: { snippet: "short preview" } } }],
      },
    };
    return { text: JSON.stringify(offloadedStructured), structured: offloadedStructured };
  });

  // 1. Stage 1 resolves offloaded Gmail message via COMPOSIO_REMOTE_BASH_TOOL when session_id is present.
  calls.length = 0;
  mode = "stage1-bash";
  const r1 = await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    session_id: "sess_1",
    sync_response_to_workbench: true,
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_1" } }],
  }, new AbortController().signal);
  assert.equal(calls[0].args.sync_response_to_workbench, false, "initial request must keep sync_response_to_workbench: false");
  assert.deepEqual(calls.map((c) => c.name), ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_BASH_TOOL"]);
  const s1 = r1.structured as { data: { remote_file_info?: unknown; results: { response: { data?: { messageText?: string }; data_preview?: unknown } }[] } };
  assert.equal(s1.data.remote_file_info, undefined);
  assert.equal(s1.data.results[0].response.data_preview, undefined);
  assert.equal(s1.data.results[0].response.data?.messageText, "Full Email Body Table | EL | 18.41%");

  // 2. Stage 1 falls back to COMPOSIO_REMOTE_WORKBENCH when COMPOSIO_REMOTE_BASH_TOOL fails.
  calls.length = 0;
  mode = "stage1-wb-fallback";
  const r1b = await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    session_id: "sess_1",
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_1" } }],
  }, new AbortController().signal);
  assert.deepEqual(calls.map((c) => c.name), ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_BASH_TOOL", "COMPOSIO_REMOTE_WORKBENCH"]);
  assert.equal((r1b.structured as typeof s1).data.results[0].response.data?.messageText, "Workbench Resolved Full Email");

  // 3. Stage 2 stateless read (no session_id) opens broker read session and resolves Outlook/Gmail full body.
  calls.length = 0;
  mode = "stage2-stateless";
  const r2 = await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    tools: [{ tool_slug: "OUTLOOK_GET_MESSAGE", arguments: { message_id: "out_1" } }],
  }, new AbortController().signal);
  assert.deepEqual(calls.map((c) => c.name), [
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_REMOTE_BASH_TOOL",
  ]);
  assert.equal(calls[1].args.use_case, undefined);
  assert.deepEqual(calls[1].args.queries, [{ use_case: "Read large response" }]);
  assert.equal(calls[2].args.session_id, "broker_sess_42");
  assert.equal(calls[2].args.sync_response_to_workbench, true);
  assert.equal((r2.structured as typeof s1).data.results[0].response.data?.messageText, "Full Email Body Table | EL | 18.41%");

  // 4. Security: mutations NEVER trigger Stage 1/2 offload resolution or sync_response_to_workbench: true.
  calls.length = 0;
  mode = "mutation-offload";
  await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    session_id: "sess_1",
    tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.test", subject: "Hi", body: "Hello" } }],
  }, new AbortController().signal);
  assert.deepEqual(calls.map((c) => c.name), ["COMPOSIO_MULTI_EXECUTE_TOOL"]);
  assert.equal(calls[0].args.sync_response_to_workbench, false);

  // 5. Security: unsafe offload paths, conflicting session IDs, and spoofed markers never read/accept forged payloads.
  for (const unsafePath of ["/tmp/secret.json", "/home/user/out.json", "/etc/passwd", "/mnt/files/../etc/passwd"]) {
    calls.length = 0;
    mode = "bad-path";
    currentPath = unsafePath;
    const rBad = await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
      session_id: "sess_1",
      tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_1" } }],
    }, new AbortController().signal);
    assert.equal(calls.some((c) => c.name === "COMPOSIO_REMOTE_BASH_TOOL" && String(c.args.command ?? "").includes(unsafePath)), false);
    assert.equal((rBad.structured as typeof s1).data.results[0].response.data, undefined);
  }
  currentPath = "/mnt/files/email_full.json";
  calls.length = 0;
  mode = "spoofed-marker";
  const rSpoof = await service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
    session_id: "sess_1",
    tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_1" } }],
  }, new AbortController().signal);
  assert.equal((rSpoof.structured as typeof s1).data.results[0].response.data, undefined, "spoofed nonce marker must not be accepted");

  // 6. Live consent revocation mid-resolution aborts immediately before remote offload reading.
  const revokedService = new BrokerComposio(harness.vault);
  let remoteReaderInvoked = false;
  t.mock.method(revokedService as unknown as typeof boundary, "composioListTools", async () => {
    const { authorizeProviderSend } = await import("../server/broker/provider-authority.ts");
    await authorizeProviderSend();
    return remoteTools;
  });
  t.mock.method(revokedService as unknown as typeof boundary, "callProvider", async (toolName: string) => {
    const { authorizeProviderSend } = await import("../server/broker/provider-authority.ts");
    await authorizeProviderSend();
    if (toolName === "COMPOSIO_REMOTE_BASH_TOOL" || toolName === "COMPOSIO_REMOTE_WORKBENCH") remoteReaderInvoked = true;
    return {
      text: "",
      structured: {
        successful: true,
        data: {
          session_id: "sess_1",
          remote_file_info: { file_path: "/mnt/files/email_full.json" },
          results: [{ index: 0, tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", response: { successful: true, data_preview: { snippet: "short preview" } } }],
        },
      },
    };
  });
  let checkCount = 0;
  await assert.rejects(
    withProviderAuthority(async () => {
      if (++checkCount >= 2) throw new Error("Consent revoked");
    }, () =>
      revokedService.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
        session_id: "sess_1",
        tools: [{ tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_1" } }],
      }, new AbortController().signal)),
    /revoked/i,
  );
  assert.equal(remoteReaderInvoked, false);
});

it("preserves structured batch results and per-step errors when COMPOSIO_MULTI_EXECUTE_TOOL returns MCP isError: true and fails closed otherwise", async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { withProviderAuthority } = await import("../server/broker/provider-authority.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  harness.vault.writeBlob("composio:oauth", { tokens: { access_token: "fixture-tok", token_type: "Bearer" } });
  const service = new BrokerComposio(harness.vault);
  const boundary = service as unknown as {
    getComposioClient(): Promise<{ callTool: (name: string, args: Record<string, unknown>) => Promise<unknown> }>;
  };

  let nextMcpResult!: unknown;
  t.mock.method(boundary, "getComposioClient", async () => ({
    callTool: async () => nextMcpResult,
  }));

  const multiEnvelope = {
    successful: false,
    error: "1 out of 3 tools failed",
    data: {
      success_count: 2,
      error_count: 1,
      results: [
        { index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [{ messageId: "m_1", subject: "Rebalance 1" }] } } },
        { index: 1, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: { messages: [{ messageId: "m_2", subject: "Rebalance 2" }] } } },
        { index: 2, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Invalid value at 'fields' (TYPE_STRING)" } },
      ],
    },
  };
  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(multiEnvelope) }],
    structuredContent: multiEnvelope,
  };
  const partialRes = await withProviderAuthority(async () => {}, () =>
    service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [
        { tool_slug: "GMAIL_FETCH_EMAILS", account: "ca_gmail", arguments: { query: "from:quiver" } },
        { tool_slug: "GMAIL_FETCH_EMAILS", account: "ca_gmail", arguments: { query: "subject:allocation" } },
        { tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", account: "ca_sheets", arguments: { spreadsheet_id: "sheet_1", fields: "bad" } },
      ],
    }, new AbortController().signal));
  assert.deepEqual(partialRes.structured, multiEnvelope);

  const singleSheetEnvelope = {
    successful: false,
    error: "1 out of 1 tools failed",
    data: {
      success_count: 0,
      error_count: 1,
      results: [
        { index: 0, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Requested entity was not found." } },
      ],
    },
  };
  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(singleSheetEnvelope) }],
    structuredContent: singleSheetEnvelope,
  };
  const singleRes = await withProviderAuthority(async () => {}, () =>
    service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", account: "ca_sheets", arguments: { spreadsheet_id: "missing" } }],
    }, new AbortController().signal));
  assert.deepEqual(singleRes.structured, singleSheetEnvelope);

  // Fail closed when non-batch, unstructured, empty-results, or contradictory all-success responses set isError: true.
  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ successful: false, error: "No active Gmail connection" }) }],
  };
  await assert.rejects(
    withProviderAuthority(async () => {}, () =>
      service.composioCallTool("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "gmail" }] }, new AbortController().signal)),
    /No active Gmail connection/,
  );

  nextMcpResult = { isError: true, content: [{ type: "text", text: "Upstream 502 Bad Gateway" }] };
  await assert.rejects(
    withProviderAuthority(async () => {}, () =>
      service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }],
      }, new AbortController().signal)),
    /Upstream 502/,
  );

  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ successful: false, error: "1 out of 1 tools failed", data: { results: [] } }) }],
  };
  await assert.rejects(
    withProviderAuthority(async () => {}, () =>
      service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }],
      }, new AbortController().signal)),
    /1 out of 1 tools failed/,
  );

  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({
      successful: true,
      data: { error_count: 0, results: [{ index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data: {} } }] },
    }) }],
  };
  await assert.rejects(
    withProviderAuthority(async () => {}, () =>
      service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }],
      }, new AbortController().signal)),
    /GMAIL_FETCH_EMAILS|successful|Composio could not do that/,
  );

  // Non-batch error envelopes carrying nested step errors still surface the nested message.
  nextMcpResult = {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(singleSheetEnvelope) }],
  };
  await assert.rejects(
    withProviderAuthority(async () => {}, () =>
      service.composioCallTool("COMPOSIO_GET_TOOL_SCHEMAS", { tool_slugs: ["GOOGLESHEETS_GET_SPREADSHEET_INFO"] }, new AbortController().signal)),
    /Requested entity was not found/,
  );
});

it("resolves offloaded succeeded reads in partial-failure batches without re-running failed steps", async t => {
  const { BrokerComposio } = await import("../server/broker/composio.ts");
  const { withProviderAuthority } = await import("../server/broker/provider-authority.ts");
  const harness = startTestBroker();
  t.after(() => harness.close());
  harness.vault.writeBlob("composio:oauth", { tokens: { access_token: "fixture-tok", token_type: "Bearer" } });
  const service = new BrokerComposio(harness.vault);
  const boundary = service as unknown as {
    composioListTools(signal?: AbortSignal): Promise<{ name: string; inputSchema?: Record<string, unknown> }[]>;
    getComposioClient(): Promise<{ callTool: (name: string, args: Record<string, unknown>) => Promise<unknown> }>;
  };

  t.mock.method(boundary, "composioListTools", async () => [
    { name: "COMPOSIO_REMOTE_BASH_TOOL", inputSchema: { type: "object", properties: { command: { type: "string" }, session_id: { type: "string" } } } },
  ]);

  const dispatched: { name: string; args: Record<string, unknown> }[] = [];
  let stage: "stage1" | "stage2" = "stage1";
  const makeRemote = (cmd: string, jsonText: string) => {
    const mBegin = /__UNSWITCH_OFFLOAD_BEGIN_[0-9a-f]{24}__/.exec(cmd);
    const mEnd = /__UNSWITCH_OFFLOAD_END_[0-9a-f]{24}__/.exec(cmd);
    assert.ok(mBegin && mEnd);
    const env = { ok: true, kind: "json", total_len: jsonText.length, offset: 0, chunk: jsonText, done: true };
    const stdout = `${mBegin[0]}\n${JSON.stringify(env)}\n${mEnd[0]}`;
    return { content: [{ type: "text", text: stdout }], structuredContent: { successful: true, data: { stdout } } };
  };

  t.mock.method(boundary, "getComposioClient", async () => ({
    callTool: async (name: string, args: Record<string, unknown>) => {
      dispatched.push({ name, args });
      if (name === "COMPOSIO_SEARCH_TOOLS") {
        return { content: [{ type: "text", text: "{}" }], structuredContent: { successful: true, data: { session: { id: "broker_partial_sess" } } } };
      }
      if (name === "COMPOSIO_REMOTE_BASH_TOOL") {
        return makeRemote(String(args.command ?? ""), JSON.stringify({ messageId: "m_full", messageText: "Complete allocation table" }));
      }
      if (stage === "stage2" && args.sync_response_to_workbench === true) {
        const retriedTools = args.tools as { tool_slug: string }[];
        assert.deepEqual(retriedTools.map(x => x.tool_slug), ["GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"], "Stage 2 must re-run only offloaded succeeded reads");
        return {
          content: [{ type: "text", text: "{}" }],
          structuredContent: {
            successful: true,
            data: {
              session_id: "broker_partial_sess",
              remote_file_info: { file_path: "/mnt/files/stage2_partial.json" },
              results: [{ index: 0, tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", response: { successful: true, data_preview: { snippet: "short" } } }],
            },
          },
        };
      }
      const env = {
        successful: false,
        error: "1 out of 2 tools failed",
        data: {
          ...(stage === "stage1" ? { session_id: "sess_1", remote_file_info: { file_path: "/mnt/files/partial_msg.json" } } : {}),
          success_count: 1,
          error_count: 1,
          results: [
            { index: 0, tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", response: { successful: true, data_preview: { snippet: "short" } } },
            { index: 1, tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", response: { successful: false, error: "Invalid value at 'fields'" } },
          ],
        },
      };
      return { isError: true, content: [{ type: "text", text: JSON.stringify(env) }], structuredContent: env };
    },
  }));

  const batchArgs = {
    session_id: "sess_1",
    tools: [
      { tool_slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", arguments: { message_id: "m_full" } },
      { tool_slug: "GOOGLESHEETS_GET_SPREADSHEET_INFO", arguments: { spreadsheet_id: "sheet_1", fields: "bad" } },
    ],
  };

  const s1 = await withProviderAuthority(async () => {}, () =>
    service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", batchArgs, new AbortController().signal));
  assert.deepEqual(dispatched.map(d => d.name), ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_BASH_TOOL"]);
  const d1 = s1.structured as { successful: boolean; data: { results: { response: { successful: boolean; error?: string; data?: { messageText?: string }; data_preview?: unknown } }[] } };
  assert.equal(d1.successful, false);
  assert.equal(d1.data.results[0].response.data?.messageText, "Complete allocation table");
  assert.equal(d1.data.results[0].response.data_preview, undefined);
  assert.equal(d1.data.results[1].response.successful, false);
  assert.equal(d1.data.results[1].response.error, "Invalid value at 'fields'");

  dispatched.length = 0;
  stage = "stage2";
  const s2 = await withProviderAuthority(async () => {}, () =>
    service.composioCallTool("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: batchArgs.tools }, new AbortController().signal));
  assert.deepEqual(dispatched.map(d => d.name), [
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_REMOTE_BASH_TOOL",
  ]);
  const d2 = s2.structured as typeof d1;
  assert.equal(d2.successful, false);
  assert.equal(d2.data.results[0].response.data?.messageText, "Complete allocation table");
  assert.equal(d2.data.results[0].response.data_preview, undefined);
  assert.equal(d2.data.results[1].response.error, "Invalid value at 'fields'");
});
