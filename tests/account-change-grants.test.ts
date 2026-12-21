// Always allow for account changes, from the signed click to the broker's own copy.
// The runtime's claim is never enough, and every way of withdrawing the permission must reach the broker.
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { withChatDispatch, withProviderDispatch, withScheduledDispatch } from "../server/broker/client.ts";
import { directChange } from "../server/broker/change-grants.ts";
import { plannedCalls } from "../server/connectors/composio/dispatch.ts";
import { digest } from "../server/broker/read-scopes.ts";
import type { AccountChange, AccountChanges } from "../shared/account-changes.ts";
import type { DispatchPermission } from "../shared/dispatch-permissions.ts";
import { pairedReadFixture } from "./helpers/paired-read.ts";

const friend = "friend@example.test";
const send = (to = friend): AccountChange => ({ kind: "send", sensitive: { effect: "sendMail", target: to } });

async function fixture(t: TestContext) {
  const f = await pairedReadFixture(t, true);
  f.conn.live = true;
  f.conn.standing = [];
  f.conn.access = "ask";
  f.calls.mock.mockImplementation(async () => []);
  f.broker.broker["transactions"].grants.revoke();
  const request = (to: string, account = f.account) => () => withProviderDispatch(() => {}, undefined, () => f.broker.client.call("direct.mailOp", {
    app: "imap-mail", op: "send", accountId: account.id, connectedAt: account.connectedAt, args: { to, subject: "Planning", body: "Hello" },
  }), () => "send");
  /** Runs one change and answers every broker card. Returns the cards it showed. */
  const change = async (answer: "once" | "always" | "deny" = "once", { to = friend, account = f.account, run = (work: () => Promise<unknown>) => withChatDispatch("first", work) } = {}) => {
    const state = { done: false };
    const work = run(request(to, account)).then(() => undefined, (error: Error) => error).finally(() => { state.done = true; });
    const cards: DispatchPermission[] = [];
    while (!state.done) {
      const { pending } = await f.list();
      if (pending && !cards.some(c => c.id === pending.id)) {
        cards.push(pending);
        await f.sign("permissions/dispatch", { action: answer, permission: pending });
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    return { cards, error: await work };
  };
  const quiet = async (options?: Parameters<typeof change>[1]) => {
    const result = await change("deny", options);
    return result.cards.length === 0 && !result.error;
  };
  const access = (account = f.account, changes = [send()]): AccountChanges =>
    ({ app: "imap-mail", fingerprint: digest(account.id), connectedAt: account.connectedAt, changes });
  const card = (over: object = {}) => f.sign("chats/first/decisions", { partId: "part", decision: "approve", always: true, via: "click", changeAccess: access(), ...over });
  const grant = (account = f.account) => ({ ...send(), accountId: account.id, connectedAt: account.connectedAt });
  return { ...f, change, quiet, access, card, grant };
}

it("a signed Always allow covers later changes in any chat, and nothing it did not name", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.change("once")).cards.length, 1);
  assert.equal(await f.quiet(), false, "a one-time answer is used once");
  await f.card();
  assert.equal(await f.quiet(), true);
  assert.equal(await f.quiet({ run: work => withChatDispatch("second", work) }), true);
  assert.equal(await f.quiet({ to: "stranger@example.test" }), false, "another recipient");
  assert.equal(await f.quiet({ to: friend + ", stranger@example.test" }), false, "a recipient added to an allowed one");
  assert.equal(await f.quiet({ account: f.other }), false, "another account");
});

it("scheduled runs and requests outside a chat never use a chat permission", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.card();
  const automatic = await f.change("always", { run: work => withScheduledDispatch("task." + "a".repeat(64), true, work) });
  assert.deepEqual([automatic.cards.length, Boolean(automatic.error)], [0, true]);
  for (const run of [(work: () => Promise<unknown>) => withScheduledDispatch("task." + "a".repeat(64), false, work), (work: () => Promise<unknown>) => work()]) {
    const result = await f.change("once", { run });
    assert.equal(result.cards.length, 1);
    assert.equal(result.cards[0]?.changes, undefined, "nothing to save outside a chat");
  }
});

