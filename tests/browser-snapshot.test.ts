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
  let inspectHits: Array<Record<string, unknown>> | null = null;
  attachJsonLineReader(guest.stdin, line => {
    const command = JSON.parse(line) as Record<string, unknown>;
    if (command.op === "boot") return guest.stdout.write(encodeJsonLine({ op: "ready", sandboxVerified: true }));
    commands.push(command);
    const result = command.op === "cookie_checkpoint"
      ? { cookies: [], storage: [] }
      : command.op === "inspect_points"
        ? {
            points: inspectHits ?? (command.points as Array<{ x: number; y: number }>).map(p => ({
              x: p.x, y: p.y, tag: "div", role: "div", name: "", isPassword: false, isFileInput: false,
              isDownloadLink: false, isCrossOriginFrame: false, isCaptchaFrame: false, isSubmit: false,
              isStandardControl: false, formActionOrigin: "", href: "", disabled: false,
            })),
            url: response.url, docEpoch: response.docEpoch,
          }
        : response;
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
  return { broker, snap, inspect, action, tools, commands, response, setInspectHits: (hits: Array<Record<string, unknown>> | null) => { inspectHits = hits; } };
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
    { query: 42 }, { query: null }, { query: "q".repeat(129) }, { query: "😀".repeat(65) }, { includeScreenshot: "true" }, { includeLayout: "true" },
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

it("caches refs after auto-resuming a transient pause and syncs bridge state without an open stream", async t => {
  const { broker, snap, inspect, tools, response } = await snapshotHarness(t);
  const paused = await broker.client.call<BrowserSessionSnapshot>("browser.setMode", {
    scopeId: snap.scopeId, controllerSessionId: "sess_owner", mode: "paused", reason: "visibility-lost",
  });
  browserBridge.updateSnapshot(paused);
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.mode, "paused");

  Object.assign(response, { elements: [{ ref: "@e301", role: "button", name: "Details" }], url: origin + "/step-1", docEpoch: 2 });
  const inspected = await inspect.run({}, ctx);
  assert.match(inspected.text, /@e301 \[button\] Details/);
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.mode, "agent");
  const click = tools.get("browser_click")!;
  assert.equal(click.review!({ ref: "@e301" }, ctx).outcome, "allow");

  Object.assign(response, { url: origin + "/step-2", docEpoch: 3 });
  await click.run({ ref: "@e301" }, ctx);
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.currentUrl, origin + "/step-2");
  assert.equal(browserBridge.getSnapshotForChat(ctx.chatId)?.docEpoch, 3);
});

it("formats layout bounds and enforces broker hit-test guardrails before executing browser_pointer", async t => {
  const { inspect, tools, commands, response, setInspectHits } = await snapshotHarness(t);
  const pointer = tools.get("browser_pointer")!;
  Object.assign(response, {
    url: origin + "/availability",
    docEpoch: 2,
    elements: [
      { ref: "@e401", role: "gridcell", name: "Wed 9:00 AM", bounds: { x: 400, y: 220, w: 100, h: 20 } },
      { ref: "@e402", role: "gridcell", name: "Wed 10:00 AM", bounds: { x: 400, y: 300, w: 100, h: 20 } },
    ],
    layout: [
      { kind: "grid", text: "Availability Bearer synthetic-browser-credential-example", x: 320, y: 200, w: 700, h: 400, cols: 7, rows: 16, cellW: 100, cellH: 25 },
      { kind: "label", text: "Wed Dec 16", x: 410, y: 175, w: 80, h: 18 },
      { kind: "label", text: "9:00 AM", x: 250, y: 220, w: 54, h: 16 },
    ],
  });
  const snapRes = await inspect.run({ includeLayout: true }, ctx);
  assert.equal(commands.at(-1)?.includeLayout, true);
  assert.match(snapRes.text, /Viewport: 1280x800/);
  assert.match(snapRes.text, /@e401 \[gridcell\] Wed 9:00 AM @\[400,220 100x20\]/);
  assert.match(snapRes.text, /Layout landmarks & custom widgets:/);
  assert.match(snapRes.text, /\[grid\] Availability .* \(7 cols x 16 rows, cell ~100x25\) @\[320,200 700x400\]/);
  assert.doesNotMatch(snapRes.text, /synthetic-browser-credential/);
  assert.match(snapRes.text, /\[label\] Wed Dec 16 @\[410,175 80x18\]/);

  // Benign custom <div> drag triggers inspect_points first and then dispatches pointer drag.
  const beforeDrag = commands.length;
  const dragged = await pointer.run({ action: "drag", x: 450, y: 225, toX: 450, toY: 305 }, ctx);
  assert.match(dragged.text, /Dragged \(450, 225\) to \(450, 305\)/);
  assert.deepEqual(commands.slice(beforeDrag).map(c => c.op), ["inspect_points", "pointer"]);

  // Broker hard-refuses dangerous hit-test targets without ever sending op: "pointer" to guest.
  const blockedTargets: Array<[Record<string, unknown>, RegExp]> = [
    [{ isPassword: true }, /password/i],
    [{ isFileInput: true }, /file input/i],
    [{ isDownloadLink: true }, /download/i],
    [{ isCaptchaFrame: true }, /captcha/i],
    [{ isCrossOriginFrame: true }, /cross-origin/i],
    [{ isSubmit: true }, /submits a form/i],
    [{ formActionOrigin: "https://other.example.test" }, /cross-origin form/i],
    [{ href: "https://other.example.test/pay" }, /another origin/i],
    [{ name: "Delete account" }, /sensitive/i],
    [{ name: "Confirm", isStandardControl: true }, /confirmation control/i],
    [{ disabled: true }, /disabled/i],
  ];
  for (const [override, pattern] of blockedTargets) {
    const startLen = commands.length;
    setInspectHits([{
      x: 450, y: 225, tag: "button", role: "button", name: "", isPassword: false, isFileInput: false,
      isDownloadLink: false, isCrossOriginFrame: false, isCaptchaFrame: false, isSubmit: false,
      isStandardControl: false, formActionOrigin: "", href: "", disabled: false, ...override,
    }]);
    await assert.rejects(async () => pointer.run({ action: "click", x: 450, y: 225 }, ctx), pattern);
    assert.deepEqual(commands.slice(startLen).map(c => c.op), ["inspect_points"]);
  }
  setInspectHits(null);

  // Ref-based drag works directly on benign cached refs.
  const beforeRefDrag = commands.length;
  const refDragged = await pointer.run({ action: "drag", fromRef: "@e401", toRef: "@e402", steps: 12 }, ctx);
  assert.match(refDragged.text, /Dragged @e401 to @e402/);
  assert.deepEqual(commands.slice(beforeRefDrag).map(c => c.op), ["pointer"]);
});
