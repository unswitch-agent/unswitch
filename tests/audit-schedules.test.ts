import { deferred } from "./helpers/deferred.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ApprovalPart, Chat } from "../shared/types.ts";
import { SCHEDULE_DEFAULTS } from "../shared/scheduled-connectors.ts";
import { composioSpecs } from "../server/connectors/composio/index.ts";
import { registerModelProvider, type ModelProviderAdapter } from "../server/core/providers.ts";
import { registerToolProvider, type ToolSpec } from "../server/core/tools.ts";
import { decide, isRunning, onRunCompleted, sendMessage, stopRun } from "../server/engine/run.ts";
import { RunSession } from "../server/engine/session.ts";
import { settingsRoutes } from "../server/routes/settings.ts";
import { canScheduleTool } from "../server/schedules/connectors.ts";
import { activeRunCount, runScheduledTaskNow } from "../server/schedules/runner.ts";
import { createSchedule } from "../server/schedules/store.ts";
import { buildScheduleTools } from "../server/schedules/tools.ts";
import { LOCAL_USER, resetUser, user } from "../server/store/db.ts";
import { _setWritePrivateHooksForTest } from "../server/store/private.ts";
import { setSealingKey } from "../server/store/sealed.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import { WEB_REQUEST } from "../server/tools/web.ts";

const model = { provider: "audit-local", id: "test", name: "Fixture" };
const chat = (): Chat => ({ id: "audit", title: "Test", createdAt: 0, updatedAt: 0, model: null,
  pinned: false, running: false, memoryPaused: false, projectId: null, preview: "", waiting: null, privateSources: [] });
const setting = (id: string, enabled: boolean) => settingsRoutes.request("/settings/scheduled-connectors", {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, enabled }),
});
const spec: ToolSpec = { name: "audit_send", app: "notes", label: "Save note", description: "Fixture", parameters: {},
  running: () => "Save note", review: () => ({ outcome: "ask", request: { kind: "write", app: "notes", title: "Save Tuesday note",
    noAlways: true, oneTimeReason: "sensitive-file-write",
    fields: [{ label: "Notebook", value: "Private notebook" }], account: "Fixture account" } }), run: () => ({ text: "Saved", summary: "Saved" }) };
function fakeModel(runTurn: ModelProviderAdapter["runTurn"]) {
  const provider: ModelProviderAdapter = {
    id: model.provider, displayName: model.name, order: -99, runTurn,
    allModels: () => [model], modelInfo: () => model, completeOnce: async () => "", removeKey: async () => {},
    verify: async () => ({ ok: true }), listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "",
      routes: [], status: "ready", models: [model] }),
  };
  registerModelProvider(provider);
  return provider;
}
function completion() {
  return new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
}
beforeEach(() => resetUser(LOCAL_USER));

test("R4 stops the whole automatic run on the first ask, preserves approved addresses, and permits attended Run now", { timeout: 5000 }, async () => {
  const state = user(LOCAL_USER);
  let saved = 0;
  registerToolProvider({ id: "audit", tools: () => [{ ...spec, run: () => { saved++; return { text: "Saved", summary: "Saved" }; } }] });
  const addresses = ["https://news.example/read", "https://docs.example/report?q=public"];
  const taskPrompt = "Read " + addresses.join(" and ");
  const source = new RunSession(LOCAL_USER, chat(), model, buildScheduleTools(LOCAL_USER));
  source.recordPromptSource("notes");
  const create = source.callTool("create", "schedules_create", { name: "Daily notes", prompt: taskPrompt, kind: "daily", time: "09:00" });
  await setImmediate();
  const card = source.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
  assert.deepEqual(card.fields.filter(f => f.label === "Address in task instructions").map(f => f.value), addresses);
  assert.ok(card.fields.some(f => f.value.includes("private data")));
  assert.equal(card.body, taskPrompt);
  assert.ok(source.decide({ partId: card.id, decision: "approve" }));
  assert.equal((await create).isError, false);
  const task = state.schedules[0];
  assert.equal(task.createdBy, "assistant");
  assert.deepEqual(task.approvedUrls, addresses);
  let live: RunSession | undefined;
  fakeModel(async ({ session }) => {
    live = session as RunSession;
    assert.deepEqual(live.ctx.userPromptUrls, addresses);
    assert.equal(live.ctx.userRequestText, "");
    assert.equal(live.ctx.privateDataRead, true);
    assert.equal(Object.hasOwn(live.ctx, "unattended"), false);
    const result = await live.callTool("save", spec.name, {});
    if (result.isError) assert.equal((await live.callTool("later", spec.name, {})).isError, true);
    return { failure: null };
  });
  const automaticFinished = completion();
  const automatic = runScheduledTaskNow(LOCAL_USER, task.id);
  assert.equal(isRunning(automatic.chat.id), true);
  await automaticFinished;
  assert.equal(task.lastRunStatus, "needs-approval");
  assert.deepEqual(task.stoppedFor, {
    title: "Save Tuesday note",
    app: "notes",
    account: "Fixture account",
    kind: "write",
    reason: "This change requires your approval before it can run.",
    oneTimeReason: "sensitive-file-write",
    fields: [{ label: "Notebook", value: "Private notebook" }],
  });
  assert.equal(saved, 0);
  assert.ok(automatic.chat.preview.includes("Save Tuesday note"));
  assert.equal(automatic.chat.waiting, null);
  assert.equal(live!.current.parts?.some(p => p.type === "approval"), false);

  const manualFinished = completion();
  const manual = runScheduledTaskNow(LOCAL_USER, task.id, { manual: true });
  for (let i = 0; i < 200 && !manual.chat.waiting; i++) await setImmediate();
  assert.equal(manual.chat.waiting, "approval");
  const waiting = live!.current.parts!.find(p => p.type === "approval")!;
  assert.ok(decide(manual.chat.id, { partId: waiting.id, decision: "approve" }));
  await manualFinished;
  assert.equal(saved, 1);
  assert.equal(task.lastRunStatus, "ok");
  assert.equal(task.stoppedFor, undefined);
  assert.deepEqual(state.messages[manual.chat.id][0].scheduleApprovedUrls, addresses);
});

