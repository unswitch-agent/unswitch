import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { browserBridge } from "../plugins/browser/session-bridge.ts";
import { browserTools } from "../plugins/browser/tools.ts";
import type { BrowserSessionSnapshot } from "../server/broker/browser-authority.ts";
import type { ToolContext } from "../server/core/tools.ts";
import { storeChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { attachJsonLineReader, encodeJsonLine } from "../server/workers/framing.mjs";
import { startTestBroker } from "./helpers/broker-harness.ts";

const origin = "https://portal.example.test";
const ctx: ToolContext = {
  userId: LOCAL_USER, chatId: "chat_snapshot", chatTitle: "Snapshot test", projectId: null,
  memoryAllowed: true, privateDataRead: false, externalUntrustedRead: false,
};

// Use the real broker over in-memory pipes. A single document epoch across
// all replies isolates ref replacement from navigation and mode changes.
async function snapshotHarness(t: TestContext) {
  const pipe = () => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    return Object.assign(new EventEmitter() as ChildProcessWithoutNullStreams, {
      stdin, stdout, stderr, stdio: [stdin, stdout, stderr, new PassThrough()], kill: () => true,
    });
  };
  const guest = pipe();
  const commands: Record<string, unknown>[] = [];
  const response: Record<string, unknown> = { elements: [], url: origin + "/", docEpoch: 2 };
  attachJsonLineReader(guest.stdin, line => {
    const command = JSON.parse(line) as Record<string, unknown>;
    if (command.op === "boot") return guest.stdout.write(encodeJsonLine({ op: "ready", sandboxVerified: true }));
    commands.push(command);
    const result = command.op === "cookie_checkpoint" ? { cookies: [], storage: [] } : response;
    guest.stdout.write(encodeJsonLine({ op: "reply", id: command.id, ok: true, result }));
  });
  const broker = startTestBroker({ browserHooks: {
    getImageStatus: () => ({ ready: true, installed: true, disabled: false, imageDir: null,
      hardwareAccel: { available: true, engine: "hvf" } }),
    spawnProxyWorker: () => {
      const proxy = pipe();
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
  const snap = await broker.client.call<BrowserSessionSnapshot>("browser.begin", { chatId: ctx.chatId, initialOrigin: origin });
  browserBridge.updateSnapshot(snap);
  const tools = new Map(browserTools().map(tool => [tool.name, tool]));
  const inspect = tools.get("browser_snapshot")!;
  const action = (action: Record<string, unknown>) =>
    broker.client.call<Record<string, unknown>>("browser.action", { scopeId: snap.scopeId, action });
  return { inspect, action, tools, commands, response };
}

it("shows scrubbed dialog text, protected controls and paging guidance before a long page", async t => {
  const { inspect, tools, commands, response, action } = await snapshotHarness(t);
  Object.assign(response, {
    dialogText: "Send the selected answer? Bearer synthetic-browser-credential-example",
    elements: [
      { ref: "@e10000", role: "button", name: "Send response", isSubmit: true, inDialog: true },
      { ref: "@e10001", tag: "input", role: "password", name: "Password", isPassword: true },
      { ref: "@e10002", tag: "input", role: "file", name: "Attach", isFileInput: true },
      { ref: "@e999999999", tag: "input", role: "text", name: "Search" },
    ],
    nextOffset: 120, hasCaptchaSignal: true, text: "page text ".repeat(2500), screenshotBase64: "/9j/2Q==",
  });
  const first = await inspect.run({}, ctx);
  assert.deepEqual(commands[0], { op: "snapshot", id: commands[0]?.id, offset: 0, query: "", includeScreenshot: false });
  assert.match(first.text, /nextOffset: 120.*offset: 120.*query/);
  assert.match(first.text, /Send the selected answer\?[\s\S]*Interactive elements:[\s\S]*@e10000 \[button\] Send response \(submit, dialog\)/);
  assert.doesNotMatch(first.text, /synthetic-browser-credential/);
  assert.match(first.text, /CAPTCHA/);
  assert.match(first.text, /Password field present/);
  assert.equal(first.images, undefined, "an unrequested guest screenshot must be discarded");
  const click = tools.get("browser_click")!, type = tools.get("browser_type")!, upload = tools.get("browser_upload")!;
  assert.equal(click.review!({ ref: "@e10000" }, ctx).outcome, "ask");
  assert.equal(type.review!({ ref: "@e10001", text: "test" }, ctx).outcome, "refuse");
  assert.equal(type.review!({ ref: "@e999999999", text: "test" }, ctx).outcome, "allow");
  const state = user(LOCAL_USER);
  state.chats.push({ id: ctx.chatId, title: ctx.chatTitle, projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, running: false, waiting: null, preview: "" });
  const file = storeChatFile(state, ctx.chatId, "note.txt", "text/plain", Buffer.from("fixture"), "upload");
  const attach = { ref: "@e10002", file_ids: [file.id] };
  assert.equal(upload.review!(attach, ctx).outcome, "ask");

  Object.assign(response, { nextOffset: undefined, dialogText: undefined, hasPasswordField: true,
    elements: [{ ref: "@e20000", role: "button", name: "Details" }] });
  const second = await inspect.run({ offset: 120, query: "  DeTAils ", includeScreenshot: true }, ctx);
  assert.deepEqual(commands.at(-1), { op: "snapshot", id: commands.at(-1)?.id, offset: 120, query: "DeTAils", includeScreenshot: true });
  assert.match(second.text, /@e20000 \[button\] Details/);
  assert.match(second.text, /Password field present/, "filtering must retain page-wide notices");
  assert.doesNotMatch(second.text, /nextOffset|Send response|Dialog text/);
  assert.equal(second.images?.[0]?.data, "/9j/2Q==");
  assert.equal(click.review!({ ref: "@e20000" }, ctx).outcome, "allow");
  assert.equal(click.review!({ ref: "@e10000" }, ctx).outcome, "refuse");
  assert.equal(upload.review!(attach, ctx).outcome, "refuse");
  await assert.rejects(action({ op: "click", ref: "@e10000" }), /invalidated/);
  assert.equal(commands.length, 2);
});

it("validates pagination at tool review, execution and broker RPC before sending a command", async t => {
  const { action, inspect, commands } = await snapshotHarness(t);
  for (const args of [
    { offset: -1 }, { offset: 100001 }, { offset: 1.5 }, { offset: "120" }, { offset: null },
    { query: 42 }, { query: null }, { query: "q".repeat(129) }, { query: "😀".repeat(65) }, { includeScreenshot: "true" },
  ]) {
    assert.equal(inspect.review!(args, ctx).outcome, "refuse");
    await assert.rejects(async () => inspect.run(args, ctx), /offset/);
    await assert.rejects(action({ op: "snapshot", ...args }), /snapshot/);
  }
  assert.equal(commands.length, 0);
  await inspect.run({ offset: 100000, query: "q".repeat(128) }, ctx);
  assert.equal(commands[0]?.offset, 100000);
  assert.equal(commands[0]?.query, "q".repeat(128));
});

it("bounds guest fields and rejects stale, malformed or ambiguous control references", async t => {
  const { action, response, inspect, tools } = await snapshotHarness(t);
  Object.assign(response, {
    dialogText: "d".repeat(5000), nextOffset: 120,
    elements: Array.from({ length: 121 }, (_, i) => ({ ref: "@e" + (i + 1), name: "Show", inDialog: "true" })),
  });
  const page = await action({ op: "snapshot", offset: 120 });
  assert.equal(String(page.dialogText).length, 4000);
  assert.equal(page.nextOffset, undefined, "an offset must advance");
  assert.ok(Array.isArray(page.elements));
  assert.equal(page.elements.length, 120);
  assert.equal(page.elements[0]?.inDialog, undefined);
  await assert.rejects(action({ op: "click", ref: "@e121" }), /invalidated/);
  Object.assign(response, { nextOffset: 100001, dialogText: 123, elements: [
    { ref: "@e0" }, { ref: "@e010" }, { ref: "@e1000000000" }, { ref: "45,60" }, { ref: "@e201", name: "Show" },
  ] });
  const filtered = await inspect.run({}, ctx);
  assert.doesNotMatch(filtered.text, /nextOffset|Dialog text|@e0|@e1000000000|45,60/);
  const click = tools.get("browser_click")!;
  assert.equal(click.review!({ ref: "@e201" }, ctx).outcome, "allow");
  response.elements = [{ ref: "@e202", name: "Show" }, { ref: "@e202", name: "Delete" }];
  await assert.rejects(async () => inspect.run({}, ctx), /Ambiguous/);
  assert.equal(click.review!({ ref: "@e201" }, ctx).outcome, "refuse");
  await assert.rejects(action({ op: "click", ref: "@e201" }), /invalidated/);
});
