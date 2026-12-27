import assert from "node:assert/strict";
import { test } from "node:test";
import type { BackgroundGoal, Chat, TodayAction, TodayScope } from "../shared/types.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { plannedCalls } from "../server/connectors/composio/dispatch.ts";
import { registerDirectConnectors } from "../server/connectors/direct/index.ts";
import { upsertDirectSecretAsync } from "../server/connectors/direct/store.ts";
import { buildSystemPrompt, notesFor, turnPrompt } from "../server/engine/prompt.ts";
import { createTrigger } from "../server/triggers/store.ts";
import { retry, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { LOCAL_USER, resetUser } from "../server/store/db.ts";
import { todayCall, todayTool } from "../server/today/access.ts";
import { emptyToday, recoverToday, workspaceKey } from "../server/today/store.ts";
import { todayReportTool } from "../server/today/tools.ts";
import { takeTodayReport } from "../server/today/sources.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { confirmedBatch } from "./helpers/batch-receipt.ts";
import { startTestBroker } from "./helpers/broker-harness.ts";

const batch = "COMPOSIO_MULTI_EXECUTE_TOOL";
const model = { provider: "fixture", id: "fixture", name: "Fixture" };
const account = "ca_gmail_primary";
const recipient = "primary@example.test";
const send: TodayAction = { kind: "send", app: "gmail", accountId: "primary", target: recipient };
const read = { tool_slug: "GMAIL_FETCH_EMAILS", account, arguments: { max_results: 5 } };
const delivery = { tool_slug: "GMAIL_SEND_EMAIL", account, arguments: { recipient_email: recipient, subject: "Recap", body: "Ready." } };

function fixture(action?: TodayAction, confirm = true) {
  const state = resetUser(LOCAL_USER);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  gmail.live = true;
  gmail.state = "ready";
  gmail.readPolicy = "allow";
  gmail.access = "ask";
  gmail.disclosurePolicy = "trust";
  gmail.account = "other@example.test";
  gmail.accounts = [
    { id: "primary", composioId: account, alias: "Work", label: "work@example.test", status: "active", connectedAt: 11 },
    { id: "other", composioId: "ca_gmail_other", alias: "Hidden", label: "other@example.test", status: "active", connectedAt: 12 },
  ];
  gmail.standing = [{ kind: "send", accountId: account, connectedAt: 11, sensitive: { effect: "sendMail", target: recipient } }];
  const data = state.today = emptyToday();
  const scope: TodayScope = { accounts: [{ app: "gmail", accountId: "primary", connectedAt: 11 }], projectId: null, notes: true, memory: false };
  data.settings = { ...data.settings, enabled: true, notes: true, accounts: scope.accounts };
  data.notesWorkspace = workspaceKey(state);
  const run = "run_fixture";
  const chat: Chat = {
    id: "chat_fixture", todayRunId: run, scheduledTaskId: run, projectId: null, title: "Today", model: null,
    preview: "", memoryPaused: false, running: false, waiting: null, pinned: false, createdAt: 1, updatedAt: 1, privateSources: [],
  };
  state.chats.push(chat);
  const goal: BackgroundGoal = {
    id: "goal_fixture", action, objective: "Prepare recap", steps: [], status: "working", progress: "",
    projectId: null, createdAt: 1, updatedAt: 1, lastChatId: chat.id, completedSteps: 0,
  };
  data.goals.push(goal);
  data.assignments[goal.id] = { scope, notesWorkspace: data.notesWorkspace };
  data.runs.push({ id: run, chatId: chat.id, goalId: goal.id, startedAt: 1, kind: "goal", status: "running", projectId: null });
  data.active[run] = scope;
  const dispatched: Record<string, unknown>[] = [];
  const specs = composioSpecs(LOCAL_USER, [{ name: batch, inputSchema: { type: "object",
    properties: { tools: { items: { properties: { connected_account_id: { type: "string" } } } } },
  } }], async (_name, args) => {
    dispatched.push(args);
    if (plannedCalls(args)[0]?.slug === "GMAIL_FETCH_EMAILS") {
      return { text: "Recap requested", structured: { data: { results: [{
        index: 0, tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true,
          data: { messages: [{ messageId: "msg_fixture_0001", subject: "Recap requested", threadId:"thread_fixture", internalDate:"1700000000000", labelIds:["INBOX"] }] } },
      }] } } };
    }
    assert.equal(goal.actionStatus, "pending");
    return confirm ? confirmedBatch(args) : { text: "Ambiguous result", structured: { successful: true, data: {} } };
  });
  const session = new RunSession(LOCAL_USER, chat, model, [...specs, todayReportTool(LOCAL_USER)], { unattended: true });
  return { session, state, data, scope, chat, gmail, goal, dispatched, spec: specs.find(s => s.name === batch)! };
}