test("a disk that refuses the start of a run does not leave the task running", { timeout: 5000 }, async t => {
  const state = user(LOCAL_USER);
  state.settings.defaultModel = model;
  fakeModel(async () => ({ failure: null }));
  const task = createSchedule(LOCAL_USER, { name: "Water", prompt: "Water the plants", schedule: { kind: "daily", time: "09:00" } });
  // With a key each change is saved at once, as in the app.
  setSealingKey(randomBytes(32));
  t.after(() => {
    _setWritePrivateHooksForTest(null);
    setSealingKey(null);
  });
  t.mock.method(console, "error", () => undefined);
  for (const manual of [true, false]) {
    let refused = 0;
    _setWritePrivateHooksForTest({ onFileFsync() { if (!refused++) throw new Error("disk full"); } });
    const finished = completion();
    runScheduledTaskNow(LOCAL_USER, task.id, { manual });
    await finished;
    assert.ok(refused > 1, "the change was refused, and saved later");
    assert.equal(task.lastRunStatus, "ok");
    assert.equal(activeRunCount(LOCAL_USER), 0);
  }
});

test("R5 gates scheduled tools at discovery and dispatch, including every account in a mixed batch", async () => {
  const state = user(LOCAL_USER), c = { ...chat(), scheduledTaskId: "daily" };
  const names = async () => (await toolsFor(LOCAL_USER, c)).map(t => t.name);
  assert.ok((await names()).includes("web_fetch"));
  assert.ok(!(await names()).includes("web_request"));
  assert.ok(!(await names()).includes("schedules_create"));
  assert.equal((await setting("web_fetch", false)).status, 200);
  assert.ok(!(await names()).includes("web_fetch"));
  assert.equal((await setting("schedules", true)).status, 200);
  assert.ok((await names()).includes("schedules_create"));
  assert.equal((await setting("desktop", true)).status, 400);
  assert.equal((await setting("unregistered", true)).status, 400);
  assert.equal((await setting("web_request", true)).status, 200);
  const session = new RunSession(LOCAL_USER, c, model, [{ ...WEB_REQUEST, brokeredHttp: false,
    run: () => { throw new Error("Scheduled request unexpectedly reached the transport."); } }]);
  const url = "https://fixture.example/upload";
  const review = WEB_REQUEST.review!({ method: "POST", url, bodyBase64: "AAE=" }, session.ctx);
  assert.ok(review.outcome === "ask" && review.request.fields.some(f => f.label === "Binary body" && f.value === "2 bytes"));
  const args = { url, method: "GET" };
  const gate = session.gate("call", "web_request", args);
  await setImmediate();
  const approval = session.current.parts!.find(p => p.type === "approval")!;
  session.decide({ partId: approval.id, decision: "approve" });
  assert.equal(await gate, null);
  assert.equal((await setting("web_request", false)).status, 200);
  assert.match((await session.execute("call", "web_request", args)).text, /off for scheduled/);

  const batch = composioSpecs(LOCAL_USER, [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object" } }]).find(s => s.name === "COMPOSIO_MULTI_EXECUTE_TOOL")!;
  const mixed = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, { tool_slug: "SLACK_LIST_CHANNELS", arguments: {} }] };
  assert.ok(canScheduleTool(state, batch, mixed));
  await setting("slack", false);
  assert.equal(canScheduleTool(state, batch, mixed), false);
  assert.equal(canScheduleTool(state, batch, { tools: [mixed.tools[0]] }), true);
  assert.ok(SCHEDULE_DEFAULTS.run_code && !SCHEDULE_DEFAULTS.garmin && !SCHEDULE_DEFAULTS.oura);
  for (const t of await toolsFor(LOCAL_USER, chat())) {
    assert.ok(Object.hasOwn(SCHEDULE_DEFAULTS, t.scheduledConnector ?? t.app ?? t.pluginId ?? ""), t.name);
  }
  state.settings.scheduledConnectors = { desktop: true };
  assert.equal(canScheduleTool(state, { ...spec, app: "desktop", scheduledConnector: "notes" }), false);
  assert.equal(canScheduleTool(state, { ...spec, pluginId: "fastforward" }), false);
});

