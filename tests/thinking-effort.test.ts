import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Hono } from "hono";
import { clampEffortForModel, DEFAULT_THINKING_EFFORT } from "../shared/types.ts";
import { pairTestBrowser, type PairedTestBrowser } from "./helpers/signed-request.ts";
import type { TestBrokerHarness } from "./helpers/broker-harness.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-thinking-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;
process.env.NODE_ENV = "test";

let app: Hono;
let host: string;
let origin: string;
let browser: PairedTestBrowser;
let harness: TestBrokerHarness;

before(async () => {
  const { startTestBroker } = await import("./helpers/broker-harness.ts");
  harness = startTestBroker({ dataDir: tempDir });
  const { registerPiProviders } = await import("../server/engine/models.ts");
  const { registerClaudeCodeProvider } = await import("../server/engine/claude-code/index.ts");
  registerPiProviders();
  registerClaudeCodeProvider();

  const gate = await import("../server/security/gate.ts");
  const { sessionRoutes } = await import("../server/routes/session.ts");
  const { settingsRoutes } = await import("../server/routes/settings.ts");
  const { chatRoutes } = await import("../server/routes/chats.ts");

  host = `127.0.0.1:${gate.PORT}`;
  origin = `http://${host}`;

  app = new Hono();
  app.use("/api/*", gate.sameOriginOnly);
  app.use("/api/*", gate.sessionOnly);
  app.route("/api", sessionRoutes);
  app.route("/api", settingsRoutes);
  app.route("/api", chatRoutes);

  const launchKey = harness.broker.mintPairingToken();
  browser = await pairTestBrowser(app, origin, launchKey);
});

after(() => {
  harness?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

const req = (path: string, init: RequestInit = {}) => browser.request(path, init);
const reqJson = (method: string, path: string, body?: unknown) =>
  browser.request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe("Thinking effort metadata, clamping, and settings/chat persistence", () => {
  it("clamps requested thinking effort cleanly across model capability sets", () => {
    assert.equal(DEFAULT_THINKING_EFFORT, "medium");
    assert.equal(clampEffortForModel("max", ["low", "medium", "high"]), "high");
    assert.equal(clampEffortForModel("off", ["low", "medium", "high", "max"]), "low");
    assert.equal(clampEffortForModel("high", ["low", "medium", "high", "max"]), "high");
    assert.equal(clampEffortForModel("off", ["off", "low", "medium", "high"]), "off");
    assert.equal(clampEffortForModel("high", undefined), undefined);
    assert.equal(clampEffortForModel("high", []), undefined);
  });

  it("exposes supported thinkingLevels on Pi and Claude Code models", async () => {
    const { listProviders } = await import("../server/core/providers.ts");
    const providers = await listProviders();

    const google = providers.find((p) => p.id === "google");
    const neon = google?.models.find((m) => m.id === "gemini-4-neon");
    assert.deepEqual(neon?.thinkingLevels, ["low", "medium", "high", "max"]);

    const anthropic = providers.find((p) => p.id === "anthropic");
    const sonnet = anthropic?.models.find((m) => m.id === "claude-sonnet-5-5");
    const haiku = anthropic?.models.find((m) => m.id === "claude-haiku-5-5");
    assert.deepEqual(sonnet?.thinkingLevels, ["low", "medium", "high", "max"]);
    assert.deepEqual(haiku?.thinkingLevels, ["off", "low", "medium", "high", "max"]);

    const openai = providers.find((p) => p.id === "openai");
    const sol = openai?.models.find((m) => m.id === "gpt-6.1-sol");
    assert.deepEqual(sol?.thinkingLevels, ["low", "medium", "high", "max"]);

    const claudeCode = providers.find((p) => p.id === "claude-code");
    const ccSonnet = claudeCode?.models.find((m) => m.id === "sonnet");
    const ccHaiku = claudeCode?.models.find((m) => m.id === "haiku");
    assert.deepEqual(ccSonnet?.thinkingLevels, ["low", "medium", "high", "max"]);
    assert.deepEqual(ccHaiku?.thinkingLevels, ["low", "medium", "high"]);
  });

  it("persists defaultThinkingEffort via PATCH /api/settings and per-chat thinkingEffort via PATCH /api/chats/:id", async () => {
    // 1. Default setting updates and validates
    const badSetting = await reqJson("PATCH", "/api/settings", { defaultThinkingEffort: "turbo" });
    assert.equal(badSetting.status, 400);

    const setHigh = await reqJson("PATCH", "/api/settings", { defaultThinkingEffort: "high" });
    assert.equal(setHigh.status, 200);
    const settings = (await setHigh.json()) as { defaultThinkingEffort?: string };
    assert.equal(settings.defaultThinkingEffort, "high");

    // 2. Per-chat override updates, validates, and resets to null (default)
    const createRes = await reqJson("POST", "/api/chats", {});
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as { id: string; thinkingEffort?: string | null };
    assert.equal(created.thinkingEffort, null);

    const badChat = await reqJson("PATCH", `/api/chats/${created.id}`, { thinkingEffort: "extreme" });
    assert.equal(badChat.status, 400);

    const setMax = await reqJson("PATCH", `/api/chats/${created.id}`, { thinkingEffort: "max" });
    assert.equal(setMax.status, 200);
    const updated = (await setMax.json()) as { thinkingEffort?: string | null };
    assert.equal(updated.thinkingEffort, "max");

    const fetched = await req(`/api/chats/${created.id}`);
    assert.equal(fetched.status, 200);
    const detail = (await fetched.json()) as { chat: { thinkingEffort?: string | null } };
    assert.equal(detail.chat.thinkingEffort, "max");

    const reset = await reqJson("PATCH", `/api/chats/${created.id}`, { thinkingEffort: null });
    assert.equal(reset.status, 200);
    const cleared = (await reset.json()) as { thinkingEffort?: string | null };
    assert.equal(cleared.thinkingEffort, null);
  });
});