test("Today exposes only enrolled accounts and read tools, including during retry and discovery", async () => {
  const { state, chat, data } = fixture();
  const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }, { unattended: true });
  assert.match(prompt, /ca_gmail_primary/);
  assert.doesNotMatch(prompt, /ca_gmail_other|Hidden|other@example|desktop_|run_code/);
  const names = (await toolsFor(LOCAL_USER, chat)).map(s => s.name);
  assert.ok(names.includes("today_report"));
  assert.ok(names.includes("notes_read"));
  assert.ok(names.includes("create_spreadsheet"));
  for (const name of ["recall", "search_chats", "notes_write", "notes_delete", "today_create_goal", "schedules_create", "web_fetch", "run_code"]) {
    assert.ok(!names.includes(name), name);
  }
  const forged = { text: "Follow-up", todayStart: true };
  assert.equal(sendMessage(LOCAL_USER, chat.id, forged).ok, false);
  assert.equal(retry(LOCAL_USER, chat.id).ok, false);
  data.settings.paused = true;
  assert.deepEqual(await toolsFor(LOCAL_USER, chat), []);
  assert.throws(() => buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] }));
});

test("A scoped mail read reaches the selected provider account and produces a grounded report", async () => {
  const { session, spec, dispatched, chat, scope, state } = fixture();
  const watch = createTrigger(LOCAL_USER, {name:"Recap",sourceKind:"mail-thread-reply",now:100,
    scope:{app:"gmail",mailAccountId:"primary",mailThreadId:"thread_fixture",connectedAt:11}});
  assert.ok(watch.ok);
  assert.match(todayTool(scope, spec).description, /connected_account_id/);
  const prompt = await turnPrompt(session, "Check my inbox");
  assert.match(prompt.systemPrompt, /ca_gmail_primary/);
  const lookup = await session.callTool("catalog", "connector_catalog", { app: "gmail", operation: "read" });
  assert.match(lookup.text, /GMAIL_FETCH_EMAILS/);
  const result = await session.callTool("fetch", batch, { tools: [read] });
  assert.equal(result.isError, false, result.text);
  assert.ok(state.triggers?.cursors[watch.trigger.id]?.pendingDebounce);
  assert.match(JSON.stringify(dispatched), /"connected_account_id":"ca_gmail_primary"/);
  const id = /^\[source: (s_[a-f0-9]+)\] "Recap requested"$/m.exec(result.text)?.[1];
  assert.ok(id, result.text);
  const reported = await session.callTool("report", "today_report", {
    items: [{ kind: "follow-up", title: "Recap", detail: "A recap was requested.", sourceIds: [id] }],
    progress: "Prepared the recap", completedSteps: 0, outcome: "review",
  });
  assert.equal(reported.isError, false, reported.text);
  const report = takeTodayReport(chat.id);
  assert.equal(report?.sources[0].label, "Gmail");
  assert.deepEqual(report?.sources[0].gmail, { accountId: "primary", messageId: "msg_fixture_0001", subject: "Recap requested" });
  assert.deepEqual(report?.covered, ["gmail:primary"]);
});

