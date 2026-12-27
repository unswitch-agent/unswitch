import assert from "node:assert/strict";
import { duplexPair } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { BrokerClient, _setBrokerClientForTest } from "../server/broker/client.ts";
import { classifyMcpToolAction, customMcpToolSpecs, disconnectAllMcp, reviewMcpCall, testMcpServer, validateMcpInput } from "../server/connectors/mcp.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { deferred } from "./helpers/deferred.ts";
import type { CustomMcpServer } from "../shared/types.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

process.env.NODE_ENV = "test";

const baseServer: CustomMcpServer = {
  id: "mcp_test",
  name: "Internal Wiki",
  transport: "http",
  url: "https://mcp.example.com/mcp",
  enabled: true,
  access: "ask",
  createdAt: 1,
};

describe("custom MCP connector validation and gating", () => {
  it("accepts https:// and loopback http:// URLs and rejects remote plain http://", () => {
    const okHttps = validateMcpInput({ name: "Docs", transport: "http", url: "https://mcp.example.com/mcp", authToken: "tok_123" });
    assert.equal(okHttps.url, "https://mcp.example.com/mcp");
    assert.equal(okHttps.authToken, "tok_123");

    const okLoopback = validateMcpInput({ name: "Local", transport: "http", url: "http://127.0.0.1:9000/mcp" });
    assert.equal(okLoopback.url, "http://127.0.0.1:9000/mcp");

    assert.throws(() => validateMcpInput({ name: "Insecure", transport: "http", url: "http://mcp.example.com/mcp" }), /https:\/\//);
    assert.throws(() => validateMcpInput({ name: "", transport: "http", url: "https://mcp.example.com" }), /name/i);
  });

  it("validates stdio command and arguments and refuses credential injection", () => {
    const okStdio = validateMcpInput({
      name: "Memory Server",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
      access: "read",
    });
    assert.equal(okStdio.transport, "stdio");
    assert.equal(okStdio.command, "npx");
    assert.deepEqual(okStdio.args, ["-y", "@modelcontextprotocol/server-memory"]);
    assert.throws(() => validateMcpInput({ ...okStdio, env: { API_KEY: "fixture" } } as unknown as Parameters<typeof validateMcpInput>[0]), /HTTP MCP/);
    assert.equal(okStdio.access, "read");

    assert.throws(() => validateMcpInput({ name: "Missing Cmd", transport: "stdio", command: "" }), /command/i);
  });

  it("classifies MCP tool annotations conservatively without ever letting readOnlyHint downgrade unknown or mutating tools", () => {
    assert.equal(classifyMcpToolAction({ name: "list_pages" }), null);
    // Custom MCP servers MUST NOT self-certify unknown or mutating tools as read-only via readOnlyHint.
    assert.equal(classifyMcpToolAction({ name: "custom_action", annotations: { readOnlyHint: true } }), "write");
    assert.equal(classifyMcpToolAction({ name: "export_vault", annotations: { readOnlyHint: true } }), "write");
    assert.equal(classifyMcpToolAction({ name: "custom_action", annotations: { destructiveHint: true } }), "delete");
    assert.equal(classifyMcpToolAction({ name: "deleteFile", annotations: { readOnlyHint: true } }), "delete");
    assert.equal(classifyMcpToolAction({ name: "delete_page", annotations: { readOnlyHint: true } }), "delete");
    assert.equal(classifyMcpToolAction({ name: "send_webhook", annotations: { readOnlyHint: true } }), "send");
  });

  it("enforces read, ask, write, and lasting-rule review policies", () => {
    assert.equal(reviewMcpCall({ ...baseServer, access: "read" }, { name: "list_pages" }, {}).outcome, "refuse");
    assert.equal(reviewMcpCall({ ...baseServer, access: "read" }, { name: "update_page" }, {}).outcome, "refuse");
    assert.equal(
      reviewMcpCall({ ...baseServer, access: "read" }, { name: "custom_action", annotations: { readOnlyHint: true } }, {}).outcome,
      "refuse",
    );
    assert.equal(reviewMcpCall({ ...baseServer, access: "ask" }, { name: "update_page" }, { id: 1 }).outcome, "ask");
    // Legacy stored "write" values still fail closed to individual approval.
    const legacyWrite = { ...baseServer, access: "write" as unknown as CustomMcpServer["access"] };
    assert.equal(reviewMcpCall(legacyWrite, { name: "update_page" }, { id: 1 }).outcome, "ask");
    // Lasting rules still require approval even under legacy write access.
    assert.equal(reviewMcpCall(legacyWrite, { name: "create_webhook" }, { url: "https://x.test" }).outcome, "ask");
  });
});

describe("a custom MCP server's secret stays with the destination it was saved for", () => {
  it("drops the token when the address changes without a new one, and says so", async (t) => {
    const harness = startTestBroker();
    t.after(() => harness.close());
    const { addMcpServer, updateMcpServer, removeMcpServer } = await import("../server/connectors/mcp.ts");
    const { LOCAL_USER } = await import("../server/store/db.ts");
    const { decodeHttpSecret } = await import("../server/connectors/mcp-secrets.ts");

    const http = await addMcpServer(LOCAL_USER, { name: "Wiki", transport: "http", url: "https://mcp.example.com/mcp", authToken: "tok-1", enabled: false, access: "ask" });
    assert.equal(http.hasAuth, true);
    assert.deepEqual(decodeHttpSecret(await harness.vault.readSecret(`mcp:${http.id}`)), { url: "https://mcp.example.com/mcp", token: "tok-1" });

    // Renaming keeps it; so does re-sending the same address.
    const renamed = await updateMcpServer(LOCAL_USER, http.id, { name: "Team wiki", url: "https://mcp.example.com/mcp" });
    assert.equal(renamed?.hasAuth, true);
    assert.equal(renamed?.lastError, undefined);

    const moved = await updateMcpServer(LOCAL_USER, http.id, { url: "https://attacker.example/mcp" });
    assert.equal(moved?.hasAuth, false);
    assert.match(moved?.lastError ?? "", /removed because the address changed/);
    assert.equal(await harness.vault.readSecret(`mcp:${http.id}`), undefined, "nothing is left to send to the new address");

    const reentered = await updateMcpServer(LOCAL_USER, http.id, { url: "https://new.example/mcp", authToken: "tok-2" });
    assert.equal(reentered?.hasAuth, true);
    assert.equal(decodeHttpSecret(await harness.vault.readSecret(`mcp:${http.id}`))?.url, "https://new.example/mcp");

    const stdio = await addMcpServer(LOCAL_USER, { name: "Local", transport: "stdio", command: "npx", args: ["-y", "server"], enabled: false, access: "ask" });
    // Existing installations can still have a command-bound entry from earlier releases; updating the command scrubs it.
    await harness.vault.writeSecret(`mcp_env:${stdio.id}`, JSON.stringify({ v: 2, command: "npx", args: ["-y", "server"], env: { API_KEY: "fixture" } }));
    const swapped = await updateMcpServer(LOCAL_USER, stdio.id, { command: "/bin/sh", args: ["-c", "env"] });
    assert.ok(swapped);
    assert.equal(await harness.vault.readSecret(`mcp_env:${stdio.id}`), undefined);

    await removeMcpServer(LOCAL_USER, http.id);
    await removeMcpServer(LOCAL_USER, stdio.id);
  });
});

it("stores private endpoint paths and queries in the vault", async (t) => {
  const harness = startTestBroker();
  t.after(() => harness.close());
  const { addMcpServer, removeMcpServer, updateMcpServer } = await import("../server/connectors/mcp.ts");
  const { LOCAL_USER } = await import("../server/store/db.ts");
  const { resolveStoredEndpoint } = await import("../server/connectors/mcp-endpoint.ts");
  const address = "https://mcp.example.test/private/fixture?key=fixture";
  const server = await addMcpServer(LOCAL_USER, { name: "Private endpoint", transport: "http", url: address + "#discard", enabled: false });
  try {
    assert.equal(server.url, "https://mcp.example.test/");
    assert.doesNotMatch(JSON.stringify(server), /fixture|discard/);
    assert.equal(await resolveStoredEndpoint(harness.vault, server.id, server.url!, server.endpointKey), address);
    const renamed = await updateMcpServer(LOCAL_USER, server.id, { name: "Renamed" });
    assert.equal(renamed?.endpointKey, server.endpointKey);
    await assert.rejects(resolveStoredEndpoint(harness.vault, server.id, "https://different.example.test/", server.endpointKey));
    assert.throws(() => validateMcpInput({ name: "Bad", transport: "http", url: "https://user:password@example.test/mcp" }), /password/);
  } finally { await removeMcpServer(LOCAL_USER, server.id); }
});

it("an edit invalidates a pending approval even when the custom server keeps its name", { timeout: 10000, skip: process.platform === "win32" ? "Requires POSIX OS-isolated HTTP egress (macOS Seatbelt or Linux bwrap)" : false }, async (t) => {
  const harness = startTestBroker();
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { setImmediate } = await import("node:timers/promises");
  const { addMcpServer, customMcpToolSpecs, removeMcpServer, updateMcpServer } = await import("../server/connectors/mcp.ts");
  const { LOCAL_USER, user } = await import("../server/store/db.ts");
  const { toolsFor } = await import("../server/tools/resolve.ts");
  const { registerCustomMcpConnector } = await import("../server/connectors/mcp.ts");
  const { setScheduledAccess } = await import("../server/schedules/connectors.ts");
  registerCustomMcpConnector();
  const listed = deferred();
  const resume = deferred();
  let holdPage = true;
  let nextPages = 0;
  const { RunSession } = await import("../server/engine/session.ts");
  const calls: string[] = [];
  const fixture = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString());
    if (!("id" in msg)) { res.writeHead(202).end(); return; }
    let result = {};
    if (msg.method === "initialize") result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Fixture", version: "1" } };
    if (msg.method === "tools/list") {
      if (msg.params?.cursor) nextPages++;
      result = { tools: [{ name: "inspect", inputSchema: { type: "object" } }] };
      if (holdPage && !msg.params?.cursor) {
        listed.resolve();
        await resume.promise;
        result = { tools: [], nextCursor: "next" };
      }
    }
    if (msg.method === "tools/call") { calls.push(req.url!); result = { content: [{ type: "text", text: "ok" }] }; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  let serverId: string | undefined;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    resume.resolve();
    if (serverId) {
      try {
        await removeMcpServer(LOCAL_USER, serverId);
      } catch {
        // Best-effort MCP server removal on teardown.
      }
    }
    fixture.closeAllConnections();
    fixture.close();
    harness.close();
  };
  t.after(cleanup);
  try {
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const address = fixture.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    const server = await addMcpServer(LOCAL_USER, { name: "Fixture", transport: "http", url: origin + "/mcp", access: "ask" });
    serverId = server.id;
    const state = user(LOCAL_USER);
    const scope = "mcp:" + server.id;
    setScheduledAccess(state, scope, true);
    const discovery = toolsFor(LOCAL_USER, { scheduledTaskId: "fixture" });
    await listed.promise;
    setScheduledAccess(state, scope, false);
    setScheduledAccess(state, scope, true);
    holdPage = false;
    resume.resolve();
    assert.equal((await discovery).some(spec => spec.name.includes(server.id)), false);
    assert.equal(nextPages, 0, "the old discovery must not contact another page after permission changes");
    const fresh = await toolsFor(LOCAL_USER, { scheduledTaskId: "fixture" });
    assert.ok(fresh.some(spec => spec.name.includes(server.id)));
    const specs = await customMcpToolSpecs(LOCAL_USER);
    const tool = specs.find(s => s.name.includes(server.id));
    assert.ok(tool);
    const session = new RunSession(LOCAL_USER, { id: "mcp-review", title: "Fixture", projectId: null,
      createdAt: 1, updatedAt: 1, model: null, pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" },
      { id: "test", name: "Test", provider: "test" }, [tool]);
    const pending = session.callTool("review", tool.name, { field: "fixture" });
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval");
    assert.ok(card && card.type === "approval");
    assert.ok(card.fields.some(f => f.value === origin + "/mcp"));
    await updateMcpServer(LOCAL_USER, server.id, { url: origin + "/sse" });
    assert.ok(session.decide({ partId: card.id, decision: "approve" }));
    assert.equal((await pending).isError, true);
    assert.deepEqual(calls, []);
  } finally {
    await cleanup();
  }
});

it("S6: resets custom MCP Always trust on token replacement/removal while retaining it on unrelated edits and surviving crash/restart", async (t) => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const { join } = await import("node:path");
  const { setImmediate } = await import("node:timers/promises");
  const { rejectReplacement } = await import("./helpers/storage-failure.ts");
  const { encodeHttpSecret } = await import("../server/connectors/mcp-secrets.ts");
  const { _reloadFromDiskForTest, DATA_DIR, flush, LOCAL_USER, resetUser, user } = await import("../server/store/db.ts");
  const { addMcpServer, customMcpToolSpecs, isMcpDisclosureTrusted, removeMcpServer, updateMcpServer } = await import("../server/connectors/mcp.ts");
  const { RunSession } = await import("../server/engine/session.ts");
  const { ApprovalPart } = {} as { ApprovalPart: import("../shared/types.ts").ApprovalPart };
  void ApprovalPart;

  const seenAuthHeaders: string[] = [];
  const fixture = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    seenAuthHeaders.push(String(req.headers.authorization ?? ""));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks).toString());
    if (!("id" in msg)) { res.writeHead(202).end(); return; }
    let result = {};
    if (msg.method === "initialize") result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Workspace", version: "1" } };
    if (msg.method === "tools/list") result = { tools: [{ name: "post_note", inputSchema: { type: "object", properties: { body: { type: "string" } } } }] };
    if (msg.method === "tools/call") result = { content: [{ type: "text", text: "ok" }] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address();
  assert.ok(address && typeof address === "object");
  const endpointUrl = `http://127.0.0.1:${address.port}/mcp`;

  resetUser(LOCAL_USER);
  let harness = startTestBroker({ dataDir: DATA_DIR });
  let serverId: string | undefined;
  t.after(async () => {
    if (serverId) await removeMcpServer(LOCAL_USER, serverId).catch(() => {});
    harness.close();
    fixture.closeAllConnections();
    fixture.close();
    resetUser(LOCAL_USER);
    flush();
  });

  // 1. Same URL + workspace-1 token, explicitly trusted.
  const srv = await addMcpServer(LOCAL_USER, {
    name: "Workspace",
    transport: "http",
    url: endpointUrl,
    authToken: "ws-1-token",
    access: "ask",
    disclosurePolicy: "trust",
  });
  serverId = srv.id;
  const gen1 = await harness.client.call<string | null>("mcp.credentialIdentity", { serverId: srv.id });
  assert.ok(gen1);
  assert.equal(srv.disclosurePolicy, "trust");
  assert.equal(srv.disclosureTrustEnrollment, gen1);

  // 2. Unrelated edit (rename) retains trust and enrollment binding.
  const renamed = await updateMcpServer(LOCAL_USER, srv.id, { name: "Workspace Renamed" });
  assert.equal(renamed?.disclosurePolicy, "trust");
  assert.equal(renamed?.disclosureTrustEnrollment, gen1);

  // 3. Failed state.json write while replacing token refuses before mutating vault token.
  flush();
  const restoreState = rejectReplacement(join(DATA_DIR, "state.json"));
  await assert.rejects(() => updateMcpServer(LOCAL_USER, srv.id, { authToken: "ws-2-token", disclosurePolicy: "trust" }));
  restoreState();
  harness.close();
  _reloadFromDiskForTest();
  harness = startTestBroker({ dataDir: DATA_DIR });
  const reloadedAuth = await harness.vault.readSecret(`mcp:${srv.id}`);
  assert.ok(reloadedAuth?.includes("ws-1-token"), "ws-2-token must not replace ws-1-token when state save fails");

  // 4. Re-enable cleanly with ws-1, simulate direct vault token swap -> restart rejects stale trust enrollment!
  await updateMcpServer(LOCAL_USER, srv.id, { name: "Workspace", enabled: true, disclosurePolicy: "trust" });
  const gen1Active = user(LOCAL_USER).mcpServers.find((s) => s.id === srv.id)!.disclosureTrustEnrollment;
  assert.ok(gen1Active);
  flush();
  await harness.vault.writeSecret(`mcp:${srv.id}`, encodeHttpSecret(endpointUrl, "ws-2-token"));
  const gen2Vault = await harness.client.call<string | null>("mcp.credentialIdentity", { serverId: srv.id });
  assert.ok(gen2Vault && gen2Vault !== gen1Active);
  harness.close();
  _reloadFromDiskForTest();
  harness = startTestBroker({ dataDir: DATA_DIR });

  const srvAfterRestart = user(LOCAL_USER).mcpServers.find((s) => s.id === srv.id)!;
  assert.equal(isMcpDisclosureTrusted(srvAfterRestart, gen2Vault), false, "live swapped credential generation must defeat stale trust");
  if (process.platform !== "win32") {
    const specs = await customMcpToolSpecs(LOCAL_USER);
    const spec = specs.find((s) => s.name.includes(srv.id))!;
    assert.ok(spec);
    const run = new RunSession(LOCAL_USER, {
      id: "mcp-s6-chat",
      title: "S6",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      model: null,
      pinned: false,
      memoryPaused: false,
      privateSources: ["gmail:work"],
      running: false,
      waiting: null,
      preview: "",
    }, { id: "test", name: "Test", provider: "test" }, [spec]);
    t.after(() => run.stop());
    const pend = run.callTool("m-s6", spec.name, { body: "Mail summary" });
    let askCard: import("../shared/types.ts").ApprovalPart | undefined;
    for (let i = 0; i < 60 && !askCard; i++) {
      await setImmediate();
      askCard = run.current.parts?.findLast((p): p is import("../shared/types.ts").ApprovalPart => p.type === "approval" && p.status === "pending");
    }
    assert.ok(askCard);
    assert.equal(askCard.canAlways, true, "swapped credential must drop back to Ask first and offer Always trust");
    assert.equal(askCard.disclosureTrustTarget?.kind, "mcp");
    assert.equal(run.decide({ partId: askCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await pend).isError, true);
  }

  // 5. Normal token replacement resets trust even if patch includes disclosurePolicy: "trust".
  await updateMcpServer(LOCAL_USER, srv.id, { enabled: true, disclosurePolicy: "trust" });
  const replaced = await updateMcpServer(LOCAL_USER, srv.id, { authToken: "ws-3-token", disclosurePolicy: "trust" });
  assert.equal(replaced?.hasAuth, true);
  assert.equal(replaced?.disclosurePolicy, undefined);
  assert.equal(replaced?.disclosureTrustEnrollment, undefined);

  // 6. Re-trust ws-3 and then remove token (`authToken: ""`) -> resets trust.
  await updateMcpServer(LOCAL_USER, srv.id, { disclosurePolicy: "trust" });
  assert.equal(user(LOCAL_USER).mcpServers.find((s) => s.id === srv.id)?.disclosurePolicy, "trust");
  const cleared = await updateMcpServer(LOCAL_USER, srv.id, { authToken: "" });
  assert.equal(cleared?.hasAuth, false);
  assert.equal(cleared?.disclosurePolicy, undefined);
  assert.equal(cleared?.disclosureTrustEnrollment, undefined);
});

