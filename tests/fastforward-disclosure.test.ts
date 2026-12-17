import assert from "node:assert/strict";
import { COOKIE_NAME } from "../server/security/gate.ts";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { Hono } from "hono";
import type { ApprovalPart } from "../shared/types.ts";
import { fastForwardPlugin } from "../plugins/fastforward/server.ts";
import { observerBridge } from "../plugins/fastforward/observer-bridge.ts";
import { setHostCapabilities, updateSettings } from "../plugins/fastforward/settings.ts";
import { _setBrokerClientForTest, type BrokerChildHandle, type BrokerClient } from "../server/broker/client.ts";
import { mountPluginRoutes, pluginContextFor, registerPlugin } from "../server/core/plugins.ts";
import { registerModelProvider } from "../server/core/providers.ts";
import { LOCAL_USER, subscribe, user } from "../server/store/db.ts";

test("manual and hotkey preparation each review the exact text for one destination, including with trusted chat permissions", { timeout: 10000 }, async t => {
  const prior = _setBrokerClientForTest({ call: async () => "uncertain" } as unknown as BrokerClient);
  t.after(() => { setHostCapabilities(); _setBrokerClientForTest(prior); });
  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const state = user(LOCAL_USER);
  state.enabledExtensions.fastforward = false;
  const status = async () => (await app.request("/api/plugins/fastforward/status")).json();
  const idle = await status();
  t.mock.method(observerBridge, "permissions", async () => idle.native);
  state.enabledExtensions.fastforward = true;
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  setHostCapabilities({ paused: false, desktop: { enabled: false, readOnly: true, physical: false, blocked: [] },
    observer: { prompt: true, typed: false, ghost: false, endpoint: "" } });
  t.mock.method(observerBridge, "sync", async () => {});
  let hotkey: (() => void) | undefined;
  t.mock.method(observerBridge, "setHandlers", (handlers: Parameters<typeof observerBridge.setHandlers>[0]) => { hotkey = handlers.onHotkey; });
  await fastForwardPlugin.onStart!(ctx);
  const sent: { provider: string; id: string; systemPrompt: string; prompt: string }[] = [];
  for (const provider of ["chat-fixture", "desktop-fixture"]) {
    const model = { provider, id: "fixture", name: provider };
    registerModelProvider({ id: provider, displayName: provider, order: 1, allModels: () => [model], modelInfo: () => model,
      listInfo: async () => ({ id: provider, name: provider, product: provider, tagline: "", routes: [], models: [model], status: "ready" }),
      verify: async () => ({ ok: true }), removeKey: async () => {}, runTurn: async () => ({ failure: null }),
      completeOnce: async (id, systemPrompt, prompt, options) => {
        assert.ok(!Object.hasOwn(options!, "images"));
        sent.push({ provider, id, systemPrompt, prompt });
        return JSON.stringify({ task: "Review the library schedule", confidence: 1, data: [] });
      },
    });
  }
  const base = { provider: "chat-fixture", id: "fixture" }, other = { provider: "desktop-fixture", id: "fixture" };
  state.settings.defaultModel = base;
  updateSettings(ctx, { focusOnHotkey: false });
  t.mock.method(observerBridge, "snapshotEpisode", async () => ({
    screens: [{ time: 1, app: "Reader", window: "Library", text: "Weekly library schedule \u202e\u200b card 4111-2222-3333-4444" }], events: [],
    // Older observers can include a JPEG alongside the extracted text.
    lastScreenJpegBase64: "SYNTHETIC-PIXELS-ONLY",
  }));
  const owner = { tab: randomUUID(), draftKey: "library-chat" };
  const cookie = "a".repeat(64);
  const post = (route: string, body = {}, token = cookie) => app.request("/api/plugins/fastforward/" + route, { method: "POST",
    headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + token }, body: JSON.stringify({ ...owner, ...body }) });
  const events: string[] = [];
  t.after(subscribe(LOCAL_USER, evt => { if (evt.type === "plugin.event") events.push(JSON.stringify(evt)); }));
  const review = (claimShortcut = false) => new Promise<ApprovalPart>((resolve, reject) => {
    const off = subscribe(LOCAL_USER, evt => {
      if (evt.type !== "plugin.event" || evt.event !== "review") return;
      off();
      void (async () => {
        assert.deepEqual(evt.payload, {});
        let lookup = await (await post("review")).json();
        if (claimShortcut) {
          assert.deepEqual(Object.keys(lookup), ["choose"]);
          assert.deepEqual(await (await post("review", { tab: randomUUID() })).json(), lookup);
          lookup = await (await post("review", { claim: lookup.choose })).json();
        }
        const card = lookup.card;
        assert.ok(card?.details);
        for (const [fields, token] of [[{ tab: randomUUID() }, cookie], [{ draftKey: "other" }, cookie], [{}, "b".repeat(64)]] as const) {
          assert.deepEqual(await (await post("review", fields, token)).json(), { card: null });
          assert.equal((await post("decision", { ...fields, decision: "deny", partId: card.id }, token)).status, 409);
        }
        resolve(card);
      })().catch(reject);
    });
  });
  const answer = (card: ApprovalPart, decision = "approve", extra = {}) => post("decision", {
    decision, partId: card.id, displayedHash: createHash("sha256").update(card.details!).digest("hex"), ...extra });
  let shown = review();
  const denied = post("infer");
  const one = await shown;
  assert.equal(one.account, "chat-fixture / fixture");
  const waiting = await status();
  assert.equal(waiting.reviewPending, true);
  assert.ok(!("review" in waiting) && !("lastProposal" in waiting));
  assert.doesNotMatch(JSON.stringify(waiting), /Weekly library schedule|4111-2222-3333-4444/);
  assert.equal((await post("infer", { tab: randomUUID() })).status, 429);
  assert.deepEqual(sent, []);
  assert.equal((await answer(one, "approve", { displayedHash: "wrong" })).status, 409);
  assert.equal((await answer(one, "approve", { always: true })).status, 409);
  assert.equal((await answer(one, "deny")).status, 200);
  assert.deepEqual(await (await denied).json(), { canceled: true });

  shown = review();
  const switched = post("infer");
  const stale = await shown;
  state.settings.defaultModel = other;
  assert.equal((await answer(stale)).status, 409);
  assert.notEqual((await switched).status, 200);
  assert.deepEqual(sent, []);
  state.settings.defaultModel = base;
  updateSettings(ctx, { inferenceModel: other });
  shown = review(true);
  hotkey!();
  const two = await shown;
  assert.equal(two.account, "desktop-fixture / fixture");
  assert.notEqual(one.id, two.id);
  assert.match(two.details!, /Weekly library schedule/);
  assert.doesNotMatch(two.details!, /SYNTHETIC-PIXELS|4111-2222-3333-4444/);
  assert.equal((await answer(one)).status, 409);
  assert.doesNotMatch(two.details!, /[\u202e\u200b]/);
  assert.match(two.details!, /\\u202e\\u200b/);
  const allowed = await answer(two);
  assert.equal(allowed.status, 200);
  assert.match((await allowed.json()).proposal.prompt, /library schedule/i);
  assert.doesNotMatch(events.join(" "), /Weekly library schedule|Review the library schedule|4111-2222-3333-4444|ff-review/i);
  assert.equal((await answer(two)).status, 409);
  assert.deepEqual(sent, [{ provider: other.provider, id: other.id, ...JSON.parse(two.details!) }]);

  shown = review();
  const pending = post("infer");
  const canceled = await shown;
  updateSettings(ctx, { inferenceModel: base });
  assert.equal((await answer(canceled)).status, 409);
  assert.notEqual((await pending).status, 200);
  assert.equal(sent.length, 1);
});