test("reserves a chat during provider discovery and releases it on cancellation", async () => {
  const state = user(LOCAL_USER), c = chat();
  state.chats.push(c);
  state.settings.defaultModel = null;
  let release!: () => void;
  const p = fakeModel(async () => { throw new Error("Cancelled before model dispatch"); });
  const info = await p.listInfo();
  p.listInfo = async () => { await new Promise<void>(resolve => { release = resolve; }); return info; };
  const finished = completion();
  assert.deepEqual(sendMessage(LOCAL_USER, c.id, { text: "Hello" }), { ok: true });
  assert.equal(isRunning(c.id), true);
  assert.equal(sendMessage(LOCAL_USER, c.id, { text: "Second" }).ok, false);
  assert.equal(stopRun(c.id), true);
  release();
  await finished;
  assert.equal(isRunning(c.id), false);
  assert.equal(state.messages[c.id].filter(m => m.role === "assistant").length, 1);
});

test("scheduled and interactive tools receive identical review context, including private input", async () => {
  const state = user(LOCAL_USER);
  const specs = await toolsFor(LOCAL_USER, chat());
  const live = new RunSession(LOCAL_USER, chat(), model, specs, { requestText: "Read https://example.test/" });
  const auto = new RunSession(LOCAL_USER, { ...chat(), scheduledTaskId: "audit" }, model, specs, { requestText: "Read https://example.test/", unattended: true });
  live.recordPromptSource("notes");
  auto.recordPromptSource("notes");
  const args = { query: "fixture", url: "https://fixture.example/", kind: "daily", time: "09:00", name: "Fixture", prompt: "Read notes" };
  for (const tool of specs) {
    const review = tool.review;
    if (!review) continue;
    const outcome = (session: RunSession) => {
      try { return review(args, session.ctx); } catch (e) { return String(e); }
    };
    assert.deepEqual(outcome(auto), outcome(live), tool.name);
  }
  assert.equal(auto.ctx.memoryAllowed, state.settings.memoryEnabled);
  auto.chat.memoryPaused = true;
  assert.equal(auto.ctx.memoryAllowed, false);
  auto.chat.memoryPaused = false;
  await setting("memory", false);
  assert.equal(auto.ctx.memoryAllowed, false);
  assert.ok(!(await toolsFor(LOCAL_USER, auto.chat)).some(t => t.memory));
});

test("health data marks a chat as containing outside material before it can affect later operations", async () => {
  for (const app of ["garmin", "oura"] as const) {
    const tool: ToolSpec = { ...spec, app, name: app + "_summary", live: true, readsUntrustedExternal: true, review: undefined };
    const session = new RunSession(LOCAL_USER, chat(), model, [tool]);
    assert.equal((await session.callTool("read", tool.name, {})).isError, false);
    assert.equal(session.chat.untrustedContentRead, true);
  }
});

