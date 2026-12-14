import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { projectSignal } from "../server/broker/signal-cli.ts";
import { SignalProcess } from "../server/broker/signal-process.ts";
import { brandCopy } from "../shared/brand.ts";

const first = { number: "+12025550101", aci: "00000000-0000-4000-8000-000000000001" };
const second = { number: null, aci: "00000000-0000-4000-8000-000000000002" };
const uri = "sgnl://linkdevice?uuid=fixture&pub_key=ABC%2Bdef%3D";
const fail = /private Signal client/;
const line = (body: object) => JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n";
const event = (account: string, i: number, message: string) => ({
  account, envelope: {
    sourceUuid: "00000000-0000-4000-8000-000000000003", sourceName: "Sam",
    dataMessage: { timestamp: 1796000000000 + i, expiresInSeconds: 0, viewOnce: false, message },
  },
});
const notification = (params: object) => line({ method: "receive", params });

function fixture(t: TestContext) {
  // Use the native event interface but never spawn a process or access a real device.
  const child = new ChildProcess();
  const input = child.stdin = new PassThrough();
  const output = child.stdout = new PassThrough();
  const requests: { jsonrpc: string; method: string; id: string; params: object }[] = [];
  input.on("data", bytes => { requests.push(JSON.parse(bytes.toString())); });
  const kill = t.mock.method(child, "kill", () => {
    child.emit("close", null, "SIGTERM");
    return true;
  });
  const client = new SignalProcess(child);
  t.after(() => { client.stop(); });
  async function request(method: string, params = {}) {
    await tick();
    const req = requests.shift();
    assert.ok(req);
    assert.equal(req.jsonrpc, "2.0");
    assert.equal(typeof req.id, "string");
    assert.equal(req.method, method);
    assert.deepEqual(req.params, params);
    return req.id;
  }
  function reply(id: string, result: unknown) {
    output.write(line({ id, result }));
  }
  async function identify(account: typeof first | typeof second) {
    const pending = client.account(t.signal);
    reply(await request("listAccounts"), [account]);
    return pending;
  }
  return { client, child, output, requests, kill, request, reply, identify };
}

test("Signal provisions by QR, waits for mobile confirmation and checks exactly one linked identity", async t => {
  const f = fixture(t);
  const verified = f.client.verify(t.signal);
  f.reply(await f.request("version"), { version: "0.14.11" });
  await verified;
  const qrs: string[] = [];
  const pending = f.client.link(t.signal, value => qrs.push(value));
  f.reply(await f.request("startLink"), { deviceLinkUri: uri });
  const id = await f.request("finishLink", { deviceLinkUri: uri, deviceName: brandCopy().name });
  assert.deepEqual(qrs, [uri]);
  assert.equal(f.requests.length, 0);
  f.reply(id, second);
  f.reply(await f.request("listAccounts"), [second]);
  const account = await pending;
  assert.equal(account.identifier, second.aci);
  assert.match(account.id, /^[a-f0-9]{64}$/);
  assert.match(account.label, /^Signal [a-f0-9]{8}$/);
  assert.equal(f.requests.length, 0);
});

test("Signal rejects invalid QR payloads before emitting a code or attempting to link", async t => {
  const f = fixture(t);
  for (const deviceLinkUri of ["https://example.test/", "sgnl://linkdevice?uuid=x", "sgnl://linkdevice?pub_key=y",
    uri + "#fragment", uri + "a".repeat(220)]) {
    const qrs: string[] = [];
    const link = f.client.link(t.signal, value => qrs.push(value));
    f.reply(await f.request("startLink"), { deviceLinkUri });
    await assert.rejects(link);
    assert.deepEqual(qrs, []);
    assert.deepEqual(f.requests, []);
  }
});

test("Signal rejects a changed identity between the scanned QR confirmation and account listing", async t => {
  const f = fixture(t);
  const link = f.client.link(t.signal, () => {});
  f.reply(await f.request("startLink"), { deviceLinkUri: uri });
  f.reply(await f.request("finishLink", { deviceLinkUri: uri, deviceName: brandCopy().name }), first);
  f.reply(await f.request("listAccounts"), [{ ...first, aci: second.aci }]);
  await assert.rejects(link, fail);
});

test("Cancelling Signal pairing while the QR is on screen discards a late mobile confirmation", async t => {
  const f = fixture(t);
  const abort = new AbortController();
  const link = f.client.link(abort.signal, () => {});
  f.reply(await f.request("startLink"), { deviceLinkUri: uri });
  const finish = await f.request("finishLink", { deviceLinkUri: uri, deviceName: brandCopy().name });
  abort.abort();
  await assert.rejects(link, fail);
  f.reply(finish, first);
  await tick();
  assert.deepEqual(f.requests, []);
});