test("the shared one-off completion interface explicitly rejects image input from older plugin callers", async () => {
  const { completeOnce } = await import("../server/core/providers.ts");
  const dummyChat = { id: "ff-schedule-draft-chat", title: "Test", projectId: null, createdAt: 1, updatedAt: 1, model: null,
    pinned: false, memoryPaused: false, privateSources: [], running: false, waiting: null, preview: "" };
  const oldOptions = { purpose: "schedule-draft" as const, userId: LOCAL_USER, chat: dummyChat, images: [{ data: "fixture", mimeType: "image/png" }] };
  for (const provider of ["claude-code", "openai"]) {
    await assert.rejects(completeOnce({ provider, id: "fixture" }, "Fixture", "Hello", oldOptions), /text only/);
  }
});

test("hybrid Fast-Forward sends reviewed redacted keyframes to vision models, honors per-frame exclusion, and falls back to text-only on non-vision models", { timeout: 10000 }, async (t) => {
  const prior = _setBrokerClientForTest({ call: async () => "uncertain" } as unknown as BrokerClient);
  t.after(() => { setHostCapabilities(); _setBrokerClientForTest(prior); });
  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const state = user(LOCAL_USER);
  state.enabledExtensions.fastforward = true;
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  setHostCapabilities({
    paused: false,
    desktop: { enabled: false, readOnly: true, physical: false, blocked: [] },
    observer: { prompt: true, typed: false, ghost: false, endpoint: "" },
  });
  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "setHandlers", () => {});
  await fastForwardPlugin.onStart!(ctx);

  const sentCalls: { provider: string; options: Record<string, unknown> }[] = [];
  const registerFixture = (provider: string, vision: boolean) => {
    const model = { provider, id: "fixture", name: provider };
    registerModelProvider({
      id: provider,
      displayName: provider,
      order: 1,
      supportsVision: () => vision,
      allModels: () => [model],
      modelInfo: () => model,
      listInfo: async () => ({ id: provider, name: provider, product: provider, tagline: "", routes: [], models: [model], status: "ready" }),
      verify: async () => ({ ok: true }),
      removeKey: async () => {},
      runTurn: async () => ({ failure: null }),
      completeOnce: async (_id, _systemPrompt, _prompt, options) => {
        sentCalls.push({ provider, options: { ...options } });
        return JSON.stringify({ task: "Copy account total into Notes", confidence: 1, data: [] });
      },
    });
  };
  registerFixture("vision-fixture", true);
  registerFixture("textonly-fixture", false);

  const fakeJpeg = (tag: number) =>
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, tag, tag + 1, tag + 2, tag + 3]).toString("base64");

  t.mock.method(observerBridge, "snapshotEpisode", async () => ({
    screens: [
      { time: 10, app: "Safari", bundleId: "com.apple.Safari", window: "Dashboard", text: "Account total: $120", keyframeJpegBase64: fakeJpeg(1), keyframeTrigger: "initial" as const },
      { time: 20, app: "Safari", bundleId: "com.apple.Safari", window: "Dashboard", text: "Account total: $120", keyframeJpegBase64: fakeJpeg(2), keyframeTrigger: "click" as const, clickX: 0.35, clickY: 0.45 },
      { time: 30, app: "1Password", bundleId: "com.1password.1password", window: "Vault", text: "SECRET MASTER PASSWORD", keyframeJpegBase64: fakeJpeg(99), keyframeTrigger: "window-switch" as const },
      { time: 40, app: "Notes", bundleId: "com.apple.Notes", window: "Summary", text: "Paste summary", keyframeJpegBase64: fakeJpeg(3), keyframeTrigger: "final" as const },
    ],
    events: [],
  }));

  const owner = { tab: randomUUID(), draftKey: "hybrid-chat" };
  const cookie = "d".repeat(64);
  const post = (route: string, body = {}) =>
    app.request("/api/plugins/fastforward/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + cookie },
      body: JSON.stringify({ ...owner, ...body }),
    });
  const waitCard = () =>
    new Promise<ApprovalPart>((resolve) => {
      const off = subscribe(LOCAL_USER, (evt) => {
        if (evt.type !== "plugin.event" || evt.event !== "review") return;
        off();
        void Promise.resolve(post("review")).then(async (r) => resolve(((await r.json()) as { card: ApprovalPart }).card));
      });
    });
  const approve = (card: ApprovalPart, extra = {}) =>
    post("decision", {
      partId: card.id,
      decision: "approve",
      displayedHash: createHash("sha256").update(card.details!).digest("hex"),
      ...extra,
    });

  // 1. Vision model receives all 3 non-blocked keyframes after single upfront approval (1Password stripped).
  updateSettings(ctx, { inferenceModel: { provider: "vision-fixture", id: "fixture" } });
  let cardPromise = waitCard();
  let inferPromise = post("infer");
  const card1 = await cardPromise;
  assert.equal(card1.previews?.length, 3);
  assert.ok(card1.previews!.every((p) => !/1Password|Vault/i.test(p.label)));
  assert.doesNotMatch(card1.details!, /SECRET MASTER PASSWORD/);
  assert.doesNotMatch(card1.details!, new RegExp(fakeJpeg(1).slice(0, 10)));
  assert.match(card1.details!, /"sha256":\s*"[a-f0-9]{64}"/);
  const res1 = await approve(card1);
  assert.equal(res1.status, 200);
  const body1 = (await res1.json()) as { proposal: { keyframeCount?: number } };
  await inferPromise;
  assert.equal(body1.proposal.keyframeCount, 3);
  assert.equal((sentCalls[0].options.images as unknown[]).length, 3);

  // 2. User excludes 1 preview before approving -> only 2 keyframes sent.
  cardPromise = waitCard();
  inferPromise = post("infer");
  const card2 = await cardPromise;
  const res2 = await approve(card2, { excludedPreviewIds: ["kf-2"] });
  assert.equal(res2.status, 200);
  const body2 = (await res2.json()) as { proposal: { keyframeCount?: number } };
  await inferPromise;
  assert.equal(body2.proposal.keyframeCount, 2);
  assert.equal((sentCalls[1].options.images as unknown[]).length, 2);

  // 3. User excludes all previews -> falls back cleanly to text-only (no `images` property).
  cardPromise = waitCard();
  inferPromise = post("infer");
  const card3 = await cardPromise;
  const res3 = await approve(card3, { excludedPreviewIds: ["kf-1", "kf-2", "kf-3"] });
  assert.equal(res3.status, 200);
  const body3 = (await res3.json()) as { proposal: { keyframeCount?: number } };
  await inferPromise;
  assert.equal(body3.proposal.keyframeCount, undefined);
  assert.equal(Object.hasOwn(sentCalls[2].options, "images"), false);

  // 4. Text-only model automatically omits previews and sends text-only without images.
  updateSettings(ctx, { inferenceModel: { provider: "textonly-fixture", id: "fixture" } });
  cardPromise = waitCard();
  inferPromise = post("infer");
  const card4 = await cardPromise;
  assert.equal(card4.previews, undefined);
  assert.doesNotMatch(card4.details!, /"keyframes"/);
  const res4 = await approve(card4);
  assert.equal(res4.status, 200);
  await inferPromise;
  assert.equal(Object.hasOwn(sentCalls[3].options, "images"), false);

  // 5. Fail-closed checks in completeOnce: reject images on non-vision model & reject unreviewed images.
  const { completeOnce } = await import("../server/core/providers.ts");
  await assert.rejects(
    completeOnce(
      { provider: "textonly-fixture", id: "fixture" },
      "Sys",
      "Prompt",
      { purpose: "desktop-intent", userId: LOCAL_USER, sources: ["desktop"], images: [{ data: fakeJpeg(1), mimeType: "image/jpeg" }], review: async () => [] },
    ),
    /does not accept image input/i,
  );
  await assert.rejects(
    completeOnce(
      { provider: "vision-fixture", id: "fixture" },
      "Sys",
      "Prompt",
      {
        purpose: "desktop-intent",
        userId: LOCAL_USER,
        sources: ["desktop"],
        images: [{ data: fakeJpeg(1), mimeType: "image/jpeg" }],
        review: async () => [{ data: fakeJpeg(9), mimeType: "image/jpeg" }],
      },
    ),
    /Unreviewed image/i,
  );
});

