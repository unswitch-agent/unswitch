import { rejectReplacement } from "./helpers/storage-failure.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ApprovalPart, Chat, FolderGrant } from "../shared/types.ts";
import { registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { onRunCompleted, retry } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { effectiveFolderGrant, folderWriteOffer, patchFolder, resolveShared, usableGrants } from "../server/files/grants.ts";
import { scheduledRestrictedRoots } from "../server/files/restricted-roots.ts";
import { decideHostWrite } from "../server/files/rules.mjs";
import { _setSandboxStatusForTest, sandboxStatus } from "../server/files/sandbox/index.ts";
import { FILE_TOOLS } from "../server/files/tools.ts";
import { buildNotesTools } from "../server/notes/tools.ts";
import { folderRoutes } from "../server/routes/folders.ts";
import { runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { DATA_DIR, flush, LOCAL_USER, resetUser, subscribe, user } from "../server/store/db.ts";

const model = { provider: "sched-folder-test", id: "test", name: "Fixture" };

function registerFakeModel(runTurn: ModelProviderAdapter["runTurn"]) {
  registerModelProvider({
    id: model.provider,
    displayName: model.name,
    order: -99,
    runTurn,
    allModels: () => [model],
    modelInfo: () => model,
    completeOnce: async () => "",
    removeKey: async () => {},
    verify: async () => ({ ok: true }),
    listInfo: async () => ({
      id: model.provider,
      name: model.name,
      product: "",
      tagline: "",
      routes: [],
      status: "ready",
      models: [model],
    }),
  });
}

function nextCompletion() {
  return new Promise<void>((resolve) => {
    const off = onRunCompleted(() => {
      off();
      resolve();
    });
  });
}

async function waitForCard(session: RunSession, timeoutMs = 1500): Promise<ApprovalPart> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = (session.current.parts ?? []).find((p): p is ApprovalPart => p.type === "approval" && p.status === "pending");
    if (found) return found;
    await setImmediate();
  }
  throw new Error("Timed out waiting for approval card");
}

function makeChat(id: string, opts: Partial<Chat> = {}): Chat {
  return {
    id,
    title: "Scheduled folder test",
    createdAt: 1,
    updatedAt: 1,
    model,
    pinned: false,
    running: false,
    memoryPaused: false,
    projectId: null,
    preview: "",
    waiting: null,
    privateSources: [],
    ...opts,
  };
}

beforeEach(() => resetUser(LOCAL_USER));

test("a folder approval without a verifiable enrollment or target explains why it cannot be saved", () => {
  const path = join(tmpdir(), "fixture-folder");
  const target = join(path, "report.md");
  const id = "fld_unverified";
  const expected = { noAlways: true, oneTimeReason: "unverified-scope" };
  for (const grant of [null, {}, { id }, { path }]) assert.deepEqual(folderWriteOffer(grant, target), expected);
  assert.deepEqual(folderWriteOffer({ id, path }), expected);
  assert.equal(folderWriteOffer({ id, path }, target).folderPermission?.id, id);
});

