import assert from "node:assert/strict";
import { it } from "node:test";
import { pairedReadFixture as fixture } from "./helpers/paired-read.ts";
import { user, LOCAL_USER } from "../server/store/db.ts";

it("the real chat approval and paired browser share one IMAP choice with the read planner and broker", async t => {
  const { account, other, read, sign, conn, list, prompts } = await fixture(t);
  const { RunSession } = await import("../server/engine/session.ts");
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const { api } = await import("../src/lib/api.ts");
  const { setImmediate } = await import("node:timers/promises");
  const chat = { id: "first", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null,
    running: false, waiting: null, pinned: false, memoryPaused: true, preview: "" };
  user(LOCAL_USER).chats.push(chat);
  const spec = {
    name: "fixture_mail_search", label: "Search", description: "Search", live: true, readsPrivateData: true,
    app: conn.app, parameters: {}, running: () => "Search",
    accountReads: args => [{ app: conn.app, accountId: account.id, connectedAt: account.connectedAt, label: "Mailbox", operation: "search", args }],
    run: async () => { await read(); return { text: "Result", summary: "Result" }; },
  };
  const session = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, [spec]);
  t.mock.method(api, "decide", async (id, body) => {
    await sign("chats/" + id + "/decisions", body);
    assert.ok(session.decide(body));
    return { ok: true };
  });
  const pending = session.callTool("lookup", spec.name, {}, AbortSignal.timeout(5000));
  await setImmediate();
  const card = session.current.parts?.find(p => p.type === "approval");
  assert.ok(card);
  assert.equal(card.remember?.kind, "account-read-auto");
  await sendApproval(chat.id, card, { decision: "approve", via: "click", always: true });
  const result = await pending;
  assert.equal(result.isError, false, result.text);
  assert.equal(card.savedConsent, true);
  await read("readBatch", "different");
  assert.equal(prompts.length, 0);
  assert.equal((await list()).saved.length, 1);
  await assert.rejects(read("search", "first", other), /declined/);
  const grant = conn.accountReadGrants?.[0];
  assert.equal(grant?.accountId, account.id);
  await sign("connections/imap-mail", { revokeAccountRead: grant }, "PATCH");
  assert.deepEqual((await list()).saved, []);
  await assert.rejects(read(), /declined/);
});