test("empty macOS capture never probes random background apps, fallback prefers focused window, and multi-app native episodes capture cleanly", { timeout: 10000 }, async (t) => {
  const { selectFallbackWindows } = await import("../plugins/fastforward/observer-bridge.ts");
  assert.deepEqual(
    selectFallbackWindows(
      [
        { id: "w1", app: "Obsidian", focused: false },
        { id: "w2", app: "Slack", focused: false },
        { id: "w3", app: "Microsoft Excel", focused: true },
        { id: "w4", app: "Safari", focused: false },
      ],
      1,
    ).map((w) => w.app),
    ["Microsoft Excel"],
  );

  let brokerDesktopCalls = 0;
  const prior = _setBrokerClientForTest({
    call: async (method: string) => {
      if (method.startsWith("desktop.")) brokerDesktopCalls++;
      return "uncertain";
    },
    spawnSandboxed: async () => {
      brokerDesktopCalls++;
      throw new Error("Should not spawn agent-desktop on empty macOS episode");
    },
  } as unknown as BrokerClient);
  t.after(() => { setHostCapabilities(); _setBrokerClientForTest(prior); });

  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const state = user(LOCAL_USER);
  state.enabledExtensions.fastforward = true;
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  setHostCapabilities({
    paused: false,
    desktop: { enabled: false, readOnly: true, physical: false, blocked: [] },
    observer: { prompt: true, typed: false, ghost: false, endpoint: "" },
  });
  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "setHandlers", () => {});
  await fastForwardPlugin.onStart!(ctx);

  let screenRecordingGranted = true;
  t.mock.method(observerBridge, "permissions", async () => ({
    supported: true,
    running: true,
    accessibility: true,
    screenRecording: screenRecordingGranted,
    inputMonitoring: true,
    secureInput: false,
    onDeviceModelAvailable: false,
    frontmostApp: "",
    frontmostBundleId: "",
    bufferedScreens: 0,
    bufferedEvents: 0,
    responsibleAppName: "Unswitch",
    responsibleAppPath: "/Applications/Unswitch.app",
  }));

  const owner = { tab: randomUUID(), draftKey: "excel-multi-app-chat" };
  const cookie = "e".repeat(64);
  const post = (route: string, body = {}) =>
    app.request("/api/plugins/fastforward/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + cookie },
      body: JSON.stringify({ ...owner, ...body }),
    });

  let mockEpisode: {
    screens: {
      time: number;
      app: string;
      bundleId?: string;
      window: string;
      text: string;
      keyframeJpegBase64?: string;
      keyframeTrigger?: "initial" | "window-switch" | "click" | "change" | "final";
      clickX?: number;
      clickY?: number;
    }[];
    events: { time: number; kind: "switchedApp"; app: string; bundleId?: string; window?: string; detail: string }[];
  } = { screens: [], events: [] };
  t.mock.method(observerBridge, "snapshotEpisode", async () => mockEpisode);

  if (process.platform === "darwin") {
    const emptyRes = await post("infer");
    assert.equal(emptyRes.status, 422);
    assert.match(((await emptyRes.json()) as { error: string }).error, /No screen activity was captured/i);
    assert.equal(brokerDesktopCalls, 0);

    screenRecordingGranted = false;
    const permRes = await post("infer");
    assert.equal(permRes.status, 422);
    assert.match(((await permRes.json()) as { error: string }).error, /Screen Recording permission/i);
    assert.equal(brokerDesktopCalls, 0);
  }

  const visionModel = { provider: "multiapp-vision", id: "fixture", name: "multiapp-vision" };
  let sentPrompt = "";
  let sentImageCount = 0;
  registerModelProvider({
    id: "multiapp-vision",
    displayName: "multiapp-vision",
    order: 1,
    supportsVision: () => true,
    allModels: () => [visionModel],
    modelInfo: () => visionModel,
    listInfo: async () => ({ id: "multiapp-vision", name: "multiapp-vision", product: "multiapp-vision", tagline: "", routes: [], models: [visionModel], status: "ready" }),
    verify: async () => ({ ok: true }),
    removeKey: async () => {},
    runTurn: async () => ({ failure: null }),
    completeOnce: async (_id, _sys, prompt, options) => {
      sentPrompt = prompt;
      sentImageCount = options?.images?.length ?? 0;
      return JSON.stringify({ task: "Update Q4 Revenue in Excel from Mail and Safari", confidence: 0.95, data: [] });
    },
  });
  updateSettings(ctx, { inferenceModel: visionModel });

  const fakeJpeg = (tag: number) =>
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, tag, tag + 1, tag + 2]).toString("base64");

  mockEpisode = {
    screens: [
      { time: 100, app: "Microsoft Excel", bundleId: "com.microsoft.Excel", window: "Budget.xlsx", text: "Row 2 Q4 Revenue: 100", keyframeJpegBase64: fakeJpeg(1), keyframeTrigger: "initial" as const },
      { time: 200, app: "Microsoft Excel", bundleId: "com.microsoft.Excel", window: "Budget.xlsx", text: "Row 2 Q4 Revenue: 420", keyframeJpegBase64: fakeJpeg(2), keyframeTrigger: "click" as const, clickX: 0.4, clickY: 0.5 },
      { time: 300, app: "1Password", bundleId: "com.1password.1password", window: "Vault", text: "HIDDEN SECRET", keyframeJpegBase64: fakeJpeg(9), keyframeTrigger: "window-switch" as const },
      { time: 400, app: "Safari", bundleId: "com.apple.Safari", window: "Stripe Dashboard", text: "Q4 Total: $420", keyframeJpegBase64: fakeJpeg(3), keyframeTrigger: "window-switch" as const },
      { time: 500, app: "Mail", bundleId: "com.apple.mail", window: "Finance Report", text: "Updated total confirmed", keyframeJpegBase64: fakeJpeg(4), keyframeTrigger: "final" as const },
    ],
    events: [{ time: 210, kind: "switchedApp" as const, app: "Safari", bundleId: "com.apple.Safari", window: "Stripe Dashboard", detail: "Safari" }],
  };

  const waitCard = () =>
    new Promise<ApprovalPart>((resolve) => {
      const off = subscribe(LOCAL_USER, (evt) => {
        if (evt.type !== "plugin.event" || evt.event !== "review") return;
        off();
        void Promise.resolve(post("review")).then(async (r) => resolve(((await r.json()) as { card: ApprovalPart }).card));
      });
    });

  const cardPromise = waitCard();
  const inferPromise = post("infer");
  const card = await cardPromise;
  assert.equal(card.previews?.length, 4);
  assert.match(card.details!, /Microsoft Excel/);
  assert.match(card.details!, /Safari/);
  assert.match(card.details!, /Mail/);
  assert.doesNotMatch(card.details!, /1Password|HIDDEN SECRET/);

  const decisionRes = await post("decision", {
    partId: card.id,
    decision: "approve",
    displayedHash: createHash("sha256").update(card.details!).digest("hex"),
  });
  assert.equal(decisionRes.status, 200);
  await inferPromise;
  assert.equal(sentImageCount, 4);
  assert.match(sentPrompt, /Microsoft Excel/);
  assert.match(sentPrompt, /Safari/);
  assert.match(sentPrompt, /Mail/);
  assert.equal(brokerDesktopCalls, 0);
});

