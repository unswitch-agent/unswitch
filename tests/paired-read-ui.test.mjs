import assert from "node:assert/strict";
import { it } from "node:test";
import { pairedReadFixture as fixture } from "./helpers/paired-read.ts";
import { user, LOCAL_USER } from "../server/store/db.ts";

it("the real chat approval and paired browser share one IMAP choice with the read planner and broker", async t => {
  const { account, other, read, sign, conn, list, prompts } = await fixture(t);
  const { RunSession } = await import("../server/engine/session.ts");
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const { api } = await import("../src/lib/api.ts");
  const { waitsForApproval } = await import("./helpers/wait-for-approval.ts");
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
  assert.ok(await waitsForApproval(session, pending));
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

it("paired chat cards commit only the displayed model categories and trust, with no second broker card", async t => {
  const { broker, sign, prompts } = await fixture(t);
  const { RunSession } = await import("../server/engine/session.ts");
  const { withChatDispatch } = await import("../server/broker/client.ts");
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const { api } = await import("../src/lib/api.ts");
  const { waitsForApproval } = await import("./helpers/wait-for-approval.ts");
  const model = { provider: "openrouter", id: "google/gemini-4-neon", name: "Fixture" };
  const chat = { id: "modelcard", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model,
    running: false, waiting: null, pinned: false, memoryPaused: true, preview: "", privateSources: [] };
  const state = user(LOCAL_USER);
  state.chats.push(chat);
  await broker.vault.writeSecret(model.provider, "synthetic-provider-secret");
  const deliveries = t.mock.method(broker.broker.piModels, "streamSimple", () => ({
    async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "ok" }; },
    async result() { return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }; },
  }));
  const session = new RunSession(LOCAL_USER, chat, model, []);
  t.after(() => session.stop());
  const text = "Summarize the fixture";
  const token = "fixture_90902";
  session.recordUserRequest(text);
  session.recordPromptSource("project");
  session.recordPromptSource("notes", false, token);
  session.recordPromptSource("imap-mail");
  await sign("chats/" + chat.id + "/messages", { text, destination: model });
  const context = { messages: [{ role: "user", content: "Local time\n\n" + text },
    { role: "toolResult", content: [{ type: "text", text: token }] }] };
  const stream = () => withChatDispatch(chat.id, () => broker.client.call("llm.streamSimple", {
    providerId: model.provider, modelId: model.id, context,
  }));
  t.mock.method(api, "decide", async (id, body) => {
    assert.equal(body.modelConsent?.provider, model.provider);
    assert.equal(session.reserveDecision({ ...body, modelConsent: { ...body.modelConsent, provider: "google" } }), null);
    const reservation = session.reserveDecision(body);
    assert.ok(reservation);
    await sign("chats/" + id + "/decisions", body);
    assert.ok(reservation.commit());
    return { ok: true };
  });
  for (const expected of [["memory", "tools", "files"], "sensitive"]) {
    const pending = session.reviewModelDisclosure(context, AbortSignal.timeout(5000));
    assert.ok(await waitsForApproval(session, pending));
    const card = session.current.parts.find(p => p.type === "approval" && p.status === "pending");
    assert.deepEqual(card?.remember, { kind: "model-disclosure", scope: expected });
    await sendApproval(chat.id, card, { decision: "approve", via: "click", always: true });
    assert.equal(await pending, null);
    assert.equal(card.savedConsent, true);
    if (expected !== "sensitive") {
      await assert.rejects(stream(), /declined/);
      assert.equal(prompts.splice(0).length, 1);
    }
  }
  for (let i = 0; i < 3; i++) {
    assert.equal(await session.reviewModelDisclosure(context, AbortSignal.timeout(1000)), null);
    await stream();
  }
  assert.equal(deliveries.mock.callCount(), 3);
  assert.deepEqual(prompts, []);
  assert.equal(session.current.parts.filter(p => p.type === "approval").length, 2);
  await sign("connections/model-context?provider=openrouter", undefined, "DELETE");
  await assert.rejects(stream(), /declined/);
  assert.equal(deliveries.mock.callCount(), 3);
});

