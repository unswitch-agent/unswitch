import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import { BROWSER_MAX_BLOCKED_ORIGINS } from "../server/broker/browser-egress-gate.ts";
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
  const proxy = pipeProcess();
  const attempts: [host: string, destination: string][] = [];
  let requestId = 0;
  const commands: Record<string, unknown>[] = [];
  const response = { status: 502, url: current, title: "fixture-private-title" };
  const send = (event: Record<string, unknown>) => guest.stdout.write(encodeJsonLine(event));
  attachJsonLineReader(guest.stdin, async line => {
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
    const docEpoch = commands.length + 1;
    if (attempts.length) {
      send({ op: "state", url: response.url, docEpoch });
      for (const [host, destination] of attempts.splice(0)) {
        const reply = once(proxy.stdin, "data");
        proxy.stdout.write(encodeJsonLine({
          op: "http_request", id: ++requestId, scheme: "https", tunnelHost: host, tunnelPort: 443, tlsServerName: host,
          authorityHost: host, method: "GET", url: "https://" + host + "/private?key=fixture", headers: { "sec-fetch-dest": destination },
        }));
        await reply;
      }
    }
    send({ op: "reply", id: command.id, ok: true, result: { ...response, docEpoch } });
  });
  const broker = startTestBroker({ browserHooks: {
    getImageStatus: () => ({ ready: true, installed: true, disabled: false, imageDir: null,
      hardwareAccel: { available: true, engine: "hvf" } }),
    spawnProxyWorker: () => {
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
  broker.vault.writeBlob("policy:web-rules:v1", [{ target: "https://denied.example.test", scope: "site", access: "read", decision: "deny" }]);
  await broker.client.call("web.initialize", { apps: [] });
  const tools = new Map(browserTools().map(tool => [tool.name, tool]));
  const open = (browserGrant?: ToolContext["browserGrant"]) => tools.get("browser_open")!.run({ url: "@prompt:1" }, { ...ctx, browserGrant });
  const snapshot = () => tools.get("browser_snapshot")!.run({}, ctx);
  const navigate = async (direction?: string) => tools.get("browser_navigate")!.run({ direction }, ctx);
  return { open, navigate, snapshot, attempts, commands, response, send, client: broker.client };
}

it("reports blocked page destinations separately from resources and policy denials after a grant", async t => {
  const { open, navigate, snapshot, attempts, commands, response, client } = await recoveryHarness(t);
  response.status = 403;
  attempts.push(["assets.example.test", "script"], ["denied.example.test", "image"]);
  for (let i = 0; i < 4; i++) attempts.push([`image${i}.example.test`, "image"]);
  // The model receives at most six sites. Keep the destination visible even when it was last.
  attempts.push(["forms.example.test", "document"]);
  const first = await open();
  assert.equal(first.isError, true);
  assert.match(first.text, /Site resources are off for https:\/\/portal\.example\.test/);
  assert.match(first.text, /assets\.example\.test \[page resource\]/);
  assert.match(first.text, /denied\.example\.test \[denied by Web Policy\]/);
  assert.match(first.text, /forms\.example\.test \[page destination needs separate approval\]/);
  assert.doesNotMatch(first.text, /image3\.example\.test/);
  assert.doesNotMatch(first.text, /fixture|token=|state=|private/);

  const scopeId = browserBridge.getSnapshotForChat(ctx.chatId)!.scopeId;
  await client.call("browser.setSessionPermission", {
    scopeId, controllerSessionId: "session_fixture", revision: 0, kind: "resources", origin, enabled: true,
  });
  const updated = await snapshot();
  assert.match(updated.text, /Site resources already allowed for https:\/\/portal\.example\.test/);
  assert.doesNotMatch(updated.text, /assets\.example\.test|resources are off/);
  assert.match(updated.text, /forms\.example\.test \[page destination needs separate approval\]/);
  assert.match(updated.text, /denied\.example\.test \[denied by Web Policy\]/);
  assert.deepEqual(commands.map(c => c.op), ["open", "snapshot"], "approval must not replay the original link");

  attempts.push(["other.example.test", "document"]);
  const retry = await navigate("reload");
  assert.equal(retry.isError, true);
  assert.match(retry.text, /other\.example\.test \[page destination needs separate approval\]/);
  assert.doesNotMatch(retry.text, /forms\.example\.test|fixture|token=|state=|private/);
});

it("keeps blocked page destinations visible when assets fill the broker and model lists", async t => {
  const { open, snapshot, attempts, response } = await recoveryHarness(t);
  response.status = 403;
  attempts.push(["first.example.test", "document"], ["mixed.example.test", "script"]);
  for (let i = 0; i < BROWSER_MAX_BLOCKED_ORIGINS - 2; i++) attempts.push([`cdn${i}.example.test`, "image"]);
  attempts.push(["mixed.example.test", "document"], ["mixed.example.test", "style"]);
  for (let i = 0; i < BROWSER_MAX_BLOCKED_ORIGINS; i++) attempts.push([`asset${i}.example.test`, "font"]);
  attempts.push(["last.example.test", "document"]);
  const result = await open();
  for (const host of ["first", "mixed", "last"]) {
    assert.ok(result.text.includes(`${host}.example.test [page destination needs separate approval]`));
  }
  const rows = () => browserBridge.getSnapshotForChat(ctx.chatId)!.blockedOrigins;
  assert.equal(rows().length, BROWSER_MAX_BLOCKED_ORIGINS);
  const mixed = rows().find(row => row.origin === "https://mixed.example.test");
  assert.equal(mixed?.navigation, true);
  assert.deepEqual(mixed?.resources, ["script", "style"]);
  assert.equal(mixed?.resourceParent, undefined);

  for (let i = 0; i < BROWSER_MAX_BLOCKED_ORIGINS; i++) attempts.push([`page${i}.example.test`, "document"]);
  attempts.push(["late-asset.example.test", "image"]);
  await snapshot();
  assert.equal(rows().length, BROWSER_MAX_BLOCKED_ORIGINS);
  assert.ok(rows().every(row => row.navigation && row.origin.startsWith("https://page")));
});

it("shows an active resource grant even without blocks and never carries it over to another page origin", async t => {
  const { open, navigate, snapshot, response, client } = await recoveryHarness(t);
  response.status = 200;
  const opened = await open({ scopeId: null, revision: 0, origin, choice: { resources: true } });
  for (const result of [opened, await snapshot(), await navigate("reload")]) {
    assert.match(result.text, /Site resources already allowed for https:\/\/portal\.example\.test/);
    assert.match(result.text, /No blocked sites reported/);
  }
  const other = "https://another.example.test";
  const scopeId = browserBridge.getSnapshotForChat(ctx.chatId)!.scopeId;
  await client.call("browser.approveOrigin", { scopeId, origin: other, controllerSessionId: "session_fixture" });
  response.url = other + "/form";
  assert.doesNotMatch((await snapshot()).text, /portal\.example\.test|resources already allowed/);
});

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
  assert.deepEqual(commands.at(-1), { id: commands.at(-1)?.id, op: "open", url: afterForm, reload: true });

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