test("crashed macOS observer auto-recovers, surfaces snapshot errors through status & infer, and clears stale reviews on new observation", { timeout: 10000 }, async (t) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  // 1. NativeObserverBridge crash recovery & snapshotError propagation.
  type FakeChild = InstanceType<typeof EventEmitter> & {
    stdin: InstanceType<typeof PassThrough>;
    stdout: InstanceType<typeof PassThrough>;
    stderr: InstanceType<typeof PassThrough>;
    killed: boolean;
    exitCode: number | null;
    kill: () => boolean;
  };
  const spawned: FakeChild[] = [];
  const makeChild = (): FakeChild => {
    const ch = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      exitCode: null as number | null,
      kill() {
        ch.killed = true;
        ch.exitCode = 0;
        setImmediate(() => {
          ch.emit("exit", 0, null);
          ch.emit("close", 0, null);
        });
        return true;
      },
    });
    ch.stdin.on("data", (buf: Buffer) => {
      for (const raw of buf.toString("utf8").split("\n")) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw) as { id?: string; cmd?: string };
        if (msg.cmd === "configure" && msg.id) {
          ch.stdout.write(JSON.stringify({ reply: msg.id, ok: true }) + "\n");
        } else if (msg.cmd === "quit" && msg.id) {
          ch.stdout.write(JSON.stringify({ reply: msg.id, ok: true }) + "\n");
          ch.exitCode = 0;
          setImmediate(() => {
            ch.emit("exit", 0, null);
            ch.emit("close", 0, null);
          });
        }
      }
    });
    setImmediate(() => ch.stdout.write(JSON.stringify({ event: "ready" }) + "\n"));
    return ch;
  };

  const prior = _setBrokerClientForTest({
    call: async (method: string) => (method === "agentDesktop.location" ? null : "uncertain"),
    spawnSandboxed: async (req: { kind?: string; action?: string }) => {
      if (req?.kind !== "native-observer" || req?.action !== "run") {
        throw new Error("Not spawned in fixture");
      }
      const ch = makeChild();
      spawned.push(ch);
      return ch as unknown as BrokerChildHandle;
    },
  } as unknown as BrokerClient);
  t.after(async () => {
    await observerBridge.stopAsync().catch(() => undefined);
    setHostCapabilities();
    _setBrokerClientForTest(prior);
  });

  if (process.platform === "darwin") {
    const obsStates: boolean[] = [];
    observerBridge.setHandlers({ onHotkey: () => {}, onEscape: () => {}, onObservationState: (v) => obsStates.push(v) });
    await observerBridge.sync(true, {
      computerUseEnabled: false,
      desktopNeedsReauthorization: false,
      promptPrepEnabled: true,
      ghostTextEnabled: false,
      paused: false,
      computerUseAccess: "full-control",
      fullControlCommitGate: true,
      liveStreamingEnabled: false,
      allowPhysicalInput: false,
      computerUseModel: null,
      computerUseEscalationModel: null,
      computerUseThinkingEffort: "low",
      hotkey: "right-option",
      focusOnHotkey: true,
      recorderScreens: 12,
      shareTypedContext: false,
      inferenceModel: null,
      onDeviceCompletions: false,
      dictionaryCompletions: false,
      localLLMEnabled: false,
      localLLMURL: "http://127.0.0.1:11434/v1/completions",
      localLLMModel: "",
      extraBlockedBundleIds: [],
    });
    assert.equal(spawned.length, 1);
    assert.equal(observerBridge.isRunning, true);

    spawned[0].stdout.write(JSON.stringify({ event: "observation_state", observing: true }) + "\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(observerBridge.isObserving, true);

    // Trigger snapshotEpisode while child exits unexpectedly mid-call (simulating SIGKILL).
    const snapPromise = observerBridge.snapshotEpisode();
    spawned[0].exitCode = 137;
    spawned[0].emit("exit", 137, "SIGKILL");
    const snap = await snapPromise;
    assert.equal(snap, null);
    assert.match(observerBridge.snapshotError ?? "", /exited/i);
    assert.equal(obsStates.at(-1), false);

    // Wait past 500ms backoff and verify the bridge auto-restarted a fresh observer.
    await new Promise((r) => setTimeout(r, 750));
    assert.equal(spawned.length, 2);
    assert.equal(observerBridge.isRunning, true);
    await observerBridge.stopAsync();
  }

  // 2. Server surfaces snapshotError on hotkey/infer & cancels stale pendingReview when new observation starts.
  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const state = user(LOCAL_USER);
  state.enabledExtensions.fastforward = true;
  state.settings.modelDisclosure = { tools: "allow", sensitive: "trust" };
  setHostCapabilities({
    paused: false,
    desktop: { enabled: false, readOnly: true, physical: false, blocked: [] },
    observer: { prompt: true, typed: false, ghost: false, endpoint: "" },
  });
  let handlers!: Parameters<typeof observerBridge.setHandlers>[0];
  const origSetHandlers = observerBridge.setHandlers.bind(observerBridge);
  const mockSetHandlers = t.mock.method(observerBridge, "setHandlers", (h: Parameters<typeof observerBridge.setHandlers>[0]) => {
    handlers = h;
    origSetHandlers(h);
  });
  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "permissions", async () => ({
    supported: true,
    running: true,
    accessibility: true,
    screenRecording: true,
    inputMonitoring: true,
    secureInput: false,
    onDeviceModelAvailable: false,
    frontmostApp: "",
    frontmostBundleId: "",
    bufferedScreens: 0,
    bufferedEvents: 0,
    responsibleAppName: "Unswitch",
    responsibleAppPath: "/Applications/Unswitch.app",
  }));
  await fastForwardPlugin.onStart!(ctx);
  mockSetHandlers.mock.restore();

  let mockSnapshotError: string | null = "The native observer exited.";
  let screensToReturn = { screens: [] as { time: number; app: string; window: string; text: string }[], events: [] as never[] };
  t.mock.method(observerBridge, "snapshotEpisode", async () => (mockSnapshotError ? null : screensToReturn));
  Object.defineProperty(observerBridge, "snapshotError", { configurable: true, get: () => mockSnapshotError });
  t.after(() => {
    delete (observerBridge as unknown as Record<string, unknown>).snapshotError;
  });

  if (process.platform === "darwin") {
    const events: { event: string; payload: Record<string, unknown> }[] = [];
    t.after(subscribe(LOCAL_USER, (evt) => {
      if (evt.type === "plugin.event" && evt.pluginId === "fastforward") {
        events.push({ event: evt.event, payload: (evt.payload ?? {}) as Record<string, unknown> });
      }
    }));
    handlers.onHotkey();
    await new Promise((r) => setTimeout(r, 30));
    const errEvent = events.find((e) => e.event === "error");
    assert.ok(errEvent, "Expected hotkey error event when observer crashed");
    assert.match(String(errEvent.payload.message), /screen observer stopped/i);
    const statusJson = (await (await app.request("/api/plugins/fastforward/status")).json()) as {
      lastError?: { id: string; message: string };
    };
    assert.equal(statusJson.lastError?.id, errEvent.payload.id);
    assert.match(statusJson.lastError?.message ?? "", /screen observer stopped/i);
  }

  // Now simulate abandoned pendingReview + starting a new observation via hotkey 1.
  const visionModel = { provider: "stale-review-fixture", id: "fixture", name: "stale-review-fixture" };
  registerModelProvider({
    id: visionModel.provider,
    displayName: visionModel.provider,
    order: 1,
    allModels: () => [visionModel],
    modelInfo: () => visionModel,
    listInfo: async () => ({ id: visionModel.provider, name: visionModel.provider, product: "", tagline: "", routes: [], models: [visionModel], status: "ready" }),
    verify: async () => ({ ok: true }),
    removeKey: async () => {},
    runTurn: async () => ({ failure: null }),
    completeOnce: async () => JSON.stringify({ task: "Check document", confidence: 0.9, data: [] }),
  });
  updateSettings(ctx, { inferenceModel: visionModel, focusOnHotkey: false });
  mockSnapshotError = null;
  screensToReturn = { screens: [{ time: 1, app: "Preview", window: "Doc.pdf", text: "Quarter report" }], events: [] };

  let reviewCount = 0;
  const firstReviewShown = new Promise<void>((resolve) => {
    const off = subscribe(LOCAL_USER, (evt) => {
      if (evt.type === "plugin.event" && evt.event === "review") {
        reviewCount++;
        if (reviewCount === 1) { off(); resolve(); }
      }
    });
  });
  handlers.onHotkey();
  await firstReviewShown;

  // Starting a fresh observation cancels the abandoned review so a subsequent hotkey works cleanly.
  handlers.onObservationState?.(true);
  await new Promise((r) => setTimeout(r, 20));
  const afterCancel = (await (await app.request("/api/plugins/fastforward/status")).json()) as { reviewPending: boolean };
  assert.equal(afterCancel.reviewPending, false);
});