test("after restart an assistant schedule retains copied identifiers and incomplete evidence even after its source chat is deleted", async () => {
  const { execFileSync } = await import("node:child_process");
  const { flush, DATA_DIR } = await import("../server/store/db.ts");
  const { deleteSchedule } = await import("../server/schedules/store.ts");
  const state = user(LOCAL_USER);
  state.settings.defaultModel = { provider: "schedule-recording", id: "test" };
  state.settings.modelDisclosure = { tools: "allow", files: "allow", memory: "allow", sensitive: "ask" };
  const c = { ...chat(), id: "source" };
  state.chats.push(c);
  const source = new RunSession(LOCAL_USER, c, model, buildScheduleTools(LOCAL_USER));
  source.recordPromptSource("gmail:work", true, "First booking TR66257 and second booking TR94456");
  const createWith = async (session: RunSession, name: string, prompt: string) => {
    const pending = session.callTool(name, "schedules_create", { name, prompt, kind: "daily", time: "09:00" });
    await setImmediate();
    const card = session.current.parts!.find(p => p.type === "approval" && p.status === "pending");
    assert.ok(card && session.decide({ partId: card.id, decision: "approve" }));
    assert.equal((await pending).isError, false);
    return state.schedules[0];
  };
  const create = (name: string, prompt: string) => createWith(source, name, prompt);
  const cleanChat = { ...chat(), id: "clean-source", privateSources: [] };
  state.chats.push(cleanChat);
  const cleanSession = new RunSession(LOCAL_USER, cleanChat, model, buildScheduleTools(LOCAL_USER));
  await createWith(cleanSession, "Clean", "Find the library hours");
  cleanSession.stop();
  const copied = await create("Copied", "Find TR66257");
  assert.deepEqual(state.scheduleEvidence?.[copied.id]?.tokens, ["TR66257"]);
  assert.deepEqual(state.scheduleEvidence?.[copied.id]?.sources, ["gmail:work"]);
  assert.equal(JSON.stringify(copied).includes("TR94456"), false);
  await create("Encoded", "Find " + Buffer.from("TR66257").toString("hex"));
  await create("Connector TR66257", "Look up the reference in the task name");
  const legacy = await create("Legacy", "Unknown original evidence");
  delete state.scheduleEvidence![legacy.id];
  state.chats.push({ ...chat(), id: "legacy-run", scheduledTaskId: legacy.id });
  source.recordPromptSource("notes", false, undefined, true);
  await create("Incomplete", "Look up the time");
  const removed = await create("Removed", "Look up a bus");
  assert.ok(deleteSchedule(LOCAL_USER, removed.id));
  assert.equal(state.scheduleEvidence![removed.id], undefined);
  source.stop();
  state.chats = state.chats.filter(chat => chat !== c && chat !== cleanChat);
  delete state.disclosureEvidence![c.id];
  delete state.disclosureEvidence![cleanChat.id];
  delete state.messages[c.id];
  delete state.messages[cleanChat.id];
  flush();
  execFileSync(process.execPath, ["--import", "tsx", "tests/helpers/resume-schedules.ts"], {
    env: { ...process.env, UNSWITCH_DATA_DIR: DATA_DIR }, timeout: 15_000,
  });
});

test("a schedule card names its project and a rejected compound edit preserves the next dispatch and persisted settings", async t => {
  const { projectRoutes } = await import("../server/routes/projects.ts");
  const { scheduleRoutes } = await import("../server/routes/schedules.ts");
  const { subscribe, flush, DATA_DIR } = await import("../server/store/db.ts");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const body = (method: string, data: unknown) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const state = user(LOCAL_USER);
  const project = await (await projectRoutes.request("/projects", body("POST", { name: "Garden Club" }))).json();
  const source = { ...chat(), projectId: project.id };
  state.chats.push(source);
  const run = new RunSession(LOCAL_USER, source, model, buildScheduleTools(LOCAL_USER));
  t.after(() => run.stop());
  const request = run.callTool("create", "schedules_create", { name: "Garden", prompt: "Water the plants", kind: "daily", time: "08:00" });
  await setImmediate();
  const card = run.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
  assert.ok(card.fields.some(f => f.label === "Project" && f.value === project.name));
  assert.ok(run.decide({ partId: card.id, decision: "approve", via: "voice" }));
  assert.equal((await request).isError, false);
  const task = state.schedules[0], original = structuredClone(task);
  assert.equal(task.projectId, project.id);
  const delivered: unknown[] = [];
  fakeModel(async ({ session }, mode) => { delivered.push([(session as RunSession).chat.projectId, mode.type === "prompt" ? mode.content : undefined]); return { failure: null }; });
  state.settings.defaultModel = { provider: model.provider, id: model.id };
  const previous = structuredClone(state.settings);
  const events: string[] = [];
  const off = subscribe(LOCAL_USER, event => events.push(event.type));
  for (const invalid of [{ model: { provider: "missing", id: "invalid" } }, { projectId: "missing" }, { schedule: { kind: "cron", cron: "invalid" } }]) {
    const res = await scheduleRoutes.request("/schedules/" + task.id, body("PATCH", { prompt: "Different instructions", name: "Changed", ...invalid }));
    assert.equal(res.status, 400);
    assert.deepEqual(task, original);
  }
  assert.equal((await settingsRoutes.request("/settings", body("PATCH", { defaultModel: null, profileName: "Changed", defaultThinkingEffort: "invalid" }))).status, 400);
  assert.deepEqual(state.settings, previous);
  off();
  assert.deepEqual(events, []);
  flush();
  const disk = JSON.parse(readFileSync(join(DATA_DIR, "state.json"), "utf8")).users[LOCAL_USER];
  assert.deepEqual(disk.schedules[0], JSON.parse(JSON.stringify(original)));
  assert.deepEqual(disk.settings, JSON.parse(JSON.stringify(previous)));
  const done = completion();
  runScheduledTaskNow(LOCAL_USER, task.id);
  await done;
  assert.deepEqual(delivered, [[project.id, "Water the plants"]]);
});

