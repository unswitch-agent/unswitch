// One rule for a task's chat: only the chat's first request is the task itself.
//   the task's own request, and its retry, run under the task's permissions, and only while the task still is what it was
//   what a person types there later, and its retry, is a chat message in every respect
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test, type TestContext } from "node:test";
import "../server/alerts/runs.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { turnPrompt } from "../server/engine/prompt.ts";
import { onRunCompleted, retry, sendMessage } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { _setSandboxStatusForTest, sandboxStatus } from "../server/files/sandbox/index.ts";
import { setScheduledAccess } from "../server/schedules/connectors.ts";
import { activeRunCount, runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule, deleteSchedule, updateSchedule } from "../server/schedules/store.ts";
import { LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";
import type { FolderGrant, ScheduledTask } from "../shared/types.ts";

const uid = LOCAL_USER;
const model = { provider: "task-chat", id: "fixture", name: "Fixture model" };
const address = "https://news.example.test/today";

let step: (session: RunSession) => Promise<string | null>;
registerModelProvider({
  id: model.provider, displayName: model.name, order: -99,
  allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
  verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
    routes: [], status: "ready", models: [model] }),
  runTurn: async ({ session }) => {
    assert.ok(session instanceof RunSession);
    return { failure: await step(session) };
  },
});

beforeEach(() => {
  resetUser(uid);
  step = async () => null;
});

/** Starts a turn and waits for its end. Gives the refusal when it may not start. */
async function turn(start: () => { ok: boolean; error?: string } | object): Promise<string | undefined> {
  let off = () => {};
  const ended = new Promise<void>(resolve => { off = onRunCompleted(() => { off(); resolve(); }); });
  const result = start();
  if ("ok" in result && !result.ok) {
    off();
    return "error" in result ? result.error : "";
  }
  await ended;
}

const plan = (prompt = `Summarize ${address}`, origin?: Parameters<typeof createSchedule>[3]) =>
  createSchedule(uid, { name: "News", prompt, model, schedule: { kind: "daily", time: "09:00" } }, undefined, origin);
const runNow = async (task: ScheduledTask) => {
  await turn(() => runScheduledTaskNow(uid, task.id, { manual: true }));
  return task.lastRunChatId!;
};

function sharedFolder(t: TestContext): { grant: FolderGrant; file: string } {
  const sandbox = sandboxStatus();
  // Nothing is read or written here. The folder tools only have to be offered.
  _setSandboxStatusForTest({ level: "os", engine: process.platform === "linux" ? "linux-bwrap" : "macos-seatbelt", detail: "Fixture" });
  t.after(() => _setSandboxStatusForTest(sandbox));
  const path = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-task-chat-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = join(path, "Todo.md");
  writeFileSync(file, "- [ ] Item\n");
  const grant: FolderGrant = { id: "fld_todo", name: "Notes", path, mode: "write", writePolicy: "ask", addedAt: 1 };
  user(uid).folders = [grant];
  return { grant, file };
}

test("a later message and its retry follow chat's permissions in both directions", async t => {
  const { grant, file } = sharedFolder(t);
  const edit = { path: file, edits: [{ old_text: "Item", new_text: "Done" }] };
  const state = user(uid);
  setScheduledAccess(state, "web_fetch", false);
  const seen: object[] = [];
  step = async session => {
    const spec = session.specs.get("files_edit");
    const review = spec?.review?.(edit, { ...session.ctx, reviewedTarget: JSON.stringify({ path: file, exists: true, mode: 0o644, size: 11 }) });
    seen.push({
      edit: review?.outcome ?? "unavailable",
      web: session.specs.has("web_fetch"),
      told: (await turnPrompt(session, "")).systemPrompt.includes("# This turn is a scheduled task"),
    });
    return null;
  };
  for (const [writePolicy, scheduledPolicy, asChat, asTask] of [
    ["ask", "never", "ask", "allow"],
    ["never", "ask", "allow", "ask"],
    ["ask", "off", "ask", "refuse"],
  ] as const) {
    Object.assign(grant, { writePolicy, scheduledPolicy });
    seen.length = 0;
    const chatId = await runNow(plan());
    assert.equal(await turn(() => retry(uid, chatId)), undefined);
    assert.equal(await turn(() => sendMessage(uid, chatId, { text: "And the week before?" })), undefined);
    assert.equal(await turn(() => retry(uid, chatId)), undefined);
    const task = { edit: asTask, web: false, told: true }, chat = { edit: asChat, web: true, told: false };
    assert.deepEqual(seen, [task, task, chat, chat], `chat ${writePolicy}, schedules ${scheduledPolicy}`);
  }
});

