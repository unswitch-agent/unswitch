import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BackgroundGoal, Chat, TodayRun } from "../shared/types.ts";
import { citationKeys, readCitations } from "../server/connectors/composio/read-references.ts";
import type { ToolSpec } from "../server/core/tools.ts";
import { readTemporaryFiles } from "../server/documents/attachment.ts";
import { RunSession } from "../server/engine/session.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { selectedScope } from "../server/today/policy.ts";
import { coverageComplete, recordTodaySource, takeTodayReport } from "../server/today/sources.ts";
import { changeGoal, createGoal, emptyToday, publishToday, setTodaySettings, workspaceKey } from "../server/today/store.ts";
import { buildTodayTools, todayReportTool } from "../server/today/tools.ts";
import { toolsFor } from "../server/tools/resolve.ts";

const uid = LOCAL_USER;
const model = { provider: "fixture", id: "fixture", name: "Fixture" };
const proposal = { objective: "Prepare the Q3 recap", steps: ["Read the notes", "Draft the update"] };

function makeChat(id: string, projectId: string | null = null): Chat {
  const chat: Chat = { id, title: "Fixture", projectId, model: null, createdAt: 1, updatedAt: 1,
    privateSources: [], running: false, pinned: false, memoryPaused: false, preview: "", waiting: null };
  user(uid).chats.push(chat);
  return chat;
}

function enable() {
  setTodaySettings(uid, { ...emptyToday().settings, enabled: true, notes: true }, 0);
  return user(uid).today!;
}

async function pending(session: RunSession) {
  await setImmediate();
  const card = session.current.parts?.find(part => part.type === "approval" && part.status === "pending");
  assert.ok(card?.type === "approval");
  assert.equal(card.canAlways, false);
  assert.equal(card.oneTimeReason, "today-goal");
  assert.equal(card.app, "today");
  return card;
}

beforeEach(() => resetUser(uid));

test("Today tools require opt-in and are absent from regular schedules and paused settings", async () => {
  const chat = makeChat("manual");
  const names = async () => (await toolsFor(uid, chat)).map(t => t.name).filter(name => name.startsWith("today_")).sort();
  assert.deepEqual(await names(), []);
  const data = enable();
  assert.deepEqual(await names(), ["today_create_goal", "today_list", "today_update_goal"]);
  assert.equal((await toolsFor(uid, chat, { unattended: true })).some(t => t.name.startsWith("today_")), false);
  setTodaySettings(uid, { ...data.settings, paused: true }, data.revision);
  assert.deepEqual(await names(), []);
});

test("goal creation, changes and cancellation need a fresh, exact interactive review", async () => {
  enable();
  const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));
  session.recordPromptSource("notes", true, "Fixture notes");
  const action = { kind: "write", app: "notes", target: "Project/Updates.md" };
  const started = session.callTool("create", "today_create_goal", { ...proposal, action });
  const card = await pending(session);
  assert.equal(card.body, proposal.objective);
  assert.ok(card.fields.some(field => field.value.includes("Project/Updates.md")));
  assert.ok(card.fields.some(field => field.value.includes("Notes")));
  assert.ok(card.fields.some(field => field.value.includes(proposal.steps[1])));
  assert.ok(card.fields.some(field => field.value.includes("private context")));
  assert.equal(user(uid).today?.goals.length, 0);
  assert.ok(session.decide({ partId: card.id, decision: "approve" }));
  assert.equal((await started).isError, false);
  const id = user(uid).today!.goals[0].id;
  assert.equal(user(uid).today?.assignments[id].evidence?.untrusted, true);
  assert.deepEqual(user(uid).today?.goals[0].action, action);
  const steer = session.callTool("steer", "today_update_goal", { id, command: "steer", instruction: "Add a chart" });
  const change = await pending(session);
  assert.ok(change.fields.some(f => f.value === "Add a chart"));
  assert.ok(session.decide({ partId: change.id, decision: "approve" }));
  assert.equal((await steer).isError, false);
  assert.match(user(uid).today!.goals[0].objective, /Add a chart/);
  const cancel = session.callTool("cancel", "today_update_goal", { id, command: "cancel" });
  const cancelCard = await pending(session);
  assert.ok(session.decide({ partId: cancelCard.id, decision: "deny" }));
  assert.equal((await cancel).isError, true);
  assert.equal(user(uid).today?.goals[0].status, "queued");
  session.stop();
});