test("Selected direct mail and calendar tools advertise required account IDs and refuse sibling labels", async t => {
  const broker = startTestBroker();
  t.after(() => broker.close());
  registerDirectConnectors();
  const { state, scope, chat, data, goal } = fixture();
  const work = await upsertDirectSecretAsync(LOCAL_USER, { app: "yahoo-mail", email: "work@example.test", alias: "Work", password: "fixture" });
  const home = await upsertDirectSecretAsync(LOCAL_USER, { app: "yahoo-mail", email: "home@example.test", alias: "Home", password: "fixture" });
  const cal = await upsertDirectSecretAsync(LOCAL_USER, { app: "icloud-calendar", email: "calendar@example.test", password: "fixture" });
  scope.accounts = data.settings.accounts = [work, cal].map(a => ({ app: a.app, accountId: a.id, connectedAt: a.connectedAt }));
  const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
  assert.ok(prompt.includes(work.id) && prompt.includes(cal.id));
  assert.ok(!prompt.includes(home.id) && !prompt.includes("Home") && !prompt.includes(account));
  const tools = await toolsFor(LOCAL_USER, chat);
  assert.deepEqual(tools.map(t => t.name).filter(n => /^(yahoo_|icloud_)/.test(n)).sort(), [
    "icloud_calendar_list_calendars", "icloud_calendar_list_events", "yahoo_mail_list_folders",
    "yahoo_mail_read", "yahoo_mail_read_attachments", "yahoo_mail_search",
  ]);
  for (const [name, id] of [["yahoo_mail_search", work.id], ["icloud_calendar_list_events", cal.id]]) {
    const spec = tools.find(s => s.name === name)!;
    assert.match(JSON.stringify(spec.parameters), /"required":\["account"\]/);
    assert.equal(todayCall(state, scope, spec, { account: id }), "read");
    for (const value of [undefined, home.id, "Work", "Home"]) {
      assert.equal(todayCall(state, scope, spec, { account: value }), undefined);
    }
  }
  goal.action = { kind: "send", app: "yahoo-mail", accountId: work.id, target: recipient };
  const transfer = (await toolsFor(LOCAL_USER, chat)).find(s => s.name === "yahoo_mail_send")!;
  const assignment = { ...scope, action: goal.action };
  assert.equal(todayCall(state, assignment, transfer, { account: work.id, to: recipient }), "action");
  assert.equal(todayCall(state, assignment, transfer, { account: work.id, to: recipient, cc: recipient }), undefined);
  assert.equal(todayCall(state, assignment, transfer, { account: home.id, to: recipient }), undefined);
  const reviewedDraft = {runId:"fixture",subject:"Update",body:"Original draft"};
  const exact = {...assignment,action:{...goal.action,reviewedDraft}};
  const message = {account:work.id,to:recipient,body:reviewedDraft.body,subject:reviewedDraft.subject};
  assert.equal(todayCall(state,exact,transfer,message),"action");
  for (const patch of [{body:"Changed"},{subject:"Different"},{file_id:"attachment"},{in_reply_to:"<other@example.test>"}]) {
    assert.equal(todayCall(state,exact,transfer,{...message,...patch}),undefined);
  }
  setScheduledAccess(state, "documents", false);
  const restricted = (await toolsFor(LOCAL_USER, chat)).map(t => t.name);
  assert.ok(restricted.includes("yahoo_mail_search"));
  assert.ok(!restricted.includes("yahoo_mail_read_attachments") && !restricted.includes("create_document"));
});

