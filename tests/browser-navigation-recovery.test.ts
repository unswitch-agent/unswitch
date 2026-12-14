import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { LOCAL_USER } from "../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { startTestBroker } from "./helpers/broker-harness.ts";

const origin = "https://portal.example.test";
const invitation = origin + "/start?token=fixture%2Bfixture%3D";
const current = origin + "/account?state=fixture%2Bredirect%3D#/form?id=fixture-route";
const ctx: ToolContext = {
  userId: LOCAL_USER, chatId: "chat_recovery", chatTitle: "Navigation recovery", projectId: null,
  memoryAllowed: true, privateDataRead: false, externalUntrustedRead: false, userPromptUrls: [invitation],
};

// Exercise the tools, RPC and authority together. Only the guest and proxy
// pipes are synthetic, so no external site, VM or network socket is needed.
function pipeProcess() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return Object.assign(new EventEmitter() as ChildProcessWithoutNullStreams, {
    stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()], kill: () => true,
  });
}

async function recoveryHarness(t: TestContext) {
  const guest = pipeProcess();
  const commands: Record<string, unknown>[] = [];
  const response = { status: 502, url: current, title: "fixture-private-title" };
  const send = (event: Record<string, unknown>) => guest.stdout.write(encodeJsonLine(event));
  attachJsonLineReader(guest.stdin, line => {
    const command = JSON.parse(line) as Record<string, unknown>;
    if (command.op === "boot") {
      send({ op: "ready", sandboxVerified: true });
      return;
    }
    if (command.op === "cookie_checkpoint") {
      send({ op: "reply", id: command.id, ok: true, result: { cookies: [], storage: [] } });
      return;
    }
    commands.push(command);
    send({ op: "reply", id: command.id, ok: true, result: { ...response, docEpoch: commands.length + 1 } });
  });
  const broker = startTestBroker({ browserHooks: {
    getImageStatus: () => ({ ready: true, installed: true, disabled: false, imageDir: null,
      hardwareAccel: { available: true, engine: "hvf" } }),
    spawnProxyWorker: () => {
      const proxy = pipeProcess();
      setImmediate(() => proxy.stdout.write(encodeJsonLine({ op: "ca", pem: "-----BEGIN CERTIFICATE-----" })));
      return proxy;
    },
    launchGuest: () => {
      setImmediate(() => guest.stdout.write("UNSWITCH-BROWSER-GUEST/1\n"));
      return { child: guest, proxyTunnel: new PassThrough(), shutdownComplete: Promise.resolve(), kill: () => {} };
    },
    dispatchBrowser: async () => assert.fail("Unexpected upstream request"),
  } });
  t.after(async () => {
    try { await browserBridge.stopAll(); } finally { broker.close(); }
  });
  await broker.client.call("web.initialize", { apps: [] });
  const tools = new Map(browserTools().map(tool => [tool.name, tool]));
  const open = () => tools.get("browser_open")!.run({ url: "@prompt:1" }, ctx);
  const navigate = async (direction?: string) => tools.get("browser_navigate")!.run({ direction }, ctx);
  return { open, navigate, commands, response, send, client: broker.client };
}

it("reports 502 on open and explicit reload without disclosing or automatically replaying an invitation", async t => {
  const { open, navigate, commands, response } = await recoveryHarness(t);
  const failure = await open();
  assert.equal(failure.isError, true);
  assert.match(failure.summary, /portal\.example\.test.*HTTP 502/);
  assert.match(failure.text, /may have received/i);
  assert.doesNotMatch(JSON.stringify(failure), /Opened|fixture|token=|state=/);
  assert.deepEqual(commands.map(c => c.url), [invitation]);
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.currentUrl, current);

  const retry = await navigate("reload");
  assert.equal(retry.isError, true);
  assert.doesNotMatch(JSON.stringify(retry), /Navigated|fixture|token=|state=/);
  assert.deepEqual(commands.map(c => [c.op, c.url]), [["open", invitation], ["open", current]]);
  response.status = 200;
  const success = await navigate("reload");
  assert.ok(!success.isError);
  assert.equal(success.summary, "Navigated reload");
  assert.equal(commands.length, 3);
});

it("binds reload to the broker's current address, strips extra action fields and rechecks approval", async t => {
  const { open, navigate, commands, response, send, client } = await recoveryHarness(t);
  response.status = 200;
  await open();
  const scopeId = browserBridge.getSnapshotForChat(ctx.chatId)!.scopeId;
  const afterForm = origin + "/submitted#/receipt";
  send({ op: "state", url: afterForm, docEpoch: 3 });
  await client.call("browser.action", { scopeId,
    action: { op: "navigate", direction: "reload", url: invitation, method: "POST", body: "fixture" } });
  assert.deepEqual(commands.at(-1), { id: commands.at(-1)?.id, op: "open", url: afterForm });

  await assert.rejects(navigate(), /Invalid browser navigation/);
  await assert.rejects(client.call("browser.action", { scopeId, action: { op: "navigate", direction: "open", url: invitation } }),
    /Invalid browser navigation/);
  send({ op: "state", url: "https://other.example.test/redirect", docEpoch: 4 });
  await assert.rejects(navigate("reload"), /approval/);
  send({ op: "state", url: current, docEpoch: 5 });
  await client.call("browser.revokeOrigin", { origin });
  await assert.rejects(navigate("reload"), /approval/);
  assert.equal(commands.length, 2);
});