it("a decision without a click, approval or exact changes saves nothing", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  for (const over of [
    { via: "voice" }, { via: undefined }, { always: false }, { decision: "deny" }, { changeAccess: undefined },
    { changeAccess: { ...f.access(), fingerprint: "0".repeat(64) } }, { changeAccess: { ...f.access(), connectedAt: 1 } },
    { changeAccess: { ...f.access(), app: "gmail" } }, { changeAccess: { ...f.access(), extra: true } },
    { changeAccess: f.access(f.account, [{ kind: "write", sensitive: { effect: "sendMail", target: friend } }]) },
    { changeAccess: f.access(f.account, [{ kind: "send", sensitive: { effect: "sendMail", target: null } }]) },
    { changeAccess: f.access(f.account, [{ kind: "send" }]) },
  ]) {
    // Nothing to commit makes the strict test route refuse. Either way no permission may appear.
    await f.card(over).catch(() => undefined);
    assert.deepEqual((await f.list()).saved, [], JSON.stringify(over));
  }
});

it("the broker's own card can save the choice, mirrors it to the runtime and lists it for revocation", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const asked = await f.change("always");
  assert.equal(asked.error, undefined);
  assert.deepEqual(asked.cards[0]?.changes, { app: "imap-mail", list: [send()] });
  assert.match(asked.cards[0]?.category ?? "", /friend@example\.test/, "the card still shows the whole request");
  assert.deepEqual(f.conn.standing, [f.grant()]);
  assert.equal(await f.quiet(), true);
  const { saved } = await f.list();
  assert.equal(saved.length, 1);
  await f.sign("permissions/dispatch", { action: "revoke", permission: saved[0] });
  assert.deepEqual([(await f.list()).saved, f.conn.standing], [[], []]);
  assert.equal(await f.quiet(), false);
});

const withdrawals: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => unknown> = {
  "turning the permission off": f => f.sign("connections/imap-mail", { standingDecision: { ...f.grant(), allow: false } }, "PATCH"),
  "removing every sensitive change": f => f.sign("connections/imap-mail/sensitive-changes",
    { allow: false, accountId: f.account.id, connectedAt: f.account.connectedAt, effects: ["sendMail"] }, "PATCH"),
  "read only": f => f.sign("connections/imap-mail", { access: "read" }, "PATCH"),
  "turning the app off": f => f.sign("connections/imap-mail/enabled", { enabled: false }),
  "signing the account in again": async f => {
    const { id, connectedAt } = await f.enroll("reader@example.test");
    assert.notEqual(connectedAt, f.account.connectedAt);
    Object.assign(f.account, { id, connectedAt });
  },
  "disconnecting the app": async f => {
    // Removing the accounts has its own one-time broker card.
    const work = f.sign("connections/imap-mail/disconnect", {});
    const state = { done: false };
    void work.finally(() => { state.done = true; }).catch(() => undefined);
    while (!state.done) {
      const { pending } = await f.list();
      if (pending) await f.sign("permissions/dispatch", { action: "once", permission: pending });
      await new Promise(resolve => setImmediate(resolve));
    }
    await work;
  },
};
for (const [name, withdraw] of Object.entries(withdrawals)) {
  it(name + " withdraws the broker's copy", { timeout: 20000 }, async t => {
    const f = await fixture(t);
    f.conn.accounts = await f.broker.client.call("direct.listAccounts", { app: "imap-mail" });
    await f.sign("connections/imap-mail", { standingDecision: { ...f.grant(), allow: true } }, "PATCH");
    assert.equal(await f.quiet(), true, "Settings can save the permission too");
    await withdraw(f);
    assert.equal(await f.quiet(), false);
  });
}

it("routine edits cover ordinary edits only, until the access mode changes", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.sign("connections/imap-mail", { access: "write" }, "PATCH");
  const { changes } = f.broker.broker["transactions"].grants;
  const covered = (list: AccountChange[]) => Boolean(changes.covered([f.access(f.account, list)]));
  assert.deepEqual([covered([{ kind: "write" }]), covered([send()]), covered([{ kind: "write" }, send()])], [true, false, false]);
  await f.sign("connections/imap-mail", { access: "ask" }, "PATCH");
  assert.equal(covered([{ kind: "write" }]), false);
});