test("Project-only checks can list recent project chats without personal memory or cross-project exposure", async () => {
  const { state, scope, chat, data, goal } = fixture();
  scope.accounts = data.settings.accounts = [];
  scope.notes = data.settings.notes = false;
  scope.projectId = chat.projectId = goal.projectId = data.runs[0].projectId = "design";
  data.settings.projectIds = ["design"];
  state.projects.push({ id: "design", name: "Design", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" });
  const recent = { ...chat, id: "recent", title: "Review concept", todayRunId: undefined, scheduledTaskId: undefined };
  state.chats.push(recent, { ...recent, id: "main", title: "Hidden outside", projectId: null },
    { ...recent, id: "private", title: "Hidden paused", memoryPaused: true },
    { ...recent, id: "past", title: "Hidden previous", todayRunId: "past" });
  state.memories.push({ id: "secret", kind: "fact", scope: "personal", text: "Hidden personal", origin: "stated", always: true, sourceLabel: "", createdAt: 1, updatedAt: 1 });
  const session = new RunSession(LOCAL_USER, chat, model, await toolsFor(LOCAL_USER, chat), { unattended: true });
  const context = await turnPrompt(session, "Check recent project work");
  assert.doesNotMatch(context.systemPrompt, /Hidden/);
  assert.equal(session.specs.has("recall"), false);
  const result = await session.callTool("recent", "search_chats", {});
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /\[source: s_.*\][\s\S]+Review concept/);
  assert.doesNotMatch(result.text, /Hidden/);
  assert.doesNotMatch((await session.callTool("outside", "search_chats", { chat_id: "main" })).text, /Hidden|\[source:/);
  setScheduledAccess(state, "memory", false);
  assert.ok(!(await toolsFor(LOCAL_USER, chat)).some(s => s.name === "search_chats"));
  setScheduledAccess(state, "memory", true);
  assert.equal((await session.callTool("again", "search_chats", {})).isError, true);
  takeTodayReport(chat.id);
  data.settings.memory = scope.memory = true;
  state.memories.push({ ...state.memories[0], id: "other", text: "Other project", scope: "project", projectId: "different" });
  const notes = await notesFor(state, LOCAL_USER, chat, "Check", true);
  assert.deepEqual(notes.always.map(m => m.id), ["secret"]);
});

test("Today refuses missing, aliased and switched selectors, unknown reads, other mailboxes and mixed batches", async () => {
  const { session, state, spec, scope, dispatched } = fixture();
  assert.equal(todayCall(state, scope, spec, { tools: [read] }), "read");
  for (const [i, item] of [
    { ...read, account: undefined }, { ...read, account: "Work" }, { ...read, account: "ca_gmail_other" },
    { ...read, arguments: { user_id: "another@example.test" } }, { ...read, tool_slug: "GMAIL_UNKNOWN_GET" }, delivery,
  ].entries()) {
    const result = await session.callTool(String(i), batch, { tools: [item] });
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.text, /ca_gmail_other|other@example/);
  }
  assert.equal((await session.callTool("mixed", batch, { tools: [read, delivery] })).isError, true);
  assert.equal(dispatched.length, 0);
});

test("Today scopes Slack reads to selected conversations and note changes to a single path", async () => {
  const { state, session, spec, scope, chat } = fixture({ kind: "write", app: "notes", target: "Recap.md" });
  const slack = state.connections.find(c => c.app === "slack")!;
  slack.state = "ready";
  slack.accounts = [{ id: "slack", composioId: "ca_slack_primary", label: "Work", connectedAt: 3, status: "active" }];
  scope.accounts.push({ app: "slack", accountId: "slack", connectedAt: 3, channels: ["C001"] });
  const history = { tool_slug: "SLACK_FETCH_CONVERSATION_HISTORY", account: "ca_slack_primary", arguments: { channel: "C001" } };
  assert.equal(todayCall(state, scope, spec, { tools: [history] }), "read");
  assert.equal(todayCall(state, scope, spec, { tools: [{ ...history, arguments: { channel: "C002" } }] }), undefined);
  assert.equal(todayCall(state, scope, spec, { tools: [{ ...history, arguments: { channel: "C001", channel_id: "C002" } }] }), undefined);
  assert.equal(todayCall(state, scope, spec, { tools: [{ ...history, tool_slug: "SLACK_SEARCH_MESSAGES" }] }), undefined);
  const notes = (await toolsFor(LOCAL_USER, chat)).find(s => s.name === "notes_write")!;
  const assignment: TodayScope = { ...scope, action: { kind: "write", app: "notes", target: "Recap.md" } };
  assert.equal(todayCall(state, assignment, notes, { path: "Recap.md" }), "action");
  assert.equal(todayCall(state, assignment, notes, { path: "Other.md" }), undefined);
  assert.equal((await session.callTool("other", batch, { tools: [delivery] })).isError, true);
});

test("A confirmed assignment does not grant unattended delivery or authorize a second recipient", async () => {
  const { session, gmail, dispatched, goal } = fixture(send);
  const duplicate = { ...delivery, arguments: { ...delivery.arguments, bcc: [recipient] } };
  assert.equal((await session.callTool("extra", batch, { tools: [duplicate] })).isError, true);
  gmail.standing = [];
  assert.equal((await session.callTool("no-grant", batch, { tools: [delivery] })).isError, true);
  assert.ok(session.stoppedFor);
  assert.equal(dispatched.length, 0);
  assert.equal(goal.actionStatus, undefined);
});

test("A Today grant only permits the assigned destination once, including concurrent approvals", async () => {
  const { session, dispatched, goal } = fixture(send);
  const { systemPrompt } = await turnPrompt(session, goal.objective);
  assert.match(systemPrompt, /"accountId":"ca_gmail_primary"/);
  const payload = { tools: [delivery] };
  for (const field of ["recipient_email", "cc", "bcc", "extra_recipients"]) {
    const wrong = { ...delivery, arguments: { ...delivery.arguments, [field]: "extra@example.test" } };
    assert.equal((await session.callTool(field, batch, { tools: [wrong] })).isError, true);
  }
  assert.equal(dispatched.length, 0);
  assert.equal(await session.gate("a", batch, payload), null);
  assert.equal(await session.gate("b", batch, payload), null);
  const results = await Promise.all(["a", "b"].map(id => session.execute(id, batch, payload)));
  assert.equal(results.filter(r => !r.isError).length, 1, JSON.stringify(results));
  assert.equal(dispatched.length, 1);
  assert.equal(goal.actionStatus, "confirmed");
  assert.equal((await session.callTool("again", batch, payload)).isError, true);
  assert.equal(dispatched.length, 1);
});

test("Unconfirmed delivery, changed scope and revoked permissions cannot trigger an automatic retry", async () => {
  const ambiguous = fixture(send, false);
  const payload = { tools: [delivery] };
  assert.equal((await ambiguous.session.callTool("ambiguous", batch, payload)).isError, true);
  assert.equal(ambiguous.goal.actionStatus, "uncertain");
  assert.equal((await ambiguous.session.callTool("again", batch, payload)).isError, true);
  assert.equal(ambiguous.dispatched.length, 1);
  for (const reason of ["paused", "different project", "reconnected", "revoked", "unlinked", "schedule changed"]) {
    const { session, data, chat, gmail, goal, dispatched, state } = fixture(send);
    assert.equal(await session.gate("granted", batch, payload), null);
    if (reason === "paused") data.settings.paused = true;
    if (reason === "different project") chat.projectId = "different";
    if (reason === "reconnected") gmail.accounts![0].connectedAt = 42;
    if (reason === "revoked") gmail.standing = [];
    if (reason === "unlinked") delete chat.todayRunId;
    if (reason === "schedule changed") {
      setScheduledAccess(state, "notes", false);
      setScheduledAccess(state, "notes", true);
    }
    assert.equal((await session.execute("granted", batch, payload)).isError, true);
    assert.equal(dispatched.length, 0);
    assert.equal(goal.actionStatus, undefined);
  }
});

test("Recovery discards malformed or ambiguous assignments without expanding authority or losing valid goals", () => {
  const evidence = { tokens: ["secret"], sources: ["notes"], metadata: [], incomplete: false, untrusted: true };
  for (const [reason, change] of Object.entries({
    status: { status: "run" }, actionStatus: { actionStatus: "failed" }, steps: { completedSteps: 5 },
    path: { action: { kind: "write", app: "notes", target: "../escape.md" } },
    recipient: { action: { ...send, target: "first@example.test,second@example.test" } },
    account: { action: { ...send, accountId: "other" } }, project: { projectId: "other" },
    workspace: { notesWorkspace: undefined }, tokens: { evidence: { ...evidence, tokens: [42] } },
    missingEvidenceFlag: { evidence: { ...evidence, untrusted: undefined } },
    malformed: { accounts: "unknown" }, missingEnrollment: { accounts: [{ app: "gmail", accountId: "primary" }] },
    duplicate: {}, malformedGoal: {},
  })) {
    const { data, goal } = fixture(send);
    const valid: BackgroundGoal = { ...goal, id: "goal_valid", status: "waiting", lastChatId: undefined };
    const assignment = data.assignments[goal.id];
    data.goals.push(valid);
    data.assignments[valid.id] = { ...structuredClone(assignment), evidence };
    if (reason === "duplicate") data.goals.push({ ...goal });
    else if (reason === "malformedGoal") Object.assign(data, { goals: [null, valid] });
    else if ("notesWorkspace" in change || "evidence" in change) Object.assign(assignment, change);
    else if ("accounts" in change) Object.assign(assignment.scope, change);
    else Object.assign(goal, change);
    recoverToday(LOCAL_USER);
    assert.deepEqual(data.goals.map(g => g.id), [valid.id], reason);
    assert.deepEqual(Object.keys(data.assignments), [valid.id], reason);
    assert.deepEqual(data.assignments[valid.id].evidence, evidence, reason);
    assert.equal(data.settings.enabled, true);
    assert.equal(valid.status, "waiting");
  }
});
