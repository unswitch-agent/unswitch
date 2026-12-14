import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withProviderAuthority } from "../server/broker/provider-authority.ts";
import { BrokerTelegram } from "../server/broker/telegram.ts";
import { KNOWN_SECRET_LOG_RE, KNOWN_SECRET_TOKEN_RE } from "../server/security/secret-patterns.ts";
import { EncryptedVaultStore } from "../server/store/credentials.ts";
import { KEEP_KEYS_RESET_BLOBS, TELEGRAM_VAULT_KEY } from "../server/store/vault-paths.ts";

const token = "123456:" + "A".repeat(34) + "-";
const me = { is_bot: true, id: 123456, username: "FixtureBot", first_name: "Test" };
const signal = () => AbortSignal.timeout(4000);
const allow = <T>(fn: () => T) => withProviderAuthority(async () => {}, fn);
const now = () => Math.floor(Date.now() / 1000);
const text = (id: number, value: string) => ({
  chat: { id, type: "private", first_name: "Example" }, from: { id, is_bot: false, first_name: "Example" },
  date: now(), message_id: 12, text: value,
});
const group = { ...text(7, "group post"), chat: { id: -12, type: "supergroup", title: "Example" } };
const batch = (start: number, ...entries: object[]) => entries.map((item, i) => ({ ...item, update_id: start + i }));

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "telegram-test-"));
  const open = () => new EncryptedVaultStore(dir, { backendOverride: "file", requireOsKeyring: false }).markBrokerOwned();
  const calls: { method: string; data: Record<string, unknown> }[] = [];
  const results: Record<string, unknown> = {
    getMe: me, getWebhookInfo: { url: "", has_custom_certificate: false, pending_update_count: 0 },
    sendMessage: { message_id: 12, chat: { id: 42, type: "private" } },
  };
  const transport: typeof fetch = async (url, init) => {
    const req = new Request(url, init);
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    const method = req.url.split("/").at(-1)!;
    assert.equal(req.url, "https://api.telegram.org/bot" + token + "/" + method);
    calls.push({ method, data: await req.json() });
    const result = results[method];
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json({ ok: true, result });
  };
  const make = () => new BrokerTelegram(open(), dir, transport);
  const broker = make();
  t.after(() => { broker.close(); rmSync(dir, { recursive: true, force: true }); });
  const start = () => broker.start(token, signal());
  const pair = async () => {
    const setup = await start();
    results.getUpdates = batch(10, { message: text(42, "/start " + setup.start) });
    const enrolled = await broker.pair(setup.attempt, signal());
    assert.ok(enrolled);
    return enrolled.enrollment;
  };
  return { broker, calls, results, start, pair, make };
}

test("BotFather setup rejects redirects, existing webhooks and mismatched identities without leaking the token", async t => {
  const f = fixture(t);
  assert.ok(KEEP_KEYS_RESET_BLOBS.includes(TELEGRAM_VAULT_KEY));
  assert.ok(KNOWN_SECRET_TOKEN_RE.test(token));
  assert.equal(("https://api.telegram.org/bot" + token + "/getMe").replace(KNOWN_SECRET_LOG_RE, "***"), "https://api.telegram.org/***/getMe");
  await assert.rejects(f.broker.start("invalid", signal()));
  assert.equal(f.calls.length, 0);
  for (const invalid of [new Error(token), Response.redirect("https://example.test"), { ...me, id: 11 }, { ...me, is_bot: false }]) {
    f.results.getMe = invalid;
    await assert.rejects(f.start(), { message: "Telegram could not complete the request." });
  }
  f.results.getMe = me;
  f.results.getWebhookInfo = { url: "https://example.test/update" };
  await assert.rejects(f.start());
  assert.ok(!f.calls.some(c => c.method === "deleteWebhook"));
  assert.equal(f.broker.status(), null);
});