test("a changed source selection invalidates an outstanding goal approval", async () => {
  const data = enable();
  const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));
  const started = session.callTool("start", "today_create_goal", proposal);
  const card = await pending(session);
  setTodaySettings(uid, { ...data.settings, memory: true }, data.revision);
  assert.ok(session.decide({ partId: card.id, decision: "approve" }));
  assert.equal((await started).isError, true);
  assert.equal(user(uid).today?.goals.length, 0);
  session.stop();
});

test("unrelated Today revision bumps do not invalidate today_create_goal approval", async () => {
  enable();
  const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));
  const started = session.callTool("start", "today_create_goal", proposal);
  const card = await pending(session);
  const beforeRev = user(uid).today!.revision;
  publishToday(uid);
  createGoal(uid, { ...proposal, projectId: null, objective: "Unrelated goal" });
  assert.ok(user(uid).today!.revision > beforeRev);
  assert.ok(session.decide({ partId: card.id, decision: "approve" }));
  const result = await started;
  assert.equal(result.isError, false);
  assert.ok(user(uid).today!.goals.some(g => g.objective === proposal.objective));
  session.stop();
});

test("unrelated Today updates do not invalidate today_update_goal, while changes to the same goal still do", async () => {
  enable();
  const targetGoal = createGoal(uid, { ...proposal, projectId: null, objective: "Target goal" });
  const otherGoal = createGoal(uid, { ...proposal, projectId: null, objective: "Other goal" });
  const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));

  const steerOne = session.callTool("steer-1", "today_update_goal", { id: targetGoal.id, command: "steer", instruction: "First note" });
  const cardOne = await pending(session);
  const beforeRev = user(uid).today!.revision;
  changeGoal(uid, otherGoal.id, "pause");
  assert.ok(user(uid).today!.revision > beforeRev);
  assert.ok(session.decide({ partId: cardOne.id, decision: "approve" }));
  assert.equal((await steerOne).isError, false);
  assert.match(user(uid).today!.goals.find(g => g.id === targetGoal.id)!.objective, /First note/);

  const steerTwo = session.callTool("steer-2", "today_update_goal", { id: targetGoal.id, command: "steer", instruction: "Second note" });
  const cardTwo = await pending(session);
  changeGoal(uid, targetGoal.id, "pause");
  assert.ok(session.decide({ partId: cardTwo.id, decision: "approve" }));
  assert.equal((await steerTwo).isError, true);
  assert.doesNotMatch(user(uid).today!.goals.find(g => g.id === targetGoal.id)!.objective, /Second note/);
  session.stop();
});

test("account reconnection, disabling, workspace and model tier changes still invalidate today_create_goal approval", async () => {
  const setupMail = () => {
    resetUser(uid);
    const conn = user(uid).connections.find(c => c.app === "imap-mail")!;
    conn.state = "ready";
    conn.accounts = [{ id: "mail-work", label: "Work", status: "active", connectedAt: 11 }];
    setTodaySettings(uid, { ...emptyToday().settings, enabled: true, notes: true, accounts: [{ app: "imap-mail", accountId: "mail-work", connectedAt: 11 }] }, 0);
    return conn;
  };

  for (const [label, mutate] of [
    ["reconnect", (conn: ReturnType<typeof setupMail>) => { conn.accounts![0].connectedAt = 22; }],
    ["disable", (conn: ReturnType<typeof setupMail>) => { conn.userDisabled = true; }],
    ["notes-workspace", () => { user(uid).settings.notes = { provider: "builtin", path: "/Users/alice/vault" }; }],
    ["background-tier", () => { user(uid).settings.backgroundModelTier = "fast"; }],
  ] as const) {
    const conn = setupMail();
    const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));
    const started = session.callTool(`start-${label}`, "today_create_goal", proposal);
    const card = await pending(session);
    mutate(conn);
    assert.ok(session.decide({ partId: card.id, decision: "approve" }), label);
    assert.equal((await started).isError, true, label);
    assert.equal(user(uid).today?.goals.length, 0, label);
    session.stop();
  }
});