test("history excerpts and schedule lists preserve the exact source evidence through the next model decision", async t => {
  const { TOOLS } = await import("../server/tools/index.ts");
  const { createSchedule } = await import("../server/schedules/store.ts");
  const state = user(LOCAL_USER);
  state.settings.memoryEnabled = true;
  state.settings.modelDisclosure = { memory: "allow", tools: "allow", files: "allow", sensitive: "ask" };
  const sources = ["garden", "plants"].map(id => ({ ...chat(), id, title: id + " archive" }));
  state.chats.push(...sources);
  const token = "TR66257", encoded = Buffer.from(token).toString("base64");
  for (const source of sources) {
    state.messages[source.id] = [{ id: "m", chatId: source.id, role: "user", createdAt: 1, text: source.id + " archive " + encoded, status: "done" }];
    (state.disclosureEvidence ??= {})[source.id] = { tokens: [[token, "gmail:work"]], results: [], overflow: false, incomplete: false };
  }
  const schedule = createSchedule(LOCAL_USER, { name: "Garden task", prompt: "Read " + encoded, schedule: { kind: "daily", time: "09:00" } },
    Date.now(), { createdBy: "assistant", privateContext: true, chatId: sources[0].id });
  createSchedule(LOCAL_USER, { name: "Clean", prompt: "Water plants", schedule: { kind: "daily", time: "09:00" } });
  for (const incomplete of [false, true]) {
    state.disclosureEvidence![sources[0].id].overflow = incomplete;
    state.scheduleEvidence![schedule.id].incomplete = incomplete;
    for (const [name, args] of [["search_chats", { query: "archive" }], ["search_chats", { chat_id: "garden" }], ["schedules_list", {}]] as const) {
      const current = { ...chat(), id: "recipient" };
      const run = new RunSession(LOCAL_USER, current, model, [...TOOLS, ...buildScheduleTools(LOCAL_USER)]);
      t.after(() => run.stop());
      const result = await run.callTool("read", name, args);
      assert.equal(result.isError, false, result.text);
      assert.ok(result.text.includes(encoded));
      assert.ok(run.trackedPrivateTokens.includes(token));
      assert.equal(Boolean(state.disclosureEvidence![current.id].incomplete), incomplete);

      state.settings.modelDisclosure!.sensitive = "ask";
      const decision = run.reviewModelDisclosure({ prompt: incomplete ? "Public library hours" : token });
      await setImmediate();
      const card = run.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
      assert.equal(card.canAlways, true);
      assert.equal(card.modelDisclosureSensitive, true);
      run.decide({ partId: card.id, decision: "deny", via: "click" });
      assert.ok(await decision);

      state.settings.modelDisclosure!.sensitive = "trust";
      assert.equal(await run.reviewModelDisclosure({ prompt: token }), null);
      assert.equal(run.current.parts!.filter(part => part.type === "approval").length, 1);
      delete state.disclosureEvidence!.recipient;
      delete state.messages.recipient;
    }
  }
});

for (const opaque of [false, true]) test(opaque
  ? "opaque cloud recording needs one-time review after an incomplete history read even when trusted"
  : "cloud recording offers Always trust for inspectable text after an incomplete history read", async t => {
  const { TOOLS } = await import("../server/tools/index.ts");
  const { podcastPlugin } = await import("../plugins/podcast/server.ts");
  const { pluginContextFor } = await import("../server/core/plugins.ts");
  const { registerBuiltInPlugins } = await import("../plugins/index.ts");
  registerBuiltInPlugins();
  const state = user(LOCAL_USER);
  state.enabledExtensions.podcast = true;
  state.pluginSettings.podcast = { quality: "hyper", disclosurePolicy: "ask" };
  const earlier = { ...chat(), id: "earlier", title: "Orchard" };
  state.chats.push(earlier);
  state.messages[earlier.id] = [{ id: "m", chatId: earlier.id, role: "user", createdAt: 1, text: "Check the garden.", status: "done" }];
  (state.disclosureEvidence ??= {})[earlier.id] = { tokens: [], results: [], incomplete: true, overflow: false };
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const broker = startTestBroker();
  t.after(() => broker.close());
  await broker.vault.writeSecret("elevenlabs", "fixture-key");
  let sends = 0;
  const original = podcastPlugin.tools!(pluginContextFor(LOCAL_USER, "podcast"))[0]!;
  const podcast: ToolSpec = { ...original, pluginId: "podcast",
    outboundDisclosure(args, ctx) {
      const effect = original.outboundDisclosure!(args, ctx);
      return opaque && effect ? { ...effect, opaque: true } : effect;
    },
    run: () => { sends++; return { text: "recorded", summary: "recorded" }; } };
  const run = new RunSession(LOCAL_USER, chat(), model, [...TOOLS, podcast]);
  t.after(() => run.stop());
  assert.equal((await run.callTool("past", "search_chats", { chat_id: earlier.id })).isError, false);
  const args = { title: "Garden", turns: [{ speaker: "Alex", text: "Water the plants." }, { speaker: "Sam", text: "I will." }] };
  const deniedEpisode = run.callTool("record-ask", "create_podcast", args);
  await setImmediate();
  const card = run.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
  assert.equal(card.canAlways, !opaque);
  assert.deepEqual(card.disclosureTrustTarget, opaque ? undefined : { kind: "plugin", pluginId: "podcast", label: "ElevenLabs" });
  assert.equal(sends, 0);
  run.decide({ partId: card.id, decision: "deny", via: "click" });
  assert.equal((await deniedEpisode).isError, true);
  assert.equal(sends, 0);

  const { podcastVoice } = await import("../plugins/podcast/settings.ts");
  await podcastVoice.setDisclosure(pluginContextFor(LOCAL_USER, "podcast"), "trust");
  const pending = run.callTool("record-trust", "create_podcast", args);
  if (!opaque) {
    assert.equal((await pending).isError, false);
    assert.equal(sends, 1);
    return;
  }
  await setImmediate();
  const fresh = run.current.parts!.findLast((p): p is ApprovalPart => p.type === "approval")!;
  assert.equal(fresh.canAlways, false);
  run.decide({ partId: fresh.id, decision: "deny", via: "click" });
  assert.equal((await pending).isError, true);
  assert.equal(sends, 0);
});