it("one click on a real chat card allows an account change in the chat and in the broker", async t => {
  const { account, conn, sign, calls, prompts } = await fixture(t);
  const { RunSession } = await import("../server/engine/session.ts");
  const { buildDirectMailTools } = await import("../server/connectors/direct/mail.ts");
  const { syncDirectAccountsFromBroker } = await import("../server/connectors/direct/store.ts");
  const { withChatDispatch } = await import("../server/broker/client.ts");
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const { api } = await import("../src/lib/api.ts");
  const { waitsForApproval } = await import("./helpers/wait-for-approval.ts");
  Object.assign(conn, { live: true, access: "ask", standing: [], disclosurePolicy: "ask", readPolicy: "allow" });
  await syncDirectAccountsFromBroker();
  calls.mock.mockImplementation(async () => ({ visible: { accepted: ["friend@example.test"], rejected: [], unconfirmed: [] }, blind: { rejected: 0, unconfirmed: 0 } }));
  const chat = { id: "changes", title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null,
    running: false, waiting: null, pinned: false, memoryPaused: true, preview: "", privateSources: [] };
  user(LOCAL_USER).chats.push(chat);
  const session = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, buildDirectMailTools("imap-mail"));
  t.after(() => session.stop());
  const send = id => withChatDispatch(chat.id, () => session.callTool(id, "imap_mail_send",
    { to: "friend@example.test", subject: "Planning", body: "Hello", account: "reader@example.test" }, AbortSignal.timeout(5000)));
  t.mock.method(api, "decide", async (id, body) => {
    // A decision that names anything but the card's own changes is refused before the broker sees it.
    for (const changeAccess of [{ ...body.changeAccess, fingerprint: "0".repeat(64) },
      { ...body.changeAccess, changes: [{ kind: "send", sensitive: { effect: "sendMail", target: "stranger@example.test" } }] }])
      assert.equal(session.reserveDecision({ ...body, changeAccess }), null);
    assert.equal(session.reserveDecision({ ...body, always: false }), null);
    await sign("chats/" + id + "/decisions", body);
    assert.ok(session.decide(body));
    return { ok: true };
  });
  const pending = send("first");
  assert.ok(await waitsForApproval(session, pending));
  const card = session.current.parts?.find(p => p.type === "approval");
  assert.equal(JSON.stringify(card.changeAccess).includes(account.id), false, "the card carries no provider handle");
  await sendApproval(chat.id, card, { decision: "approve", via: "click", always: true });
  for (const result of [await pending, await send("second")]) assert.equal(result.isError, false, result.text);
  assert.equal(session.current.parts.filter(p => p.type === "approval").length, 1);
  assert.equal(prompts.length, 0, "the broker never asked again");
  assert.equal(calls.mock.callCount(), 2);
});