it("a withdrawal while a covered change waits stops it", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.card();
  const { grants } = f.broker.broker["transactions"];
  const covered = grants.changes.covered([f.access()]);
  assert.doesNotThrow(() => covered?.());
  await f.sign("connections/imap-mail", { standingDecision: { ...f.grant(), allow: false } }, "PATCH").catch(() => undefined);
  assert.throws(() => covered?.(), /revoked/);
});

it("the broker reads the change from the request, and asks when it cannot", () => {
  const mail = { app: "imap-mail", accountId: "one", connectedAt: 1 };
  const change = (effect: string, op: string, args: object) => directChange(effect, { ...mail, op, args })?.changes;
  const place = (folder: string, kind: string, disposition?: string) => ({ reviewedPlacement: { folder, kind, ...(disposition ? { disposition } : {}) } });
  const one = (kind: string, effect: string, target: string | null) => [{ kind, sensitive: { effect, target } }];
  assert.deepEqual(change("write", "update", { action: "star" }), [{ kind: "write" }]);
  assert.deepEqual(change("write", "update", { action: "archive", ...place("Archive", "share") }), one("share", "moveMail", "Archive"));
  assert.deepEqual(change("delete", "update", { action: "move", ...place("Spam", "delete", "junk") }), one("delete", "junkMail", "Spam"));
  assert.deepEqual(change("delete", "delete", place("Trash", "delete")), one("delete", "trashMail", "Trash"));
  assert.deepEqual(change("delete", "delete", { permanently_delete: true }), one("delete", "deleteMail", null));
  assert.deepEqual(change("write", "draft", place("Drafts", "share")), one("write", "folderDraft", "Drafts"));
  for (const [effect, op, args] of [
    ["delete", "update", { action: "move", ...place("Bin", "delete", "unverified") }], ["delete", "delete", {}], ["write", "draft", {}],
    ["send", "send", { to: "not an address" }], ["send", "send", {}], ["read", "search", {}],
  ] as const) assert.equal(change(effect, op, args), undefined, op);
});

it("a hosted batch is covered only when every call is understood", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  const { changes } = f.broker.broker["transactions"].grants;
  const hosted = (...tools: object[]) => changes.hosted(plannedCalls({ tools }));
  const account = "ca_fixture_gmail";
  const label = { tool_slug: "GMAIL_ADD_LABEL_TO_EMAIL", account, arguments: { message_id: "msg_fixture_0001", add_label_ids: ["Label_1"] } };
  const mail = (to: string, over = {}) => ({ tool_slug: "GMAIL_SEND_EMAIL", account,
    arguments: { recipient_email: to, subject: "Planning", body: "Hello", include_signature: false, ...over } });
  assert.deepEqual(hosted(label)?.[0]?.changes, [{ kind: "write" }]);
  assert.deepEqual(hosted(mail(friend))?.[0]?.changes, [send()]);
  for (const [name, tools] of Object.entries({
    "no account": [{ ...label, account: undefined }],
    "an unresolved account": [{ ...label, account: "default:gmail" }],
    "another mailbox": [mail(friend, { user_id: "other@example.test" })],
    "an unknown field": [mail(friend, { surprise: true })],
    "one call it cannot classify": [label, { tool_slug: "GMAIL_FORWARD_MESSAGE", account, arguments: { message_id: "m", recipient_email: friend } }],
  })) {
    const needed = hosted(...tools);
    assert.ok(!needed || !changes.offer(needed), name);
  }
  const needed = hosted(label, mail(friend));
  const offer = changes.offer(needed);
  assert.deepEqual(offer?.changes, [{ kind: "write" }, send()]);
  assert.equal(changes.covered(needed), undefined);
  changes.save(offer!);
  assert.ok(changes.covered(needed));
  assert.equal(changes.offer(needed), undefined);
  assert.equal(changes.offer([...hosted(label)!, ...hosted({ ...label, account: "ca_fixture_other" })!]), undefined, "two accounts have no single choice");
  // Signing in to Composio again, or signing out, ends every hosted choice.
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "replaced" });
  assert.equal(changes.covered(needed), undefined);
  f.broker.vault.writeBlob("composio:oauth", { brokerEnrollment: "fixture" });
  f.broker.broker["transactions"].grants.revoke("Composio");
  assert.equal(changes.covered(needed), undefined);
});