test("piCompleteOptions and completeViaPi allocate thinking headroom for forced-reasoning models and surface errors", { timeout: 10000 }, async (t) => {
  const { models, piCompleteOptions, registerPiProviders } = await import("../server/engine/models.ts");
  const { getModelProvider } = await import("../server/core/providers.ts");

  const brokerCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let completeReply: Record<string, unknown> = {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify({ task: "Summarize Excel sheet", confidence: 0.9, data: [] }) }],
    stopReason: "stop",
  };
  let authType: string | undefined = "api_key";

  const prior = _setBrokerClientForTest({
    call: async (method: string, params: Record<string, unknown>) => {
      brokerCalls.push({ method, params });
      if (method === "llm.checkAuth") return { ready: true, auth: authType };
      if (method === "llm.renew") return { ok: true };
      if (method === "llm.completeSimple") return completeReply;
      return {};
    },
  } as unknown as BrokerClient);
  t.after(() => _setBrokerClientForTest(prior));

  registerPiProviders();

  // Forced-reasoning curated models must request lowest non-off reasoning and headroom above maxTokens=1600/4096.
  for (const [provider, id] of [
    ["openrouter", "google/gemini-4-neon"],
    ["anthropic", "claude-sonnet-5-5"],
    ["openai", "gpt-6.1-sol"],
    ["google", "gemini-4-neon"],
  ] as const) {
    const m = models.getModel(provider, id);
    assert.ok(m, `Expected curated model ${provider}/${id}`);
    const opts = piCompleteOptions(m, 1600);
    assert.equal(opts.reasoning, "low", `Expected lowest non-off reasoning for ${provider}/${id}`);
    assert.ok(opts.maxTokens >= 6144, `Expected thinking headroom maxTokens >= 6144 for ${provider}/${id}, got ${opts.maxTokens}`);
  }

  // Models supporting thinking "off" must omit reasoning and clamp to model.maxTokens.
  for (const [provider, id] of [
    ["openrouter", "openrouter/auto"],
    ["anthropic", "claude-haiku-5-5"],
  ] as const) {
    const m = models.getModel(provider, id);
    assert.ok(m, `Expected curated model ${provider}/${id}`);
    const opts = piCompleteOptions(m, 1600);
    assert.equal(Object.hasOwn(opts, "reasoning"), false, `Expected reasoning omitted when off is supported on ${provider}/${id}`);
    assert.equal(opts.maxTokens, Math.min(m.maxTokens, 1600));
    const capped = piCompleteOptions(m, m.maxTokens + 5000);
    assert.equal(capped.maxTokens, m.maxTokens);
  }

  const openrouter = getModelProvider("openrouter")!;
  await openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt", {
    maxTokens: 4096,
    images: [{ data: "/9j/4AAQ", mimeType: "image/jpeg", caption: "Screen 1" }],
  });
  const sentCall = brokerCalls.find((c) => c.method === "llm.completeSimple");
  assert.ok(sentCall);
  const sentOpts = sentCall.params.options as { maxTokens: number; reasoning?: string };
  assert.equal(sentOpts.reasoning, "low");
  assert.ok(sentOpts.maxTokens >= 8192);

  // ZDR error surfaces cleanly instead of returning "".
  completeReply = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "404 No endpoints found matching your data policy (Zero Data Retention).",
  };
  await assert.rejects(
    () => openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt"),
    /Zero Data Retention/i,
  );

  // Image rejection surfaces snapshot-specific guidance when images were attached.
  completeReply = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "400 The selected model does not support image_url input.",
  };
  await assert.rejects(
    () =>
      openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt", {
        images: [{ data: "/9j/4AAQ", mimeType: "image/jpeg" }],
      }),
    /rejected the attached screen snapshots/i,
  );

  // Billing/capacity and uncategorized provider errors surface friendly messages instead of returning "".
  completeReply = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "upstream overloaded",
  };
  await assert.rejects(() => openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt"), /usage or billing limit/i);

  completeReply = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "unexpected upstream 599 glitch",
  };
  await assert.rejects(() => openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt"), /The model returned an error/i);

  // stopReason: "aborted" throws AbortError.
  completeReply = {
    role: "assistant",
    content: [],
    stopReason: "aborted",
    errorMessage: "user cancelled",
  };
  await assert.rejects(
    () => openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt"),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );

  // stopReason: "length" with thinking-only / empty text throws an output-space error instead of returning "".
  completeReply = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "analyzing..." }],
    stopReason: "length",
  };
  await assert.rejects(
    () => openrouter.completeOnce("google/gemini-4-neon", "sys", "prompt"),
    /ran out of output space/i,
  );
});