it("Always allow on a task a person runs covers its automatic runs, and only that card says so", async t => {
  const { conn, sign, calls, prompts, list } = await fixture(t);
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { RunSession } = await import("../server/engine/session.ts");
  const { buildDirectMailTools } = await import("../server/connectors/direct/mail.ts");
  const { syncDirectAccountsFromBroker } = await import("../server/connectors/direct/store.ts");
  const { withChatDispatch, withScheduledDispatch } = await import("../server/broker/client.ts");
  const { setScheduledAccess } = await import("../server/schedules/connectors.ts");
  const { ApprovalPermissionChoice } = await import("../src/features/chat/ApprovalPermissionChoice.tsx");
  const { sendApproval } = await import("../src/lib/disclosureDecision.ts");
  const { useApp } = await import("../src/lib/store.ts");
  const { api } = await import("../src/lib/api.ts");
  const { translate, loadCatalog } = await import("../src/locales/index.ts");
  const { waitsForApproval } = await import("./helpers/wait-for-approval.ts");
  Object.assign(conn, { live: true, access: "ask", standing: [], disclosurePolicy: "ask", readPolicy: "allow" });
  await syncDirectAccountsFromBroker();
  setScheduledAccess(user(LOCAL_USER), "imap-mail", true);
  calls.mock.mockImplementation(async () => ({ visible: { accepted: ["friend@example.test"], rejected: [], unconfirmed: [] }, blind: { rejected: 0, unconfirmed: 0 } }));
  let session;
  t.mock.method(api, "decide", async (id, body) => {
    await sign("chats/" + id + "/decisions", body);
    assert.ok(session.decide(body));
    return { ok: true };
  });
  const start = (mode, to) => {
    const id = "reach-" + mode + "-" + to.split("@")[0];
    const chat = { id, title: "Fixture", createdAt: 1, updatedAt: 1, projectId: null, model: null, running: false, waiting: null,
      pinned: false, memoryPaused: true, preview: "", privateSources: [], ...(mode === "chat" ? {} : { scheduledTaskId: "sch_reach" }) };
    user(LOCAL_USER).chats.push(chat);
    session = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, buildDirectMailTools("imap-mail"), { unattended: mode === "automatic" });
    const call = () => session.callTool("send", "imap_mail_send", { to, subject: "Planning", body: "Hello", account: "reader@example.test" }, AbortSignal.timeout(5000));
    return { id, work: mode === "chat" ? withChatDispatch(id, call) : withScheduledDispatch("sch_reach." + "a".repeat(64), mode === "automatic", call) };
  };
  const { settings } = useApp.getState();
  t.after(() => { useApp.setState({ settings }); session?.stop(); });
  for (const [mode, to, reach, automatic] of [
    ["chat", "chat@example.test", "dispatch.interactive", false], ["manual", "task@example.test", "dispatch.everywhere", true],
  ]) {
    const { id, work } = start(mode, to);
    assert.ok(await waitsForApproval(session, work), mode);
    const card = session.current.parts?.find(p => p.type === "approval");
    for (const locale of ["en", "pt-BR", "bg"]) {
      await loadCatalog(locale);
      useApp.setState({ settings: { ...settings, locale } });
      const render = part => renderToStaticMarkup(createElement(ApprovalPermissionChoice, { part, label: "Always allow", value: false, onChange: () => {}, disabled: false }));
      const html = render(card);
      // A routine edit on the same card covers tasks too, and the card has to say so.
      const mixed = render({ ...card, changeAccess: { ...card.changeAccess, changes: [{ kind: "write" }, ...card.changeAccess.changes] } });
      assert.deepEqual([html, mixed].map(text => text.includes(translate(locale, "dispatch.chatsAndEdits"))), [false, !automatic], mode + " " + locale);
      const other = reach === "dispatch.everywhere" ? "dispatch.interactive" : "dispatch.everywhere";
      assert.deepEqual([html.includes(translate(locale, reach)), html.includes(translate(locale, other)), html.includes(to), html.includes(translate(locale, "dispatch.attachmentsAsk"))],
        [true, false, true, automatic], mode + " " + locale);
    }
    await sendApproval(id, card, { decision: "approve", via: "click", always: true });
    const sent = await work;
    assert.equal(sent.isError, false, sent.text);
    assert.equal((await list()).saved.find(row => row.changes?.list[0]?.sensitive?.target === to)?.reach, automatic ? "everywhere" : undefined, mode);
    const before = calls.mock.callCount();
    const next = await start("automatic", to).work;
    assert.deepEqual([next.isError !== true, calls.mock.callCount() - before], [automatic, automatic ? 1 : 0], mode + ": " + next.text);
    assert.equal(Boolean(session.stoppedFor), !automatic, mode);
  }
  assert.equal(prompts.length, 0, "the broker never asked again");
});
