import assert from "node:assert/strict";
import { test } from "node:test";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { SignalCli } from "../server/broker/signal-cli.ts";
import { signalRequest } from "../server/connectors/signal-operations.ts";

// signal-cli v0.14.11 ListAccountsCommand, JsonReceiveMessageHandler and ServerSentEventSender.
const account = { number: "+12025550101", aci: "00000000-0000-4000-8000-000000000001" };
const numberless = { number: null, aci: "00000000-0000-4000-8000-000000000002" };
const sourceUuid = "00000000-0000-4000-8000-000000000003";
const time = 1796000000000;
const data = (message: string, i: number) => ({ message, timestamp: time + i, viewOnce: false, expiresInSeconds: 0 });
const receive = (dataMessage: object) => ({ sourceName: "Sam", sourceUuid, dataMessage });
const frame = (event: object, id = 1) => "id:1795000000000-" + id + "\nevent:receive\ndata:" + JSON.stringify(event) + "\n\n";
const replay = (...envelopes: object[]) =>
  envelopes.map((envelope, i) => frame({ account: account.number, envelope }, i + 1)).join("") + ":\n";
const headers = { "content-type": "text/event-stream" };
const stream = (body: string) => new Response(body, { headers });

function fixture() {
  const cli = new SignalCli("/tmp");
  const calls: Request[] = [];
  const rpc: unknown[] = [];
  const fixture = {
    calls, rpc,
    version: "0.14.11",
    accounts: [account, numberless],
    wrongId: false,
    events: () => stream(":\n"),
    discover: () => cli.discover(AbortSignal.timeout(2000)),
    read(accountId: string, name = "read_messages", args = {}, check = async () => {}) {
      return withProviderAuthority(check, () => cli.read({ name, args, accountId }, AbortSignal.timeout(2000)));
    },
    cli,
  };
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    if (request.method === "GET") return fixture.events();
    const { id, ...rest } = await request.json();
    rpc.push(rest);
    const result = rest.method === "version" ? { version: fixture.version } : fixture.accounts;
    return Response.json({ jsonrpc: "2.0", id: fixture.wrongId ? "other" : id, result });
  };
  Object.assign(cli, { send });
  return fixture;
}

test("Signal discovery masks identities and revalidates the exact selected account before every replay", async () => {
  const f = fixture();
  const [first, second] = await f.discover();
  assert.match(first.label, /^Signal •••• 0101 · [a-f0-9]{8}$/);
  assert.match(second.label, /^Signal [a-f0-9]{8}$/);
  assert.notEqual(first.id, second.id);
  assert.doesNotMatch(JSON.stringify([first, second]), /1202555|00000000-0000/);
  assert.deepEqual(f.rpc, [
    { jsonrpc: "2.0", method: "version", params: {} },
    { jsonrpc: "2.0", method: "listAccounts", params: {} },
  ]);
  f.events = () => stream(frame({ account: numberless.aci, envelope: receive(data("Hello", 1)) }) + ":\n");
  const text = await f.read(second.id, "read_messages", { query: "hello" });
  assert.match(text, /Hello/);
  assert.deepEqual(f.rpc.slice(0, 2), f.rpc.slice(2));
  assert.ok(f.calls.every(c => c.redirect === "error"));
  assert.ok(f.calls.slice(0, 4).every(c => c.method === "POST" && c.url === "http://127.0.0.1:8080/api/v1/rpc"));
  const events = f.calls.at(-1)!;
  assert.equal(events.method, "GET");
  assert.equal(events.url, "http://127.0.0.1:8080/api/v1/events?account=" + numberless.aci);
  assert.equal(events.headers.get("Last-Event-ID"), "0-1");
  assert.equal(events.signal.aborted, true);
  f.accounts = [{ ...account, aci: sourceUuid }];
  await assert.rejects(f.read(first.id), /unavailable/);
  assert.equal(f.calls.filter(c => c.method === "GET").length, 1);
});

test("Signal accepts bounded filters only, requires broker authority and rechecks it before delivery", async () => {
  const f = fixture();
  const [{ id }] = await f.discover();
  await assert.rejects(f.cli.read({ name: "list_chats", accountId: id, args: {} }, AbortSignal.timeout(2000)));
  for (const key of ["send", "receive", "register", "updateAccount", "toString"]) {
    await assert.rejects(f.read(id, key), /Invalid Signal/);
  }
  for (const bad of [{ limit: 51 }, { limit: 0 }, { limit: 1.5 }, { query: " " }, { query: "x".repeat(201) },
    { account: account.number }, { chatId: sourceUuid }, { url: "https://example.test" }, { method: "send" }]) {
    await assert.rejects(f.read(id, "read_messages", bad), /Invalid Signal/);
  }
  assert.throws(() => signalRequest("list_chats", { query: "hello" }));
  assert.equal(f.calls.length, 2);
  let revoked = false;
  f.events = () => {
    revoked = true;
    return stream(replay(receive(data("Private", 1))));
  };
  await assert.rejects(f.read(id, "read_messages", {}, async () => {
    if (revoked) throw new Error("Removed");
  }), /Removed/);
});