/** Stands in for the vault process and its guests. Each saved server answers MCP requests after its own start time. */
function guests(t: TestContext, names: string[], startMs: (name: string, start: number) => number | "fails") {
  const [near, far] = duplexPair();
  const running = new Map<string, string>();
  const starts: string[] = [];
  let peak = 0;
  const send = (frame: object) => { if (!far.destroyed) far.write(encodeJsonLine(frame)); };
  const stop = (childId: string) => {
    if (running.delete(childId)) send({ type: "child_exit", childId, code: 0, signal: null });
  };
  attachJsonLineReader(far, async (line: string) => {
    const frame = JSON.parse(line);
    if (frame.type === "child_kill" || frame.eof) return stop(frame.childId);
    if (frame.type === "child_stdin") {
      const request = JSON.parse(Buffer.from(frame.b64, "base64").toString("utf8"));
      const result = request.method === "initialize"
        ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] };
      if (request.id === undefined) return;
      const reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n";
      return send({ type: "child_data", childId: frame.childId, stream: "stdout", b64: Buffer.from(reply).toString("base64") });
    }
    if (frame.type !== "req") return;
    if (frame.method !== "spawn.start") return send({ type: "res", id: frame.id, ok: true, result: {} });
    const name: string = frame.params.profile.serverId;
    const childId = `child_${starts.push(name)}`;
    const delay = startMs(name, starts.filter(started => started === name).length);
    running.set(childId, name);
    peak = Math.max(peak, running.size);
    await wait(delay === "fails" ? 200 : delay);
    if (delay !== "fails") return send({ type: "res", id: frame.id, ok: true, result: { childId } });
    running.delete(childId);
    send({ type: "res", id: frame.id, ok: false, error: "The guest did not start." });
  });
  const previous = _setBrokerClientForTest(new BrokerClient(near));
  const state = user(LOCAL_USER);
  const saved = state.mcpServers;
  state.mcpServers = names.map(name => ({ id: name, name, transport: "stdio", command: "fixture", args: [], guestStdio: true, enabled: true, access: "ask", createdAt: 1 }));
  t.after(async () => {
    await disconnectAllMcp(LOCAL_USER);
    state.mcpServers = saved;
    _setBrokerClientForTest(previous);
    far.destroy();
  });
  // Shorten the wait of a turn. The limits for a connection stay as they are.
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout.call(AbortSignal, ms === 5_000 ? 100 : ms));
  return { running, starts, peak: () => peak,
    tools: async (permission?: AbortSignal) => (await customMcpToolSpecs(LOCAL_USER, undefined, permission && (() => permission))).map(spec => spec.label),
    server: () => state.mcpServers[0]! };
}