test("moving a live chat stops the original run, expires its open schedule card and releases the chat", { timeout: 6000 }, async () => {
  const { chatRoutes } = await import("../server/routes/chats.ts");
  const state = user(LOCAL_USER);
  state.projects.push({ id: "garden", name: "Garden Club", description: "", instructions: "", tint: "sage", personality: null, createdAt: 1, updatedAt: 1 });
  const source = { ...chat(), projectId: "garden", model };
  state.chats.push(source);
  const { deferred } = await import("./helpers/deferred.ts");
  const started = deferred<RunSession>();
  let executed = false;
  fakeModel(async ({ session }) => {
    const run = session as RunSession;
    for (const tool of buildScheduleTools(LOCAL_USER)) run.specs.set(tool.name, tool);
    started.resolve(run);
    const result = await run.callTool("task", "schedules_create", { kind: "daily", name: "Garden", prompt: "Water plants", time: "09:00" });
    executed = !result.isError;
    return { failure: null };
  });
  const complete = completion();
  assert.ok(sendMessage(LOCAL_USER, source.id, { text: "Schedule watering" }).ok);
  const run = await started.promise;
  await setImmediate();
  const card = run.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
  assert.equal(card.status, "pending");
  const res = await chatRoutes.request("/chats/" + source.id, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ projectId: null }) });
  assert.equal(res.status, 200);
  await complete;
  assert.equal(executed, false);
  assert.equal(source.projectId, null);
  assert.equal(source.running, false);
  assert.equal(card.status, "expired");
  assert.equal(state.schedules.length, 0);
});