test("Signal replay projects text, scopes search and chat IDs, and excludes withdrawn, ephemeral and non-text data", async () => {
  const f = fixture();
  const [{ id }] = await f.discover();
  const groupInfo = { groupId: "Z3JvdXA=", groupName: "Team", type: "DELIVER" };
  f.events = () => stream(replay(
    receive({ ...data("Lunch at noon", 1), attachments: [{ filename: "Secret" }], quote: { text: "Secret" } }),
    receive({ ...data("Secret disappearing", 2), expiresInSeconds: 60 }),
    receive({ ...data("Secret single view", 3), viewOnce: true }),
    receive(data("Secret withdrawn", 4)),
    receive({ remoteDelete: { targetTimestamp: time + 4 } }),
    receive(data("Secret original", 5)),
    { sourceUuid, editMessage: { targetSentTimestamp: time + 5, dataMessage: data("Secret edited", 6) } },
    { sourceUuid, typingMessage: { action: "STARTED" } },
    receive({ ...data("Team lunch", 7), groupInfo }),
    { syncMessage: { sentMessage: { ...data("OK!", 8), destinationUuid: sourceUuid } } },
  ));
  const listing = await f.read(id, "list_chats");
  assert.doesNotMatch(listing, /Lunch|lunch|OK!|Secret|00000000-0000|Z3JvdXA/);
  const { items } = JSON.parse(listing);
  assert.equal(items.length, 2);
  assert.equal(items[0].chat, "Sam");
  assert.equal(items[1].chat, "Team");
  const result = await f.read(id);
  assert.doesNotMatch(result, /Secret|00000000-0000|Z3JvdXA/);
  assert.deepEqual(JSON.parse(result).items.map((row: { text: string }) => row.text), ["OK!", "Team lunch", "Lunch at noon"]);
  const filtered = JSON.parse(await f.read(id, "read_messages", { query: "LuNcH", chatId: items[0].chatId }));
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.items[0].text, "Lunch at noon");
  const limited = JSON.parse(await f.read(id, "read_messages", { limit: 1 }));
  assert.equal(limited.items.length, 1);
  assert.equal(limited.items[0].outgoing, true);
  assert.equal(limited.moreInBuffer, true);
});

test("Signal handles split UTF-8, provider exceptions and a heartbeat coalesced with later events", async () => {
  const f = fixture();
  const [{ id }] = await f.discover();
  const body = frame({ account: account.number, exception: { message: "Sensitive provider error" } }) +
    replay(receive(data("Café", 1))) + frame({ account: account.number, envelope: receive(data("Later", 2)) }, 3);
  const bytes = new TextEncoder().encode(body);
  const offset = bytes.indexOf(0xc3) + 1;
  f.events = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, offset));
      controller.enqueue(bytes.slice(offset));
    },
  }), { headers });
  const result = await f.read(id);
  assert.match(result, /Café/);
  assert.ok(JSON.parse(result).skippedErrors);
  assert.doesNotMatch(result, /Sensitive|Later/);
});

test("Signal rejects unknown versions, duplicate identities, redirects, mixed accounts and interrupted replays", async () => {
  const f = fixture();
  for (const version of ["0.14.10", "0.14.11-beta", "unknown"]) {
    f.version = version;
    await assert.rejects(f.discover(), /unavailable/);
  }
  f.version = "0.14.11";
  f.wrongId = true;
  await assert.rejects(f.discover(), /unavailable/);
  f.wrongId = false;
  f.accounts = [account, { ...account, aci: sourceUuid }];
  await assert.rejects(f.discover(), /unavailable/);
  f.accounts = [account];
  const [{ id }] = await f.discover();
  const valid = frame({ account: account.number, envelope: receive(data("Private", 1)) });
  for (const response of [Response.redirect("https://example.test"), new Response(valid), stream(valid),
    stream(valid + "id:2\ndata:invalid\n\n:\n"), stream(valid + frame({ account: numberless.aci, envelope: {} }, 2) + ":\n")]) {
    f.events = () => response;
    await assert.rejects(f.read(id), /unavailable/);
  }
});