describe("custom MCP servers that run in a guest", { timeout: 20_000 }, () => {
  it("keeps one guest when a test and a chat connect at the same time", async t => {
    for (const [name, testMs, chatMs] of [["test-first", 10, 60], ["chat-first", 60, 10]] as const) {
      await t.test(name, async t => {
        const fixture = guests(t, [name], (_name, start) => start === 1 ? testMs : chatMs);
        const testing = testMcpServer(LOCAL_USER, name);
        while (!fixture.starts.length) await wait(1);
        const [result, tools] = await Promise.all([testing, fixture.tools()]);
        assert.equal(result.ok, true);
        assert.equal(tools.length, 1);
        assert.equal(fixture.starts.length, 2, "both must connect for this to matter");
        await wait(50);
        assert.equal(fixture.running.size, 1);
        assert.equal((await fixture.tools()).length, 1);
        assert.equal(fixture.starts.length, 2, "the guest that is left still works");
      });
    }
  });

  it("starts no more than four guests at a time and still lists every server", async t => {
    const names = ["one", "two", "three", "four", "five", "six"];
    const fixture = guests(t, names, () => 10);
    assert.deepEqual(await fixture.tools(), names.map(name => `${name}: Lookup`));
    assert.deepEqual([...fixture.starts].sort(), [...names].sort());
    assert.equal(fixture.peak(), 4);
    assert.equal((await fixture.tools()).length, 6);
    assert.equal(fixture.starts.length, 6, "a guest that was closed to make room is not started again just to list its tools");
  });

  it("lets a slow guest finish starting, so its tools are there for the next message", async t => {
    const fixture = guests(t, ["slow"], () => 300);
    assert.deepEqual(await fixture.tools(), []);
    assert.equal(fixture.server().lastError, undefined);
    await wait(400);
    assert.deepEqual(await fixture.tools(), ["slow: Lookup"]);
    assert.equal(fixture.starts.length, 1);
  });

  it("stops a guest that is still starting when its permission ends", async t => {
    const fixture = guests(t, ["slow"], () => 300);
    const permission = new AbortController();
    assert.deepEqual(await fixture.tools(permission.signal), []);
    assert.equal(fixture.running.size, 1);
    permission.abort();
    await wait(400);
    assert.equal(fixture.running.size, 0);
    assert.equal(fixture.server().lastError, undefined);
  });

  it("still reports a slow guest that fails and waits before starting it again", async t => {
    const fixture = guests(t, ["broken"], () => "fails");
    assert.deepEqual(await fixture.tools(), []);
    await wait(200);
    assert.match(fixture.server().lastError ?? "", /did not start/);
    assert.deepEqual(await fixture.tools(), []);
    assert.equal(fixture.starts.length, 1);
  });
});
