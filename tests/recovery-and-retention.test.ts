import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import type { ScheduledTaskInput, ScheduleSpec } from "../shared/types.ts";
import { message } from "../shared/messages.ts";
import { CONSENT_REGISTRY, DISCLOSURE_TRUST_OWNERS, PLUGIN_READ_POLICIES } from "../shared/consent-registry.ts";
import { onRunCompleted, retry, stopRun } from "../server/engine/run.ts";
import { clearRuntimeLogs } from "../server/store/private.ts";
import { allPlugins } from "../server/core/plugins.ts";
import { createRuntimeApp } from "../server/app.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { scheduleRoutes } from "../server/routes/schedules.ts";
import { computeNextRun, normalizeScheduleSpec } from "../server/schedules/cron.ts";
import { MAX_CONCURRENT_SCHEDULED_RUNS, tickSchedules } from "../server/schedules/runner.ts";
import { createSchedule, updateSchedule } from "../server/schedules/store.ts";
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

function inZone(zone: string, work: () => void) {
  const prev = process.env.TZ;
  process.env.TZ = zone;
  try { work(); }
  finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

test("a time that the clock skips moves by an hour on that day only", () => inZone("America/New_York", () => {
  const next = (spec: Partial<ScheduleSpec>, from: string) =>
    new Date(computeNextRun(normalizeScheduleSpec({ time: "02:30", ...spec }), Date.parse(from))!).toISOString();
  // On Sunday 8 March 2026 the clock goes from 02:00 to 03:00. A task for 02:30 runs at 03:30 that day.
  const skipped = "2026-03-08T07:30:00.000Z";
  assert.equal(next({ kind: "daily" }, "2026-03-07T12:00:00-05:00"), skipped);
  assert.equal(next({ kind: "weekly", daysOfWeek: [0] }, "2026-03-07T12:00:00-05:00"), skipped);
  assert.equal(next({ kind: "monthly", dayOfMonth: 8 }, "2026-03-07T12:00:00-05:00"), skipped);

  const monday = "2026-03-09T06:30:00.000Z";
  assert.equal(next({ kind: "daily" }, skipped), monday);
  assert.equal(next({ kind: "weekdays" }, "2026-03-07T12:00:00-05:00"), monday);
  assert.equal(next({ kind: "weekdays" }, "2026-03-08T12:00:00-04:00"), monday);
  assert.equal(next({ kind: "weekly", daysOfWeek: [1] }, "2026-03-07T12:00:00-05:00"), monday);
  assert.equal(next({ kind: "weekly", daysOfWeek: [0] }, skipped), "2026-03-15T06:30:00.000Z");
  assert.equal(next({ kind: "cron", cron: "30 2 * * *" }, "2026-03-07T12:00:00-05:00"), monday);

  // In November the repeated hour runs once.
  assert.equal(next({ kind: "daily", time: "01:30" }, "2026-10-31T12:00:00-04:00"), "2026-11-01T05:30:00.000Z");
  assert.equal(next({ kind: "daily", time: "01:30" }, "2026-11-01T01:45:00-04:00"), "2026-11-02T06:30:00.000Z");
}));

test("a mistyped cron expression is refused, and one saved earlier keeps running", () => {
  const from = Date.parse("2026-12-01T09:00:00Z");
  for (const cron of ["/15 * * * *", "0x5 8 * * *", "1e1 8 * * *", "5.0 8 * * *", "+5 8 * * *", "0 -5 * * *", "0 8 */2.0 * *"]) {
    assert.throws(() => normalizeScheduleSpec({ kind: "cron", cron }), /Cron fields take only/, cron);
    assert.ok(computeNextRun({ kind: "cron", cron }, from), cron);
  }
  for (const cron of ["*/15 10 * * 1-5", "0 8 1,15 * *", "5/15 8-18/2 * * 7"]) assert.ok(computeNextRun(normalizeScheduleSpec({ kind: "cron", cron }), from), cron);
});

test("a date that never comes is refused in the person's language, and 29 February is not", async () => {
  resetUser(LOCAL_USER);
  const post = (cron: string) => scheduleRoutes.request("/schedules", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Fixture", prompt: "Check the list", schedule: { kind: "cron", cron } }) });
  for (const cron of ["0 8 31 2 *", "0 8 30 2 *", "0 8 30,31 2 *", "0 8 31 4,6,9,11 *"]) assert.equal((await post(cron)).status, 400, cron);
  assert.deepEqual(await (await post("0 8 31 2 *")).json(), { error: message("en", "schedule.impossibleDate") });
  user(LOCAL_USER).settings.locale = "bg";
  assert.deepEqual(await (await post("0 8 31 2 *")).json(), { error: message("bg", "schedule.impossibleDate") });
  assert.deepEqual(await (await post("/15 * * * *")).json(), { error: message("bg", "schedule.cronForm") });
  assert.equal(user(LOCAL_USER).schedules.length, 0);

  const from = new Date(2026, 11, 1).getTime();
  const next = (cron: string) => computeNextRun(normalizeScheduleSpec({ kind: "cron", cron }), from);
  assert.equal(next("0 8 29 2 *"), new Date(2028, 1, 29, 8).getTime());
  assert.equal(next("0 8 31 1,2 *"), new Date(2027, 0, 31, 8).getTime());
  // With a day of the week as well, either one is enough.
  assert.equal(next("0 8 31 2 1"), new Date(2027, 1, 1, 8).getTime());
});

test("a task saved with a date that never comes still loads, and a quiet check saves nothing", () => {
  resetUser(LOCAL_USER);
  const now = Date.now();
  const never = createSchedule(LOCAL_USER, { name: "Never", prompt: "Check the list", schedule: { kind: "cron", cron: "0 8 29 2 *" } }, now);
  Object.assign(never, { schedule: { kind: "cron", cron: "0 8 31 2 *" }, nextRunAt: null });
  createSchedule(LOCAL_USER, { name: "Hourly", prompt: "Check the list", schedule: { kind: "interval", intervalMinutes: 60 } }, now);
  flush();
  _reloadFromDiskForTest();
  const { schedules } = user(LOCAL_USER);
  assert.deepEqual(schedules.map(task => [task.name, task.enabled]), [["Hourly", true], ["Never", true]]);

  let sent = 0;
  const stop = subscribe(LOCAL_USER, event => { if (event.type === "schedules") sent++; });
  try {
    for (let i = 0; i < 4; i++) assert.equal(tickSchedules(LOCAL_USER, now + i * 15_000), 0);
    assert.equal(sent, 0);
    // A task without a time still gets one, and that is saved.
    schedules[0]!.nextRunAt = null;
    tickSchedules(LOCAL_USER, now + 60_000);
    assert.equal(schedules[0]!.nextRunAt, now + 61 * 60_000);
    assert.equal(sent, 1);
  } finally { stop(); }
});

test("an edit that leaves the timing alone does not postpone the next run", () => inZone("Europe/Lisbon", () => {
  resetUser(LOCAL_USER);
  const at = (time: string) => Date.parse(`2026-12-01T${time}:00Z`);
  const create = (schedule: ScheduleSpec) => createSchedule(LOCAL_USER, { name: "Fixture", prompt: "Check the list", schedule }, at("09:00"));
  const edit = (id: string, patch: Partial<ScheduledTaskInput>, time: string) => updateSchedule(LOCAL_USER, id, patch, at(time)).nextRunAt;

  const hourly = create({ kind: "interval", intervalMinutes: 60 });
  assert.equal(edit(hourly.id, { name: "New name" }, "09:59"), at("10:00"));
  const { name, prompt, model, projectId, schedule, enabled } = hourly;
  assert.equal(edit(hourly.id, { name, prompt, model, projectId, schedule: { ...schedule }, enabled }, "09:59"), at("10:00"), "an unchanged form");
  assert.equal(edit(hourly.id, { prompt: "Check both lists" }, "10:01"), at("10:00"), "a run that is due stays due");

  const daily = create({ kind: "daily", time: "10:00" });
  assert.equal(edit(daily.id, { name: "New name" }, "10:00"), at("10:00"));

  assert.equal(edit(hourly.id, { schedule: { kind: "interval", intervalMinutes: 30 } }, "10:01"), at("10:31"), "new timing starts now");
  assert.equal(edit(hourly.id, { enabled: false }, "10:02"), null);
  assert.equal(edit(hourly.id, { enabled: true }, "10:03"), at("10:33"), "so does a task that is turned on again");

  // A clock time follows the computer to another time zone.
  updateSchedule(LOCAL_USER, daily.id, { schedule: { kind: "daily", time: "11:00" } }, at("10:05"));
  process.env.TZ = "Europe/Madrid";
  assert.equal(edit(daily.id, { name: "Abroad" }, "09:30"), at("10:00"));
}));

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