test("a later message leaves the task's status and its place alone, and outlives the task", async () => {
  const task = plan(), chatId = await runNow(task);
  assert.equal(task.lastRunStatus, "ok");
  const places: number[] = [], allowed: boolean[] = [];
  step = async session => {
    places.push(activeRunCount(uid));
    session.specs.set("fixture_read", { name: "fixture_read", app: "web", label: "Read", description: "Fixture", parameters: {}, live: true,
      running: () => "Reading", run: async () => ({ text: "Read", summary: "Read" }) });
    allowed.push(!(await session.callTool("read", "fixture_read", {})).isError);
    return "The provider failed.";
  };
  const before = structuredClone(task);
  await turn(() => sendMessage(uid, chatId, { text: "And the week before?" }));
  await turn(() => retry(uid, chatId));
  assert.deepEqual(task, before, "the task's last run did not fail");
  assert.deepEqual(places, [0, 0]);
  deleteSchedule(uid, task.id);
  await turn(() => sendMessage(uid, chatId, { text: "And last year?" }));
  assert.deepEqual(allowed, [true, true, true]);
});

test("a phone hears of a stopped task, and of a reply to a later message", async t => {
  const heard: string[] = [];
  t.after(subscribe(uid, event => { if (event.type === "alert") heard.push(event.alert.kind); }));
  user(uid).settings.alertReplies = true;
  const failing = async () => "The provider failed.";
  step = failing;
  const chatId = await runNow(plan());
  assert.deepEqual(heard.splice(0), ["task"]);
  await turn(() => sendMessage(uid, chatId, { text: "And the week before?" }));
  assert.deepEqual(heard, [], "no task has stopped");
  step = async () => null;
  await turn(() => retry(uid, chatId));
  assert.deepEqual(heard, ["reply"]);
});

test("a retry of any run is refused, before anything changes, once the task is no longer what it was", async () => {
  const state = user(uid);
  const other = { id: "prj_other", name: "Other", description: "", tint: "sand" as const, createdAt: 1, updatedAt: 1, instructions: "", personality: {} };
  const changes: Record<string, (task: ScheduledTask) => void> = {
    // What restoring a backup does to every task (server/store/profile-restore.ts).
    "restored from a backup": task => Object.assign(task, { enabled: false, createdBy: "assistant", needsImportReview: true, approvedUrls: [], nextRunAt: null, model: null }),
    "without its project": task => Object.assign(task, { needsProjectSelection: true }),
    "in a project that was deleted": task => Object.assign(task, { projectId: "prj_gone" }),
    "moved to another project": task => Object.assign(task, { projectId: other.id }),
    "given other instructions": task => void updateSchedule(uid, task.id, { prompt: "Summarize something else" }),
    "deleted": task => void deleteSchedule(uid, task.id),
  };
  state.projects = [other];
  for (const [what, change] of Object.entries(changes)) {
    const task = plan(), older = await runNow(task), latest = await runNow(task);
    change(task);
    let started = 0;
    step = async () => { started++; return null; };
    for (const [which, chatId] of Object.entries({ older, latest })) {
      const before = structuredClone([state.schedules, state.messages[chatId], state.transcripts[chatId], state.chats]);
      assert.ok(await turn(() => retry(uid, chatId)), `${which} run of a task ${what}`);
      assert.deepEqual([state.schedules, state.messages[chatId], state.transcripts[chatId], state.chats], before, `${which} run of a task ${what}`);
      assert.equal(activeRunCount(uid), 0);
    }
    assert.equal(started, 0, what);
    // Its chat still answers, as a chat.
    assert.equal(await turn(() => sendMessage(uid, older, { text: "What did it say?" })), undefined, what);
    assert.equal(started, 1, what);
  }
});

test("a retry uses the addresses that the task may open now", async () => {
  const seen: string[][] = [];
  step = async session => { seen.push([...session["userUrls"]]); return null; };
  const task = plan(undefined, { createdBy: "assistant" });
  const older = await runNow(task);
  await runNow(task);
  await turn(() => retry(uid, older));
  Object.assign(task, { approvedUrls: [] });
  await turn(() => retry(uid, older));
  assert.deepEqual(seen, [[address], [address], [address], []]);
});