test("Signal refuses different software versions, absent or ambiguous accounts, and hides provider diagnostics", async t => {
  const f = fixture(t);
  const verifying = f.client.verify(t.signal);
  f.reply(await f.request("version"), { version: "0.14.10" });
  await assert.rejects(verifying, fail);
  for (const list of [[], [first, second], [first, first], [{ number: first.number, aci: "" }]]) {
    const request = f.client.account(t.signal);
    f.reply(await f.request("listAccounts"), list);
    await assert.rejects(request);
  }
  const link = f.client.link(t.signal, () => {});
  f.output.write(line({ id: await f.request("startLink"), error: { code: -32001, message: "Private device details" } }));
  await assert.rejects(link, error => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /Private device details/);
    return true;
  });
});

test("Signal separates concurrent responses from notifications, cancels a single pending request and ignores late replies", async t => {
  const f = fixture(t);
  const abort = new AbortController();
  const firstCall = f.client.account(abort.signal);
  const secondCall = f.client.account(t.signal);
  const a = await f.request("listAccounts");
  const b = await f.request("listAccounts");
  assert.notEqual(a, b);
  f.reply("unrelated", [first]);
  f.output.write(notification(event(first.number, 1, "New")));
  abort.abort();
  await assert.rejects(firstCall, fail);
  f.reply(a, [first]);
  f.reply(b, [second]);
  assert.equal((await secondCall).identifier, second.aci);
  assert.equal(f.client.alive, true);
  assert.equal(f.client.recent(first.number).length, 1);
});

test("Signal filters buffered JSON-RPC notifications by identity, including split Unicode frames and unrelated updates", async t => {
  const f = fixture(t);
  const account = await f.identify(first);
  const own = event(first.number, 1, "Café\u2028at noon");
  const other = event(second.aci, 2, "Private");
  const hidden = event(first.number, 3, "Disappears");
  hidden.envelope.dataMessage.expiresInSeconds = 3;
  const body = Buffer.from(notification(own) + notification(other) + notification(hidden) +
    line({ method: "callEvent", params: other }) + notification({ subscription: 1, result: other }) +
    notification({ envelope: other.envelope }));
  const split = body.indexOf(0xc3) + 1;
  f.output.write(body.subarray(0, split));
  f.output.write(body.subarray(split));
  const view = projectSignal(f.client.recent(account.identifier), account, { name: "read_messages", args: {} });
  assert.match(view, /Café/);
  assert.doesNotMatch(view, /Private|Disappears/);
  assert.deepEqual(f.client.recent(second.aci), [other]);
  assert.deepEqual(f.client.recent("unknown"), []);
});

test("Signal limits buffered events by both count and byte size", t => {
  const f = fixture(t);
  for (let i = 0; i < 1003; i++) f.output.write(notification(event(first.number, i, String(i))));
  const recent = f.client.recent(first.number);
  assert.equal(recent.length, 1000);
  assert.deepEqual(recent[0], event(first.number, 3, "3"));
  assert.deepEqual(recent.at(-1), event(first.number, 1002, "1002"));
  const large = "x".repeat(1024 * 1024);
  for (let i = 0; i < 9; i++) f.output.write(notification(event(first.number, i, large)));
  assert.equal(f.client.recent(first.number).length, 7);
});

test("Signal restart drops the prior buffer and a replacement account with the same number has a different identity", async t => {
  const f = fixture(t);
  const before = await f.identify(first);
  f.output.write(notification(event(first.number, 1, "Old session")));
  const pending = f.client.account(t.signal);
  await f.request("listAccounts");
  const rejected = assert.rejects(pending, fail);
  await f.client.close();
  await rejected;
  assert.equal(f.kill.mock.callCount(), 1);
  assert.equal(f.client.alive, false);
  assert.throws(() => f.client.recent(before.identifier), fail);
  await assert.rejects(f.client.account(t.signal), fail);
  const restarted = fixture(t);
  assert.deepEqual(restarted.client.recent(before.identifier), []);
  assert.equal((await restarted.identify(first)).id, before.id);
  const replaced = await restarted.identify({ ...first, aci: second.aci });
  assert.equal(replaced.identifier, before.identifier);
  assert.notEqual(replaced.id, before.id);
});

test("Signal stops and rejects pending work on invalid frames, stream failure and process exit", async t => {
  for (const cause of ["bad-json", "wrong-protocol", "overflow", "stream-error", "exit"]) {
    const f = fixture(t);
    const pending = f.client.verify(t.signal);
    await f.request("version");
    const rejected = assert.rejects(pending, fail);
    if (cause === "bad-json") f.output.write("invalid\n");
    if (cause === "wrong-protocol") f.output.write(line({ jsonrpc: "1.0", method: "receive" }));
    if (cause === "overflow") f.output.write(Buffer.alloc(8 * 1024 * 1024 + 1));
    if (cause === "stream-error") f.output.emit("error", new Error("Provider transport unavailable"));
    if (cause === "exit") f.child.emit("close", 1, null);
    await rejected;
    assert.equal(f.client.alive, false);
  }
});