test("POST /plugins/fastforward/decision surfaces provider failure (502) instead of generic ungrounded parse error", { timeout: 10000 }, async (t) => {
  const { registerPiProviders } = await import("../server/engine/models.ts");
  const prior = _setBrokerClientForTest({
    call: async (method: string) => {
      if (method === "disclosure.assess") return "uncertain";
      if (method === "llm.checkAuth") return { ready: true, auth: "api_key" };
      if (method === "llm.renew") return { ok: true };
      if (method === "llm.completeSimple") {
        return {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "404 No endpoints found matching your data policy (Zero Data Retention).",
        };
      }
      return {};
    },
  } as unknown as BrokerClient);
  t.after(() => {
    setHostCapabilities();
    _setBrokerClientForTest(prior);
  });

  registerPiProviders();
  registerPlugin(fastForwardPlugin);
  const app = new Hono();
  mountPluginRoutes(app);
  const ctx = pluginContextFor(LOCAL_USER, "fastforward");
  const state = user(LOCAL_USER);
  const prevModel = state.settings.defaultModel;
  const prevEnabled = state.enabledExtensions.fastforward;
  t.after(() => {
    state.settings.defaultModel = prevModel;
    state.enabledExtensions.fastforward = prevEnabled;
  });

  state.enabledExtensions.fastforward = true;
  state.settings.defaultModel = { provider: "openrouter", id: "google/gemini-4-neon" };
  setHostCapabilities({
    paused: false,
    desktop: { enabled: false, readOnly: true, physical: false, blocked: [] },
    observer: { prompt: true, typed: false, ghost: false, endpoint: "" },
  });
  t.mock.method(observerBridge, "sync", async () => {});
  t.mock.method(observerBridge, "permissions", async () => ({
    supported: true,
    running: true,
    accessibility: true,
    screenRecording: true,
    inputMonitoring: true,
    secureInput: false,
    onDeviceModelAvailable: false,
    frontmostApp: "",
    frontmostBundleId: "",
    bufferedScreens: 0,
    bufferedEvents: 0,
    responsibleAppName: "Unswitch",
    responsibleAppPath: "/Applications/Unswitch.app",
  }));
  t.mock.method(observerBridge, "setHandlers", () => {});
  await fastForwardPlugin.onStart!(ctx);
  updateSettings(ctx, { inferenceModel: null, focusOnHotkey: false });
  t.mock.method(observerBridge, "snapshotEpisode", async () => ({
    screens: [{ time: 1, app: "Microsoft Excel", window: "Budget.xlsx", text: "Q4 Forecast  Total 4200" }],
    events: [{ time: 2, kind: "clicked", app: "Microsoft Excel", window: "Budget.xlsx", detail: "Cell B4" }],
  }));

  const owner = { tab: randomUUID(), draftKey: "excel-provider-error-test" };
  const cookie = "c".repeat(64);
  const post = (route: string, body = {}) =>
    app.request("/api/plugins/fastforward/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: COOKIE_NAME + "=" + cookie },
      body: JSON.stringify({ ...owner, ...body }),
    });

  const reviewReady = new Promise<ApprovalPart>((resolve, reject) => {
    const off = subscribe(LOCAL_USER, (evt) => {
      if (evt.type !== "plugin.event" || evt.event !== "review") return;
      off();
      void (async () => {
        const res = await post("review");
        const j = (await res.json()) as { card?: ApprovalPart };
        if (j.card) resolve(j.card);
        else reject(new Error("Missing review card"));
      })().catch(reject);
    });
  });

  const inferPromise = post("infer");
  const card = await reviewReady;
  const displayedHash = createHash("sha256").update(card.details!).digest("hex");
  const decisionRes = await post("decision", { partId: card.id, decision: "approve", displayedHash });
  assert.equal(decisionRes.status, 502);
  const decisionJson = (await decisionRes.json()) as { error?: string };
  assert.match(decisionJson.error ?? "", /Zero Data Retention/i);
  assert.doesNotMatch(decisionJson.error ?? "", /Could not infer a clear task/i);

  const inferRes = await inferPromise;
  assert.equal(inferRes.status, 500);
});