test("manual retry immediately clears stoppedFor card and transitions task from needs-approval to running -> ok", async (t) => {
  const state = user(LOCAL_USER);
  state.settings.defaultModel = { provider: model.provider, id: model.id };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-sched-retry-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Todo.md"), "- [ ] Item\n", "utf8");
  state.folders = [{ id: "fld_retry", name: "Obsidian", path: dir, mode: "write", writePolicy: "ask", addedAt: 1 }];

  const editTool = {
    ...FILE_TOOLS.find((tool) => tool.name === "files_edit")!,
    targetIdentity: async (a: Record<string, unknown>) =>
      JSON.stringify({ path: String(a.path), exists: true, mode: 0o644, size: 12 }),
    run: async () => ({ text: "Updated Todo.md", summary: "Updated Todo.md" }),
  };
  void editTool;

  let step = 0;
  let manualSession: RunSession | undefined;
  registerFakeModel(async ({ session }) => {
    manualSession = session as RunSession;
    step++;
    if (step === 1) {
      await (session as RunSession).callTool("e1", "files_edit", { path: join(dir, "Todo.md"), edits: [{ old_text: "Item", new_text: "Done" }] });
      return { failure: null };
    }
    return { failure: null };
  });

  const task = createSchedule(LOCAL_USER, {
    name: "Update Todo",
    prompt: "Update Todo.md",
    model,
    enabled: true,
    schedule: { kind: "daily", time: "09:00" },
  });
  state.schedules = [task];

  const firstDone = nextCompletion();
  const auto = runScheduledTaskNow(LOCAL_USER, task.id, { manual: false });
  // Wait for first turn to hit approval wait or completion; simulate unattended file approval stop via runner if tool unavailable
  await firstDone;

  // Manually populate stoppedFor as recorded on automatic unattended stops if fake tool wasn't registered globally:
  const lastMsg = state.messages[auto.chat.id].at(-1)!;
  lastMsg.status = "stopped";
  lastMsg.stoppedFor = {
    title: "Update this file?",
    app: "local-files",
    kind: "write",
    reason: "This change requires your approval before it can run.",
    fields: [{ label: "File", value: "Todo.md" }],
  };
  task.lastRunStatus = "needs-approval";
  task.stoppedFor = lastMsg.stoppedFor;

  const events: string[] = [];
  const unsub = subscribe(LOCAL_USER, (ev) => {
    if (ev.type === "message.upsert" && ev.chatId === auto.chat.id && !ev.message.stoppedFor) {
      events.push("cleared-msg:" + ev.message.id);
    }
    if (ev.type === "schedules") {
      const tNow = ev.schedules.find((s) => s.id === task.id);
      if (tNow) events.push("sched:" + tNow.lastRunStatus);
    }
  });
  t.after(unsub);

  const retryDone = nextCompletion();
  const res = retry(LOCAL_USER, auto.chat.id);
  assert.deepEqual(res, { ok: true });

  // Synchronously cleared before the retried turn completes!
  assert.equal(lastMsg.stoppedFor, undefined);
  assert.equal(lastMsg.status, "done");
  assert.equal(task.lastRunStatus, "running");
  assert.equal(task.stoppedFor, undefined);
  assert.ok(events.includes("cleared-msg:" + lastMsg.id));
  assert.ok(events.includes("sched:running"));

  await retryDone;
  assert.ok(manualSession);
  assert.equal(task.lastRunStatus, "ok");
  assert.equal(task.stoppedFor, undefined);
});