test("the private pairing challenge is consumed once and checkpointed before accepting commands", async t => {
  const f = fixture(t);
  const setup = await f.start();
  assert.equal(JSON.stringify(setup).includes(token), false);
  const msg = text(42, "/start " + setup.start);
  f.results.getUpdates = batch(100, { message: group }, { message: { ...msg, forward_origin: { type: "user" } } },
    { message: { ...msg, via_bot: me } }, { message: { ...msg, from: text(43, "").from } },
    { message: { ...msg, chat: group.chat } }, { message: text(42, "/start wrong") });
  await assert.rejects(f.broker.pair("invalid", signal()));
  assert.equal(await f.broker.pair(setup.attempt, signal()), null);
  f.results.getUpdates = batch(106, { message: msg });
  const paired = await f.broker.pair(setup.attempt, signal());
  assert.deepEqual(paired, { enrollment: paired?.enrollment, username: me.username, owner: 42 });
  assert.equal(f.calls.at(-1)?.data.offset, 106);
  await assert.rejects(f.broker.pair(setup.attempt, signal()));
  await assert.rejects(f.start());
  const restarted = f.make();
  assert.deepEqual(restarted.status(), paired);
  const poll = () => restarted.poll(paired!.enrollment, undefined, signal());
  await assert.rejects(poll());
  f.results.getUpdates = batch(107, { message: text(41, "stranger") }, { message: group }, { message: msg },
    { message: { ...text(42, "stale"), date: now() - 310 } }, { message: text(42, "owner") });
  const result = await allow(poll);
  assert.equal(f.calls.at(-1)?.data.offset, 107);
  assert.deepEqual(result.posts, []);
  assert.deepEqual(result.prompts.map(p => p.text), ["owner"]);
  await assert.rejects(allow(poll));
  assert.equal(f.calls.at(-1)?.data.offset, 112);
  const ticket = result.prompts[0]!.ticket;
  const reply = (id: string) => allow(() => restarted.reply(id, ticket, "answer", signal()));
  await assert.rejects(reply("different"));
  await reply(paired!.enrollment);
  assert.deepEqual(f.calls.at(-1), { method: "sendMessage", data: { chat_id: 42, text: "answer", link_preview_options: { is_disabled: true } } });
  await assert.rejects(reply(paired!.enrollment));
  restarted.disconnect();
  assert.equal(f.make().status(), null);
  await assert.rejects(allow(poll));
});

test("Telegram reads exclude direct commands, unpaired private chats, protected posts and other business accounts", async t => {
  const f = fixture(t);
  const enrollment = await f.pair();
  const since = (now() - 5) * 1000;
  const poll = () => allow(() => f.broker.poll(enrollment, since, signal()));
  const business = { ...text(11, "authorized chat"), business_connection_id: "example" };
  f.results.getBusinessConnection = { id: "example", user: text(42, "").from, is_enabled: true };
  f.results.getUpdates = batch(11,
    { message: group }, { channel_post: { ...group, chat: { type: "channel", id: -123, title: "News" }, text: "news" } },
    { message: { ...group, date: now() - 30 } }, { message: { ...group, has_protected_content: true } },
    { message: text(99, "stranger") }, { business_message: business }, { message: text(42, "hello") });
  const result = await poll();
  assert.deepEqual(result.prompts.map(p => p.text), ["hello"]);
  assert.deepEqual(result.posts.map(p => [p.chatId, p.text]), [[-12, "group post"], [-123, "news"], [11, "authorized chat"]]);
  f.results.getBusinessConnection = { id: "example", user: text(17, "").from, is_enabled: true };
  f.results.getUpdates = batch(18, { business_message: business });
  assert.deepEqual((await poll()).posts, []);
  f.broker.disconnect();
  await assert.rejects(allow(() => f.broker.reply(enrollment, result.prompts[0]!.ticket, "answer", signal())));
});

test("failed business lookups, edited and deleted messages do not poison unrelated owner updates", async t => {
  const f = fixture(t);
  const enrollment = await f.pair();
  const poll = () => allow(() => f.broker.poll(enrollment, (now() - 30) * 1000, signal()));
  f.results.getBusinessConnection = new Error("revoked");
  const business = { ...text(11, "private"), business_connection_id: "example" };
  f.results.getUpdates = batch(11, { business_message: business }, { message: text(42, "owner") },
    { message: group }, { edited_message: { ...group, text: "changed" } },
    { deleted_business_messages: { business_connection_id: "example", chat: business.chat, message_ids: [13] } });
  const result = await poll();
  assert.deepEqual(result.posts, []);
  assert.deepEqual(result.removals, [{ chatId: 11 }, { chatId: -12, messageIds: [12] }, { chatId: 11, messageIds: [13] }]);
  assert.deepEqual(result.prompts.map(p => p.text), ["owner"]);
  const ticket = result.prompts[0].ticket;
  const notice = () => allow(() => f.broker.reply(enrollment, ticket, "unreviewed", signal(), "review", "en"));
  await notice();
  assert.doesNotMatch(String(f.calls.at(-1)?.data.text), /unreviewed/);
  await assert.rejects(notice());
});