test("deleting a project pauses its tasks until a user chooses the main list or a surviving project", async () => {
  const { projectRoutes } = await import("../server/routes/projects.ts");
  const { chatRoutes } = await import("../server/routes/chats.ts");
  const { createSchedule, updateSchedule } = await import("../server/schedules/store.ts");
  const { tickSchedules } = await import("../server/schedules/runner.ts");
  const json = (data: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
  const project = await (await projectRoutes.request("/projects", json({ name: "Garden" }))).json();
  const other = await (await projectRoutes.request("/projects", json({ name: "Kitchen" }))).json();
  const destinations: (string | null)[] = [];
  fakeModel(async ({session}) => { destinations.push((session as RunSession).chat.projectId); return { failure: null }; });
  user(LOCAL_USER).settings.defaultModel = model;
  const make = () => createSchedule(LOCAL_USER, { projectId: project.id, name: "Water", prompt: "Water plants", schedule: { kind: "daily", time: "10:00" } });
  const main = make(), moved = make(), due = main.nextRunAt!;
  assert.equal((await projectRoutes.request("/projects/" + project.id, { method: "DELETE" })).status, 200);
  assert.equal(tickSchedules(LOCAL_USER, due), 0);
  for (const task of [main, moved]) {
    assert.equal(task.nextRunAt, null);
    assert.equal(task.enabled, false);
    assert.throws(() => runScheduledTaskNow(LOCAL_USER, task.id, { manual: true }), /choose/i);
    assert.throws(() => updateSchedule(LOCAL_USER, task.id, { enabled: true }), /choose/i);
    assert.throws(() => updateSchedule(LOCAL_USER, task.id, { enabled: true, projectId: project.id }), /project/i);
  }
  for (const projectId of [project.id, 42, ""]) assert.equal((await chatRoutes.request("/chats", json({ projectId }))).status, 400);
  assert.equal(user(LOCAL_USER).chats.length, 0);
  for (const [task, projectId] of [[main, null], [moved, other.id]] as const) {
    updateSchedule(LOCAL_USER, task.id, { projectId, enabled: true });
    const done = completion();
    runScheduledTaskNow(LOCAL_USER, task.id, { manual: true });
    await done;
  }
  assert.deepEqual(destinations, [null, other.id]);
});

test("deleting an active task keeps its live slot until completion for both manual and due tasks", { timeout: 5000 }, async () => {
  const { createSchedule, deleteSchedule } = await import("../server/schedules/store.ts");
  const { MAX_CONCURRENT_SCHEDULED_RUNS, tickSchedules } = await import("../server/schedules/runner.ts");
  const releases: (() => void)[] = [];
  fakeModel(async () => { await new Promise<void>(r => releases.push(r)); return { failure: null }; });
  user(LOCAL_USER).settings.defaultModel = model;
  const make = (name: string) => createSchedule(LOCAL_USER, { name, prompt: "Water plants", schedule: { kind: "daily", time: "10:00" } });
  const active = Array.from({ length: MAX_CONCURRENT_SCHEDULED_RUNS }, (_, i) => make(`T${i + 1}`));
  const overflow = make("Overflow");
  for (const task of active) runScheduledTaskNow(LOCAL_USER, task.id, { manual: true });
  while (releases.length < MAX_CONCURRENT_SCHEDULED_RUNS) await setImmediate();
  try {
    assert.ok(deleteSchedule(LOCAL_USER, active[0].id));
    assert.throws(() => runScheduledTaskNow(LOCAL_USER, overflow.id, { manual: true }), /at once/);
    assert.equal(tickSchedules(LOCAL_USER, overflow.nextRunAt!), 0);
    const done = completion();
    releases.shift()!();
    await done;
    assert.equal(tickSchedules(LOCAL_USER, overflow.nextRunAt!), 1);
    while (releases.length < MAX_CONCURRENT_SCHEDULED_RUNS) await setImmediate();
  } finally {
    while (releases.length) { const done = completion(); releases.shift()!(); await done; }
  }
});

test("cloud schedules run up to 5 at once while local-only models cap at 2 without blocking due cloud tasks", { timeout: 5000 }, async () => {
  const { createSchedule } = await import("../server/schedules/store.ts");
  const { MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS, MAX_CONCURRENT_SCHEDULED_RUNS, tickSchedules } = await import("../server/schedules/runner.ts");
  assert.equal(MAX_CONCURRENT_SCHEDULED_RUNS, 5);
  assert.equal(MAX_CONCURRENT_LOCAL_SCHEDULED_RUNS, 2);
  const localModel = { provider: "audit-local-only", id: "local-test", name: "Local Fixture" };
  const releases: (() => void)[] = [];
  const holdTurn: ModelProviderAdapter["runTurn"] = async () => {
    await new Promise<void>(r => releases.push(r));
    return { failure: null };
  };
  fakeModel(holdTurn);
  registerModelProvider({
    id: localModel.provider,
    displayName: localModel.name,
    localOnly: true,
    order: -98,
    runTurn: holdTurn,
    allModels: () => [localModel],
    modelInfo: () => localModel,
    completeOnce: async () => "",
    removeKey: async () => {},
    verify: async () => ({ ok: true }),
    listInfo: async () => ({
      id: localModel.provider,
      name: localModel.name,
      product: "",
      tagline: "",
      routes: [],
      status: "ready",
      models: [localModel],
    }),
  });
  user(LOCAL_USER).settings.defaultModel = model;
  const make = (name: string, target: typeof model) =>
    createSchedule(LOCAL_USER, { name, prompt: "Water plants", schedule: { kind: "daily", time: "10:00" }, model: target });

  try {
    // 1. Local cap = 2, and a 3rd due local task does NOT block due cloud tasks up to total 5
    // Create cloud tasks before l3 because createSchedule prepends, so tickSchedules visits l3 FIRST.
    const l1 = make("L1", localModel);
    const l2 = make("L2", localModel);
    const c4 = make("C4", model);
    const c3 = make("C3", model);
    const c2 = make("C2", model);
    const c1 = make("C1", model);
    const l3 = make("L3", localModel);

    runScheduledTaskNow(LOCAL_USER, l1.id, { manual: true });
    runScheduledTaskNow(LOCAL_USER, l2.id, { manual: true });
    while (releases.length < 2) await setImmediate();
    assert.throws(() => runScheduledTaskNow(LOCAL_USER, l3.id, { manual: true }), /local-model scheduled tasks can run at once/);

    const dueAt = Math.max(l3.nextRunAt!, c1.nextRunAt!, c2.nextRunAt!, c3.nextRunAt!, c4.nextRunAt!);
    assert.equal(tickSchedules(LOCAL_USER, dueAt), 3);
    while (releases.length < 5) await setImmediate();
    assert.equal(l3.lastRunStatus, "idle");
    assert.equal(c1.lastRunStatus, "running");
    assert.equal(c2.lastRunStatus, "running");
    assert.equal(c3.lastRunStatus, "running");
    assert.equal(c4.lastRunStatus, "idle");
    assert.throws(() => runScheduledTaskNow(LOCAL_USER, c4.id, { manual: true }), /5 scheduled tasks can run at once/);

    // Release one local run -> l3 can now be admitted
    const done = completion();
    releases.shift()!();
    await done;
    assert.equal(tickSchedules(LOCAL_USER, dueAt), 1);
    while (releases.length < 5) await setImmediate();
    assert.equal(l3.lastRunStatus, "running");
    assert.equal(c4.lastRunStatus, "idle");
  } finally {
    while (releases.length) {
      const done = completion();
      releases.shift()!();
      await done;
    }
  }
});

test("revoking and restoring any scheduled connector expires queued decisions and later provider requests", async t => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const seen: string[] = [];
  const broker = startTestBroker({ providerFetch: async () => { seen.push("send"); return Response.json({ voices: [] }); } });
  t.after(() => broker.close());
  await broker.vault.writeSecret("elevenlabs", "fixture");
  let during = false;
  const tool: ToolSpec = { ...spec, app: "notes", scheduledConnector: "notes", scheduledScopes: () => ["slack"],
    review: () => ({ outcome: "allow", readOnly: true }), run: async () => {
      if (during) { await setting("slack", false); await setting("slack", true); }
      await broker.client.call("http.elevenlabs", { path: "/voices" });
      return { text: "Read", summary: "Read" };
    } };
  await setting("notes", true);
  await setting("slack", true);
  const session = new RunSession(LOCAL_USER, chat(), model, [tool], { unattended: true });
  for (const id of ["notes", "slack", "gmail"]) {
    assert.equal(await session.gate(id, tool.name, {}), null);
    await setting(id, false); await setting(id, true);
    assert.equal((await session.execute(id, tool.name, {})).isError, id !== "gmail");
  }
  during = true;
  assert.equal((await session.callTool("within", tool.name, {})).isError, true);
  during = false;
  assert.equal((await session.callTool("fresh", tool.name, {})).isError, false);
  assert.deepEqual(seen, ["send", "send"]);
});