test("per-folder scheduledPolicy enforces off, read, ask, never, F75 safety limits, host ceiling, routes, and rollback", async (t) => {
  const prevSandbox = sandboxStatus();
  _setSandboxStatusForTest({ level: "os", engine: "macos-seatbelt", detail: "test" });
  t.after(() => _setSandboxStatusForTest(prevSandbox));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "unswitch-sched-folder-")));
  const subOffDir = join(dir, "PrivateOff");
  const subReadDir = join(dir, "ReadOnlySched");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".obsidian"), { recursive: true });
  mkdirSync(subOffDir, { recursive: true });
  mkdirSync(subReadDir, { recursive: true });
  mkdirSync(join(dir, "ArchiveRO"), { recursive: true });
  writeFileSync(join(dir, "Todo.md"), "- [ ] Task 1\n", "utf8");
  writeFileSync(join(subOffDir, "secret.md"), "Secret\n", "utf8");
  writeFileSync(join(subReadDir, "report.md"), "Report\n", "utf8");

  const state = user(LOCAL_USER);
  state.settings.notes = { provider: "obsidian", path: dir };
  const parentGrant: FolderGrant = {
    id: "fld_obs_root",
    name: "Obsidian",
    path: dir,
    mode: "write",
    writePolicy: "ask",
    addedAt: 1,
  };
  const offSubGrant: FolderGrant = {
    id: "fld_off_sub",
    name: "PrivateOff",
    path: subOffDir,
    mode: "write",
    writePolicy: "never",
    scheduledPolicy: "off",
    addedAt: 2,
  };
  const readSubGrant: FolderGrant = {
    id: "fld_read_sub",
    name: "ReadOnlySched",
    path: subReadDir,
    mode: "write",
    writePolicy: "never",
    scheduledPolicy: "read",
    addedAt: 3,
  };
  const hostRoGrant: FolderGrant = {
    id: "fld_ro_host",
    name: "HostReadOnly",
    path: join(dir, "ArchiveRO"),
    mode: "read",
    writePolicy: "ask",
    addedAt: 4,
  };
  state.folders = [parentGrant, offSubGrant, readSubGrant, hostRoGrant];

  // 1. Validate route enforcement on PATCH /folders/:id.
  const badVal = await folderRoutes.request(`/folders/${parentGrant.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scheduledPolicy: "always" }),
  });
  assert.equal(badVal.status, 400);

  const widenReadOnly = await folderRoutes.request(`/folders/${hostRoGrant.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scheduledPolicy: "never" }),
  });
  assert.equal(widenReadOnly.status, 400);

  const offReadOnly = await folderRoutes.request(`/folders/${hostRoGrant.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scheduledPolicy: "off" }),
  });
  assert.equal(offReadOnly.status, 200);
  assert.equal(hostRoGrant.scheduledPolicy, "off");

  // 2. Grant "never" for scheduled tasks while attended remains "ask".
  const allowSched = await folderRoutes.request(`/folders/${parentGrant.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scheduledPolicy: "never" }),
  });
  assert.equal(allowSched.status, 200);
  assert.equal(parentGrant.scheduledPolicy, "never");
  assert.equal(parentGrant.writePolicy, "ask");

  // Scheduled restricted roots capture both "off" and "read" subtrees for sandbox enforcement.
  const restricted = scheduledRestrictedRoots(state, usableGrants(state, "read", { scheduled: true }));
  assert.ok(restricted.disabled.includes(realTarget(subOffDir)));
  assert.ok(restricted.disabled.includes(realTarget(hostRoGrant.path)));
  assert.ok(restricted.readOnly.includes(realTarget(subReadDir)));

  // usableGrants excludes "off" and sets "read" grants to read-only in scheduled mode only.
  const schedGrants = usableGrants(state, "read", { scheduled: true });
  assert.equal(schedGrants.some((g) => g.id === offSubGrant.id), false);
  assert.equal(schedGrants.find((g) => g.id === readSubGrant.id)?.mode, "read");
  assert.equal(usableGrants(state, "read", { scheduled: false }).some((g) => g.id === offSubGrant.id), true);

  // resolveShared respects nested "off" and "read" subtrees during scheduled runs while allowing attended chats.
  assert.throws(() => resolveShared(state, join(subOffDir, "secret.md"), "read", { scheduled: true }), /turned off for scheduled tasks/);
  assert.equal(resolveShared(state, join(subOffDir, "secret.md"), "write", { scheduled: false }).grant.mode, "write");
  assert.throws(() => resolveShared(state, join(subReadDir, "report.md"), "write", { scheduled: true }), /read-only for scheduled tasks/);
  assert.equal(resolveShared(state, join(subReadDir, "report.md"), "read", { scheduled: true }).grant.mode, "read");

  // 3. F75 comparison: scheduledPolicy "never" permits existing-file updates after externalUntrustedRead,
  //    while attended chat STILL asks (even if attended writePolicy is "never"), AND deletes/renames/scripts STILL ask/refuse!
  const fileTools = new Map(
    FILE_TOOLS.map((tool) => [
      tool.name,
      {
        ...tool,
        targetIdentity: async (a: Record<string, unknown>) =>
          JSON.stringify({ path: String(a.path), exists: true, mode: 0o644, size: 32, notesRoot: dir }),
        run: async () => ({ text: "ok", summary: "ok" }),
      },
    ]),
  );
  const noteTools = new Map(
    buildNotesTools(LOCAL_USER).map((tool) => [
      tool.name,
      {
        ...tool,
        targetIdentity: async (a: Record<string, unknown>) =>
          JSON.stringify({ path: join(dir, String(a.path)), kind: "file", exists: true, mode: 0o644, size: 32, notesRoot: dir }),
        run: async () => ({ text: "ok", summary: "ok" }),
      },
    ]),
  );

  const schedEditRev = fileTools.get("files_edit")!.review!(
    { path: join(dir, "Todo.md"), edits: [{ old_text: "Task 1", new_text: "Updated" }] },
    {
      userId: LOCAL_USER,
      chatId: "c_sched",
      chatTitle: "Scheduled",
      projectId: null,
      memoryAllowed: true,
      scheduled: true,
      privateDataRead: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), exists: true, mode: 0o644, size: 32, notesRoot: dir }),
    },
  );
  assert.equal(schedEditRev.outcome, "allow", "scheduledPolicy: never must permit scheduled files_edit after reading email/calendar");

  const schedNoteRev = noteTools.get("notes_write")!.review!(
    { path: "Todo.md", content: "- [x] Done", mode: "replace" },
    {
      userId: LOCAL_USER,
      chatId: "c_sched",
      chatTitle: "Scheduled",
      projectId: null,
      memoryAllowed: true,
      scheduled: true,
      privateDataRead: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), kind: "file", exists: true, mode: 0o644, size: 32, notesRoot: dir }),
    },
  );
  assert.equal(schedNoteRev.outcome, "allow", "scheduledPolicy: never must permit scheduled Obsidian notes_write on existing note");

  // Attended chat keeps its independent "ask" setting!
  const attendedRev = fileTools.get("files_edit")!.review!(
    { path: join(dir, "Todo.md"), edits: [{ old_text: "Task 1", new_text: "Updated" }] },
    {
      userId: LOCAL_USER,
      chatId: "c_chat",
      chatTitle: "Chat",
      projectId: null,
      memoryAllowed: true,
      scheduled: false,
      privateDataRead: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), exists: true, mode: 0o644, size: 32, notesRoot: dir }),
    },
  );
  assert.equal(attendedRev.outcome, "ask");

  // Deletes, renames, scripts, and active DataviewJS payloads stay strictly protected even under scheduledPolicy: "never"!
  const schedDelete = noteTools.get("notes_delete")!.review!(
    { path: "Todo.md" },
    {
      userId: LOCAL_USER,
      chatId: "c_sched",
      chatTitle: "Scheduled",
      projectId: null,
      memoryAllowed: true,
      scheduled: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), kind: "file", exists: true, mode: 0o644, size: 32 }),
    },
  );
  assert.equal(schedDelete.outcome, "ask", "notes_delete must still require approval after externalUntrustedRead");

  const schedRename = decideHostWrite({
    path: join(dir, "Moved.md"),
    sourcePath: join(dir, "Todo.md"),
    grant: effectiveFolderGrant(parentGrant, true)!,
    operation: "rename",
    notesRoot: dir,
    externalUntrustedRead: true,
    existingTarget: true,
  });
  assert.equal(schedRename.outcome, "ask", "rename must still require approval after externalUntrustedRead");

  const schedScript = noteTools.get("notes_write")!.review!(
    { path: "AGENTS.md", content: "hi" },
    {
      userId: LOCAL_USER,
      chatId: "c_sched",
      chatTitle: "Scheduled",
      projectId: null,
      memoryAllowed: true,
      scheduled: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "AGENTS.md"), kind: "missing", exists: false, mode: 0, size: 0 }),
    },
  );
  assert.equal(schedScript.outcome, "refuse");

  const schedDataview = noteTools.get("notes_write")!.review!(
    { path: "Todo.md", content: "```dataviewjs\nalert(1)\n```" },
    {
      userId: LOCAL_USER,
      chatId: "c_sched",
      chatTitle: "Scheduled",
      projectId: null,
      memoryAllowed: true,
      scheduled: true,
      externalUntrustedRead: true,
      reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), kind: "file", exists: true, mode: 0o644, size: 32 }),
    },
  );
  assert.equal(schedDataview.outcome, "refuse");

  // 4. Reverse case: attended is "never" while scheduledPolicy is "ask" -> scheduled asks, attended allows cleanly!
  patchFolder(LOCAL_USER, parentGrant.id, { writePolicy: "never", scheduledPolicy: "ask" });
  assert.equal(
    noteTools.get("notes_write")!.review!(
      { path: "Todo.md", content: "Updated", mode: "replace" },
      {
        userId: LOCAL_USER,
        chatId: "c_sched",
        chatTitle: "Scheduled",
        projectId: null,
        memoryAllowed: true,
        scheduled: true,
        externalUntrustedRead: false,
        reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), kind: "file", exists: true, mode: 0o644, size: 32 }),
      },
    ).outcome,
    "ask",
  );
  assert.equal(
    noteTools.get("notes_write")!.review!(
      { path: "Todo.md", content: "Updated", mode: "replace" },
      {
        userId: LOCAL_USER,
        chatId: "c_chat",
        chatTitle: "Chat",
        projectId: null,
        memoryAllowed: true,
        scheduled: false,
        externalUntrustedRead: false,
        reviewedTarget: JSON.stringify({ path: join(dir, "Todo.md"), kind: "file", exists: true, mode: 0o644, size: 32 }),
      },
    ).outcome,
    "allow",
  );

  // 5. Downgrading host mode read-only clears write-only scheduledPolicy ("never"/"ask") while keeping "off".
  patchFolder(LOCAL_USER, parentGrant.id, { mode: "read" });
  assert.equal(parentGrant.scheduledPolicy, undefined);
  assert.equal(offSubGrant.scheduledPolicy, "off");
  patchFolder(LOCAL_USER, offSubGrant.id, { mode: "read" });
  assert.equal(offSubGrant.scheduledPolicy, "off");

  // Reset parentGrant back to write + ask, and test failed-save rollback semantics!
  patchFolder(LOCAL_USER, parentGrant.id, { mode: "write", writePolicy: "ask", scheduledPolicy: "off" });
  const restoreFail = rejectReplacement(join(DATA_DIR, "state.json"));
  try {
    assert.throws(() => patchFolder(LOCAL_USER, parentGrant.id, { scheduledPolicy: "never" }), /could not be saved/);
    assert.equal(parentGrant.scheduledPolicy, "off", "failed widening must roll back to off");
  } finally {
    restoreFail();
  }

  patchFolder(LOCAL_USER, parentGrant.id, { scheduledPolicy: "never" });
  const restoreTightenFail = rejectReplacement(join(DATA_DIR, "state.json"));
  try {
    assert.throws(() => patchFolder(LOCAL_USER, parentGrant.id, { scheduledPolicy: "ask" }), /could not be saved/);
    assert.equal(parentGrant.scheduledPolicy, "ask", "failed tightening must retain stricter ask policy in memory");
  } finally {
    restoreTightenFail();
  }

  // 6. Restart persistence check.
  patchFolder(LOCAL_USER, parentGrant.id, { scheduledPolicy: "never" });
  flush();
  const persisted = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        'import { user } from "./server/store/db.ts"; console.log(JSON.stringify(user().folders.find(f => f.id === "fld_obs_root")))',
      ],
      { env: process.env, encoding: "utf8" },
    ),
  ) as FolderGrant;
  assert.equal(persisted.scheduledPolicy, "never");

  // 7. Manual RunSession checkbox ("always: true") sets folderScopeScheduled and persists scheduledPolicy: "never"
  //    WITHOUT touching attended writePolicy!
  patchFolder(LOCAL_USER, parentGrant.id, { writePolicy: "ask", scheduledPolicy: "ask" });
  const manualChat = makeChat("chat_manual_sched", { scheduledTaskId: "sched_obs", untrustedContentRead: true });
  state.chats.push(manualChat);
  const session = new RunSession(LOCAL_USER, manualChat, model, [...fileTools.values()]);
  session.begin();
  try {
    const call = session.callTool("c1", "files_edit", {
      path: join(dir, "Todo.md"),
      edits: [{ old_text: "Task 1", new_text: "Updated" }],
    });
    const card = await waitForCard(session);
    assert.equal(card.folderScope, dir);
    assert.equal(card.folderScopeScheduled, true);
    assert.equal(card.canAlways, true);
    assert.equal(session.decide({ partId: card.id, decision: "approve", always: true, via: "click" }), true);
    assert.equal((await call).isError, false);
    assert.equal(parentGrant.scheduledPolicy, "never");
    assert.equal(parentGrant.writePolicy, "ask", "attended writePolicy must remain unchanged when approving scheduled checkbox");

    // Revoking back to "ask" via route immediately re-enables prompts on next scheduled call.
    const revRes = await folderRoutes.request(`/folders/${parentGrant.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scheduledPolicy: "ask" }),
    });
    assert.equal(revRes.status, 200);
    const nextCall = session.callTool("c2", "files_edit", {
      path: join(dir, "Todo.md"),
      edits: [{ old_text: "Updated", new_text: "Updated 2" }],
    });
    const nextCard = await waitForCard(session);
    assert.equal(session.decide({ partId: nextCard.id, decision: "deny", via: "click" }), true);
    assert.equal((await nextCall).isError, true);
  } finally {
    session.stop();
  }
});

function realTarget(target: string): string {
  return realpathSync(target);
}
