import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { CONSENT_REGISTRY, DISCLOSURE_TRUST_OWNERS, PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { onRunCompleted, retry, stopRun } from "../server/engine/run.ts";
import { clearRuntimeLogs } from "../server/store/private.ts";
import { allPlugins } from "../server/core/plugins.ts";
import { createRuntimeApp } from "../server/app.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { computeNextRun, normalizeScheduleSpec } from "../server/schedules/cron.ts";
import { MAX_CONCURRENT_SCHEDULED_RUNS } from "../server/schedules/runner.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { DATA_DIR, LOCAL_USER, _reloadFromDiskForTest, flush, removeStateBackups, resetUser, subscribe, user } from "../server/store/db.ts";
import { rejectReplacement } from "./helpers/storage-failure.ts";

test("consent route test checks revocation against the composed production router including plugins", () => {
  registerBuiltInPlugins();
  const registered = new Set(createRuntimeApp().routes.map(r => `${r.method} ${r.path}`));
  const entries = [...Object.values(CONSENT_REGISTRY), ...Object.values(DISCLOSURE_TRUST_OWNERS)];
  assert.ok(entries.length && registered.size);
  for (const entry of entries) {
    if ("revokeEndpoints" in entry) {
      for (const [method, path] of Object.values(entry.revokeEndpoints)) {
        assert.ok(registered.has(`${method} /api${path}`), path);
      }
    } else if (entry === CONSENT_REGISTRY["plugin-read-auto"]) {
      assert.equal(entry.revokeEndpoint, "PATCH /api/plugins/:id/permissions");
      for (const id of Object.keys(PLUGIN_READ_POLICIES)) {
        assert.ok(registered.has(`PATCH /api/plugins/${id}/permissions`), id);
      }
    } else assert.ok(registered.has(entry.revokeEndpoint), entry.revokeEndpoint);
  }
});

test("cron advances on the actual timeline across both DST transitions", () => {
  const prev = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  try {
    const spec = normalizeScheduleSpec({ kind: "cron", cron: "*/5 * * * *" });
    for (const timestamp of [
      "2026-11-01T01:55:00-07:00",
      "2026-11-01T01:30:00-08:00",
      "2026-11-01T01:45:00-08:00",
      "2026-03-08T01:55:00-08:00",
    ]) {
      const from = Date.parse(timestamp);
      assert.equal(computeNextRun(spec, from), from + 300_000);
    }
    const next = computeNextRun({ kind: "cron", cron: "15 1 * * *" }, Date.parse("2026-11-01T01:45:00-07:00"));
    assert.equal(next, Date.parse("2026-11-01T01:15:00-08:00"));
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

test("restart recovers interrupted schedules once and persists the result", () => {
  resetUser(LOCAL_USER);
  const task = createSchedule(LOCAL_USER, { name: "Reminder", prompt: "Check the list", schedule: { kind: "daily" } });
  task.lastRunStatus = "running";
  task.updatedAt = 1;
  flush();
  _reloadFromDiskForTest();
  const recovered = user(LOCAL_USER).schedules[0];
  assert.equal(recovered?.lastRunStatus, "error");
  assert.ok(recovered.updatedAt > 1);
  assert.match(recovered.lastError ?? "", /interrupted/i);
  flush();
  _reloadFromDiskForTest();
  assert.deepEqual(user(LOCAL_USER).schedules[0], recovered);
});

test("failed chat deletion stays retriable and emits nothing until the state is durable", async t => {
  const state = resetUser(LOCAL_USER);
  registerBuiltInPlugins();
  const plugin = allPlugins().find(p => p.manifest.id === "fastforward");
  assert.ok(plugin?.onChatDeleted);
  const original = plugin.onChatDeleted;
  const cleanup = t.mock.fn(async () => { throw new Error("Synthetic plugin failure"); });
  plugin.onChatDeleted = cleanup;
  t.after(() => { plugin.onChatDeleted = original; });
  const res = await chatRoutes.request("/chats", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  assert.ok(res.ok);
  const chat = state.chats[0];
  assert.ok(chat);
  state.transcripts[chat.id] = [{ role: "user", content: "Fixture" }];
  flush();
  const deleted: string[] = [];
  t.after(subscribe(LOCAL_USER, ev => { if (ev.type === "chat.removed") deleted.push(ev.chatId); }));
  const remove = () => chatRoutes.request("/chats/" + chat.id, { method: "DELETE" });
  const restore = rejectReplacement(join(DATA_DIR, "state.json"));
  try {
    assert.equal((await remove()).status, 500);
    assert.deepEqual(deleted, []);
    assert.equal(cleanup.mock.callCount(), 0);
    assert.ok(state.chats.includes(chat));
    assert.equal(state.transcripts[chat.id]?.length, 1);
  } finally {
    restore();
  }
  const response = await remove();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, pluginCleanupFailed: true });
  assert.equal(cleanup.mock.callCount(), 1);
  assert.deepEqual(deleted, [chat.id]);
  _reloadFromDiskForTest();
  assert.equal(user(LOCAL_USER).chats.length, 0);
  assert.equal(user(LOCAL_USER).transcripts[chat.id], undefined);
});

test("scheduled retries reserve all slots before history changes and release them on stop", async t => {
  const state = resetUser(LOCAL_USER);
  const count = MAX_CONCURRENT_SCHEDULED_RUNS + 1;
  const ids = Array.from({ length: count }, (_, index) => {
    const name = `task-${index + 1}`;
    const task = createSchedule(LOCAL_USER, { name, prompt: "Check the list", schedule: { kind: "daily" } });
    const chatId = `chat_fixture_${index}`;
    state.chats.push({
      id: chatId, title: name, projectId: null, model: null, privateSources: [], createdAt: 1,
      updatedAt: 1, preview: "", running: false, pinned: false, waiting: null, memoryPaused: false, scheduledTaskId: task.id,
    });
    task.lastRunChatId = chatId;
    task.lastRunStatus = "error";
    state.messages[chatId] = [
      { id: "msg_fixture_001", chatId, role: "user", createdAt: 1, text: "Check the list" },
      { id: "msg_fixture_002", chatId, role: "assistant", createdAt: 2, parts: [], status: "error" },
    ];
    return chatId;
  });
  const completion = (id: string) => new Promise<void>(resolve => {
    const remove = onRunCompleted(({ chatId }) => {
      if (chatId === id) { remove(); resolve(); }
    });
    t.after(remove);
  });
  const done = ids.map(completion);
  const overflowId = ids[MAX_CONCURRENT_SCHEDULED_RUNS];
  const saved = structuredClone(state.messages[overflowId]);
  try {
    for (let i = 0; i < MAX_CONCURRENT_SCHEDULED_RUNS; i++) {
      assert.ok(retry(LOCAL_USER, ids[i]).ok);
    }
    const refused = retry(LOCAL_USER, overflowId);
    assert.ok(!refused.ok);
    assert.equal(refused.status, 409);
    assert.match(refused.error, new RegExp(`${MAX_CONCURRENT_SCHEDULED_RUNS} scheduled tasks`));
    assert.deepEqual(state.messages[overflowId], saved);
    stopRun(ids[0]);
    await done[0];
    assert.ok(retry(LOCAL_USER, overflowId).ok);
  } finally {
    for (const id of ids) stopRun(id);
  }
  await Promise.all(done);
});

test("starting over removes every unfinished and earlier copy of the state", () => {
  const copies = [".tmp-4321-0123456789ab", ".rollback.tmp-4321-0123456789ab", ".rollback", ".rollback.retired"].map(end => join(DATA_DIR, "state.enc" + end));
  const others = ["state.enc", "state.enc.tmp-notes", "my-state.enc.rollback"].map(name => join(DATA_DIR, name));
  for (const file of [...copies, ...others]) writeFileSync(file, "sealed");
  removeStateBackups();
  assert.deepEqual(copies.filter(file => existsSync(file)), []);
  assert.deepEqual(others.filter(file => existsSync(file)), others);
  for (const file of others) rmSync(file);
});

test("log cleanup reports unsafe links and continues cleaning independent rotations", () => {
  const logs = join(DATA_DIR, "logs");
  assert.equal(process.env.UNSWITCH_LOG_DIR, logs);
  mkdirSync(logs, { recursive: true });
  const original = join(logs, "other.txt");
  const rotated = join(logs, "runtime.log.1");
  writeFileSync(original, "Fixture");
  linkSync(original, join(logs, "runtime.log"));
  writeFileSync(rotated, "Fixture");
  assert.throws(() => clearRuntimeLogs(), /could not be cleared/);
  assert.equal(readFileSync(original, "utf8"), "Fixture");
  assert.throws(() => readFileSync(rotated), { code: "ENOENT" });
});