test("expired and stopped cards never report a user's denial or deliver an action", async () => {
  for (const locale of ["en", "pt-BR"] as const) for (const outcome of ["timeout", "stop", "click", "voice"] as const) {
    user(LOCAL_USER).settings.locale = locale;
    const run = new RunSession(LOCAL_USER, chat(), model, [{ ...spec, run: () => assert.fail("unapproved delivery") }]);
    const controller = new AbortController();
    const result = run.callTool("held", spec.name, {}, controller.signal);
    await setImmediate();
    const card = run.current.parts!.find((p): p is ApprovalPart => p.type === "approval")!;
    if (outcome === "timeout") controller.abort();
    else if (outcome === "stop") run.stop();
    else assert.ok(run.decide({ partId: card.id, via: outcome, decision: "deny" }));
    const reply = await result;
    assert.ok(reply.isError);
    if (outcome === "click" || outcome === "voice") { assert.equal(card.status, "denied"); assert.match(reply.text, /declined/); }
    else {
      assert.equal(card.status, "expired");
      assert.match(reply.text, outcome === "stop" ? /stopped|interrompida/i : /expired|expirou/i);
      assert.doesNotMatch(reply.text, /declined/i);
    }
  }
});

test("an explicit model selection while provider verification is pending survives completion", async t => {
  const { providerRoutes } = await import("../server/routes/providers.ts");
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  const broker = startTestBroker();
  t.after(() => broker.close());
  const adapter = fakeModel(async () => ({ failure: null }));
  for (const selection of [model, null]) {
    user(LOCAL_USER).settings.defaultModel = null;
    const { promise: started, resolve: start } = deferred();
    const { promise: hold, resolve: release } = deferred();
    adapter.verify = async () => { start(); await hold; return { ok: true }; };
    const pending = providerRoutes.request("/providers/" + model.provider + "/verify", { method: "POST" });
    await started;
    const res = await settingsRoutes.request("/settings", { method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ defaultModel: selection }) });
    assert.equal(res.status, 200);
    release();
    assert.equal((await pending).status, 200);
    assert.deepEqual(user(LOCAL_USER).settings.defaultModel, selection ? { provider: model.provider, id: model.id } : null);
  }
});