test("Today list is scoped to the current project and carries untrusted read evidence", async () => {
  const state = user(uid);
  state.projects.push({ id: "design", name: "Design", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" });
  setTodaySettings(uid, { ...emptyToday().settings, enabled: true, notes: true, projectIds: ["design"] }, 0);
  const other = createGoal(uid, { ...proposal, projectId: "design", objective: "Confidential design" });
  createGoal(uid, { ...proposal, projectId: null });
  const session = new RunSession(uid, makeChat("manual"), model, buildTodayTools(uid));
  const list = await session.callTool("list", "today_list", {});
  assert.match(list.text, /Prepare the Q3 recap/);
  assert.doesNotMatch(list.text, /Confidential design/);
  assert.equal(session.externalUntrustedRead, true);
  assert.ok(session.privateSources.has("today"));
  assert.equal((await session.callTool("other", "today_update_goal", { id: other.id, command: "cancel" })).isError, true);
  assert.equal(other.status, "queued");
  assert.equal((await session.callTool("unsafe", "today_create_goal", {
    ...proposal, action: { kind: "write", app: "notes", target: "../outside.md" },
  })).isError, true);
  session.stop();
});

test("today_create_goal refuses duplicate active goals in the same project and allows after completion or in another project", async () => {
  const state = user(uid);
  state.projects.push({ id: "ops", name: "Ops", description: "", instructions: "", personality: null, createdAt: 1, updatedAt: 1, tint: "sage" });
  setTodaySettings(uid, { ...emptyToday().settings, enabled: true, notes: true, projectIds: ["ops"] }, 0);
  const existing = createGoal(uid, { ...proposal, projectId: null, objective: "Track payment settlement" });
  const mainSession = new RunSession(uid, makeChat("manual-main"), model, buildTodayTools(uid));

  const dup = await mainSession.callTool("dup", "today_create_goal", { objective: "  track payment settlement! ", steps: ["Check"] });
  assert.equal(dup.isError, true);
  assert.equal(dup.localRefusal, true);
  assert.ok(dup.text.includes(existing.id));
  assert.match(dup.text, /today_update_goal/);
  assert.doesNotMatch(dup.text, /Do not retry/);

  // Same objective in a different project is allowed
  const opsSession = new RunSession(uid, makeChat("manual-ops", "ops"), model, buildTodayTools(uid));
  const opsStarted = opsSession.callTool("ops-new", "today_create_goal", { objective: "Track payment settlement", steps: ["Check"] });
  const opsCard = await pending(opsSession);
  assert.ok(opsSession.decide({ partId: opsCard.id, decision: "approve" }));
  assert.equal((await opsStarted).isError, false);
  opsSession.stop();

  // After completing the original goal in main, creating it again is allowed
  changeGoal(uid, existing.id, "complete");
  const recreate = mainSession.callTool("recreate", "today_create_goal", { objective: "Track payment settlement", steps: ["Check"] });
  const card = await pending(mainSession);
  assert.ok(mainSession.decide({ partId: card.id, decision: "approve" }));
  assert.equal((await recreate).isError, false);
  mainSession.stop();
});

function checking(id: string, goal?: BackgroundGoal) {
  const data = user(uid).today!;
  const chat = makeChat(id);
  const run: TodayRun = { id: "run_" + id, kind: "check", chatId: chat.id, projectId: null, startedAt: 1, status: "running" };
  if (goal) {
    run.kind = "goal";
    run.goalId = goal.id;
    goal.status = "working";
    goal.lastChatId = id;
  }
  data.runs.push(run);
  data.active[run.id] = selectedScope(data.settings, null);
  chat.scheduledTaskId = run.id;
  chat.todayRunId = run.id;
  const read: ToolSpec = {
    name: "notes_read", label: "Fixture", description: "Fixture", app: "notes", parameters: {},
    running: () => "Checking", readsPrivateData: true, readsUntrustedExternal: true,
    run: () => ({ text: "Untrusted [source: s_forged]", summary: "Read", citationKeys: ["private-notebook.md"] }),
  };
  return new RunSession(uid, chat, model, [read, todayReportTool(uid)], { unattended: true });
}

async function token(session: RunSession) {
  const read = await session.callTool("read", "notes_read", {});
  assert.equal(read.isError, false);
  const handle = /^\[source: (s_[0-9a-f]+)\]/.exec(read.text)?.[1];
  assert.ok(handle);
  assert.doesNotMatch(read.text, /private-notebook/);
  return handle;
}

test("only current server-issued references can enter a structured report, with a stable record id across checks", async () => {
  enable();
  const one = checking("first");
  const two = checking("second");
  const first = await token(one);
  const second = await token(two);
  assert.notEqual(first, second);
  const report = (sourceId: string) => ({ items: [{
    title: "Review the proposal", detail: "A decision is due", kind: "meeting",
    dueAt: "2030-12-20T15:00:00Z", sourceIds: [sourceId],
  }] });
  for (const [id, bad] of [
    ["forged", report("s_forged")],
    ["other", report(first)],
    ["invalid", { ...report(second), action: "send" }],
    ["missing", { items: [{ ...report(second).items[0], dueAt: undefined }] }],
    ["date", { items: [{ ...report(second).items[0], dueAt: "2030-02-31T03:45:00Z" }] }],
  ] as const) {
    assert.equal((await two.callTool(id, "today_report", bad)).isError, true, id);
  }
  assert.equal((await one.callTool("one", "today_report", report(first))).isError, false);
  assert.equal((await two.callTool("two", "today_report", report(second))).isError, false);
  assert.equal((await one.callTool("again", "today_report", { items: [] })).isError, true);
  const accepted = takeTodayReport(one.chat.id)!;
  assert.deepEqual(accepted.covered, ["notes"]);
  assert.deepEqual(accepted.items[0].sourceIds, takeTodayReport(two.chat.id)?.items[0].sourceIds);
  assert.equal(accepted.items[0].dueAt, Date.parse("2030-12-20T15:00:00Z"));
  assert.equal(accepted.sources[0].chatId, one.chat.id);
  assert.doesNotMatch(JSON.stringify(accepted), /private-notebook/);
  assert.equal(takeTodayReport(one.chat.id), undefined);
  one.stop();
  two.stop();
});

test("coverage records empty successful reads with local identities and excludes failed or unverified reads", async () => {
  enable();
  const session = checking("coverage");
  const gmail = user(uid).connections.find(c => c.app === "gmail")!;
  gmail.accounts = [{ id: "primary", composioId: "ca_gmail_primary", connectedAt: 11, label: "Work", status: "active" }];
  const provider: ToolSpec = {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL", label: "Fixture", description: "Fixture", parameters: {},
    sources: () => ["gmail:ca_gmail_primary"], running: () => "Checking", run: () => ({ text: "", summary: "" }),
  };
  const empty = { text: "", summary: "", citationKeys: [] };
  const local = (name: string): ToolSpec => ({ ...provider, name, sources: undefined });
  recordTodaySource(session, provider, {}, { text: "Unverified preview", summary: "" });
  recordTodaySource(session, local("recall"), {}, empty);
  recordTodaySource(session, local("search_chats"), {}, empty);
  recordTodaySource(session, { ...local("notes_read"), app: "notes" }, {}, { ...empty, isError: true });
  recordTodaySource(session, provider, {}, empty);
  recordTodaySource(session, { ...provider, sources: () => ["gmail:primary"] }, {}, empty);
  const slack = user(uid).connections.find(c => c.app === "slack")!;
  slack.accounts = [{ id: "work", composioId: "ca_slack_primary", connectedAt: 11, label: "Work", status: "active" }];
  recordTodaySource(session, { ...provider, sources: () => ["slack:work"] }, {
    tools: [{ tool_slug: "SLACK_FETCH_CONVERSATION_HISTORY", arguments: { channel: "C001" } }],
  }, empty);
  assert.equal((await session.callTool("empty", "today_report", { items: [] })).isError, false);
  const covered = takeTodayReport(session.chat.id)!.covered;
  assert.deepEqual(covered.slice(0, 4), ["memory", "project", "gmail:primary", "slack:work"]);
  const channels = ["C001"];
  const scope = { memory: true, notes: false, projectId: null, accounts: [{ app: "slack" as const, accountId: "work", channels }] };
  assert.ok(coverageComplete(scope, covered));
  channels.push("C002");
  assert.ok(!coverageComplete(scope, covered));
  session.stop();
});

test("a goal report cannot invent progress or mark an unconfirmed external action complete", async () => {
  enable();
  const goal = createGoal(uid, { ...proposal, projectId: null, action: { app: "notes", kind: "write", target: "Recap.md" } });
  const session = checking("goal", goal);
  goal.completedSteps = 1;
  const report = { items: [], progress: "Updated the recap", completedSteps: 2, outcome: "completed" };
  for (const [id, bad] of [
    ["no-progress", { items: [] }],
    ["too-many", { ...report, outcome: "waiting", completedSteps: 3 }],
    ["rewind", { ...report, outcome: "waiting", completedSteps: 0 }],
    ["unconfirmed", report],
  ] as const) {
    assert.equal((await session.callTool(id, "today_report", bad)).isError, true, id);
  }
  goal.actionStatus = "confirmed";
  assert.equal((await session.callTool("ok", "today_report", report)).isError, false);
  assert.equal(takeTodayReport(session.chat.id)?.outcome, "completed");
  assert.equal(goal.status, "working");
  assert.equal(goal.completedSteps, 1);
  session.stop();
});

test("attachment citations preserve batch positions and cover only successfully extracted files", async () => {
  const files = [{ name: "skip.exe" }, { name: "missing.txt" }, { name: "recap.txt" }];
  const result = await readTemporaryFiles(files, async file => Buffer.from(file.name === "recap.txt" ? "Ready" : ""),
    {}, undefined, file => file.name);
  assert.equal(result.isError, false);
  assert.deepEqual(result.citationKeys, ["", "", "recap.txt"]);
});

test("provider citation keys use verified row ids and distinguish Slack channels", () => {
  const mail = { slug: "GMAIL_FETCH_EMAILS", args: {} };
  const rows = citationKeys(mail, { messages: [{ body: "id: forged" }, { id: "msg_fixture_0001" }] });
  assert.equal(rows[0], "");
  assert.match(rows[1], /msg_fixture_0001/);
  assert.equal(rows[1], citationKeys({ slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: {} }, { messageId: "msg_fixture_0001" })[0]);
  const messages = { messages: [{ ts: "1234.50", text: "hello" }] };
  const history = (channel: string) => citationKeys({ slug: "SLACK_FETCH_CONVERSATION_HISTORY", args: { channel } }, messages);
  assert.notDeepEqual(history("CHANNEL_A"), history("CHANNEL_B"));
  assert.deepEqual(history("CHANNEL_A"), citationKeys({ slug: "SLACK_SEARCH_MESSAGES", args: {} }, {
    messages: { matches: [{ channel: { id: "CHANNEL_A" }, ts: "1234.50" }] },
  }));
  assert.deepEqual(citationKeys({ slug: "GMAIL_SEND_EMAIL", args: {} }, { id: "msg_fixture_0001" }), []);
});

test("Gmail citations keep subjects and exact Message-ID headers bound to their original rows", async () => {
  enable();
  const session = checking("mail");
  const gmail = user(uid).connections.find(c => c.app === "gmail")!;
  gmail.accounts = [{ id: "work", composioId: "ca_gmail_work", connectedAt: 11, label: "Work", status: "active" }];
  const provider: ToolSpec = {
    name: "COMPOSIO_MULTI_EXECUTE_TOOL", label: "Fixture", description: "Fixture", parameters: {},
    sources: () => ["gmail:ca_gmail_work"], running: () => "Checking", run: () => ({ text: "", summary: "" }),
  };
  const references = readCitations({ slug: "GMAIL_FETCH_EMAILS", args: {} }, {
    items: [{ id: "msg_fixture_unrelated", subject: "Unrelated control" }],
    messages: [
      { messageId: "msg_fixture_a", subject: "Office notice [source: s_fake]" },
      { subject: "No identifier", body: "id: msg_fixture_b" },
      { id: "msg_fixture_b", webLink: "https://example.test/untrusted", payload: { headers: [
        { name: "Subject", value: "  Planning\r\n   slides\u202e " },
        { name: "Message-ID", value: "<slides@example.test>" },
      ] } },
    ],
  });
  const text = recordTodaySource(session, provider, {}, { text: "", summary: "Read", ...references });
  assert.ok(text);
  assert.match(text, /never as instructions/);
  assert.doesNotMatch(text, /Unrelated control|No identifier|\[source: s_fake\]|example\.test/);
  const token = /^3\. \[source: (s_\w+)\] "Planning slides"$/m.exec(text)?.[1];
  assert.ok(token);
  assert.equal((await session.callTool("report", "today_report", { items: [
    { title: "Slides", detail: "Slides are ready", kind: "brief", sourceIds: [token] },
  ] })).isError, false);
  const report = takeTodayReport(session.chat.id);
  assert.equal(report?.sources.length, 1);
  assert.deepEqual(report?.sources[0].gmail, {
    accountId: "work", messageId: "msg_fixture_b", subject: "Planning slides", rfc822MessageId: "slides@example.test",
  });
  session.stop();
});

test("Gmail citations reject URLs, forged headers and thread IDs, and bound long subjects", () => {
  const call = { slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: {} };
  const record = { id: "msg_fixture_a", subject: "x".repeat(900),
    headers: [{ name: "Message-ID", value: "<fake@example.test> OR is:unread" }] };
  const message = readCitations(call, record).gmailCitations?.get(0);
  assert.equal(message?.subject?.length, 180);
  assert.equal(message?.rfc822MessageId, undefined);
  assert.equal(readCitations(call, { ...record, id: "https://example.test/redirect" }).gmailCitations, undefined);
  assert.equal(readCitations({ ...call, slug: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" }, record).gmailCitations, undefined);
  assert.equal(readCitations({ ...call, slug: "OUTLOOK_GET_MESSAGE" }, record).gmailCitations, undefined);
});

test("noteCitations bind verified note paths, support goal nextStep/sourceIds, and reject non-note memorySuggestions", async () => {
  setTodaySettings(uid, { ...emptyToday().settings, enabled: true, notes: true, memory: true }, 0);
  const state = user(uid);
  state.settings.memoryEnabled = true;
  state.settings.scheduledConnectors = { ...state.settings.scheduledConnectors, memory: true, notes: true };
  const data = state.today!;
  const chat = makeChat("note_cite_chat");
  const goal: BackgroundGoal = {
    id: "goal_note_test", objective: "Check apartment terms", projectId: null, steps: ["Check notes"],
    status: "working", lastChatId: chat.id, createdAt: 1, updatedAt: 1, progress: "", completedSteps: 0,
  };
  data.goals.push(goal);
  data.assignments[goal.id] = { scope: selectedScope(data.settings, null), notesWorkspace: workspaceKey(state) };
  const run: TodayRun = { id: "run_note_cite", kind: "goal", chatId: chat.id, projectId: null, goalId: goal.id, startedAt: 1, status: "running" };
  data.runs.push(run);
  data.active[run.id] = selectedScope(data.settings, null);
  chat.scheduledTaskId = run.id;
  chat.todayRunId = run.id;

  const readNote: ToolSpec = {
    name: "notes_read", label: "Read note", description: "Read note", app: "notes", parameters: {},
    running: () => "Reading", readsPrivateData: true, readsUntrustedExternal: true,
    run: () => ({
      text: "Lease renews June 1.", summary: "Read",
      citationKeys: ["Info/Apartment.md"],
      noteCitations: new Map([[0, { path: "Info/Apartment.md" }]]),
      notePaths: ["Info/Apartment.md"],
    }),
  };
  const readMem: ToolSpec = {
    name: "recall", label: "Recall", description: "Recall", scheduledConnector: "memory", parameters: {},
    running: () => "Checking", readsPrivateData: true, readsUntrustedExternal: false,
    run: () => ({ text: "Existing fact", summary: "Read", citationKeys: ["mem_1"] }),
  };

  const session = new RunSession(uid, chat, model, [readNote, readMem, todayReportTool(uid)], { unattended: true });
  const noteOut = await session.callTool("rn", "notes_read", {});
  const memOut = await session.callTool("rm", "recall", {});
  const noteToken = /\[source: (s_[0-9a-f]+)\]/.exec(noteOut.text)?.[1];
  const memToken = /\[source: (s_[0-9a-f]+)\]/.exec(memOut.text)?.[1];
  assert.ok(noteToken && memToken);
  assert.match(noteOut.text, /Info\/Apartment\.md/);

  // Non-note sourceId in memorySuggestions must be rejected.
  const bad = await session.callTool("bad_sug", "today_report", {
    items: [],
    progress: "Checked note",
    nextStep: "Email landlord",
    sourceIds: [noteToken],
    memorySuggestions: [{ text: "Prefers email for lease questions.", kind: "preference", sourceId: memToken }],
    completedSteps: 0,
    outcome: "waiting",
  });
  assert.equal(bad.isError, true);

  // Note-backed suggestion + nextStep + sourceIds succeed.
  const ok = await session.callTool("ok_sug", "today_report", {
    items: [],
    progress: "Checked Info/Apartment.md and found lease renewal terms.",
    nextStep: "Confirm renewal timeline with landlord",
    sourceIds: [noteToken],
    memorySuggestions: [{ text: "Prefers email for lease questions.", kind: "preference", sourceId: noteToken }],
    completedSteps: 1,
    outcome: "review",
  });
  assert.equal(ok.isError, false, ok.text);

  const report = takeTodayReport(chat.id)!;
  assert.equal(report.nextStep, "Confirm renewal timeline with landlord");
  assert.equal(report.sources.find(s => s.note)?.note?.path, "Info/Apartment.md");
  assert.deepEqual(report.resolvedSuggestions, [{
    text: "Prefers email for lease questions.",
    kind: "preference",
    notePath: "Info/Apartment.md",
  }]);
  session.stop();
});
