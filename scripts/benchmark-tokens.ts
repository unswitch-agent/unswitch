// Use the harness estimator for portable regression checks. No network or inference.
import "../tests/setup-env.mjs";
import assert from "node:assert/strict";
import { registerBuiltInPlugins } from "../plugins/index.ts";
import { registerDirectConnectors } from "../server/connectors/direct/index.ts";
import { estimateContextTokens } from "../server/engine/compaction.ts";
import { buildSystemPrompt } from "../server/engine/prompt.ts";
import { ToolCatalog } from "../server/engine/tool-catalog.ts";
import { createTurnTelemetry, measurePromptBytes } from "../server/engine/telemetry.ts";
import { LOCAL_USER, user } from "../server/store/db.ts";
import { toolsFor } from "../server/tools/resolve.ts";
import type { Chat } from "../shared/types.ts";

assert.match(process.env.UNSWITCH_DATA_DIR ?? "", /unswitch-test-data-/, "Run with npm run bench:tokens");
registerBuiltInPlugins();
registerDirectConnectors();
const state = user(LOCAL_USER);
const chat: Chat = {
  id: "bench", title: "Token benchmark", pinned: false, projectId: null, model: null,
  preview: "", memoryPaused: false, createdAt: 1, updatedAt: 1, running: false, waiting: null,
};
for (const request of ["Hello", "Search notes", "Make a spreadsheet", "Read email"]) {
  if (request === "Read email") {
    for (const app of state.connections) {
      if (app.app === "imap-mail" || app.app === "mac-calendar") app.state = "ready";
    }
  }
  const prompt = buildSystemPrompt(state, LOCAL_USER, chat, { always: [], relevant: [] });
  const specs = new Map((await toolsFor(LOCAL_USER, chat)).map(t => [t.name, t]));
  const catalog = new ToolCatalog(request);
  const estimate = (filter: boolean) => estimateContextTokens(prompt, [...specs.values()]
    .filter(t => !filter || catalog.visible(t.name))
    .map(({ name, label, description, parameters }) => ({ name, label, description, parameters })), []);
  const all = estimate(false);
  catalog.install(specs);
  const routed = estimate(true);
  const telemetry = createTurnTelemetry({
    promptBytes: measurePromptBytes([{ text: prompt, source: "instructions" }]),
    schemaBytes: JSON.stringify([...specs.values()].filter(t => catalog.visible(t.name)).map(t => t.parameters)).length,
    estimatedInputTokens: routed,
  });
  console.log(`${request}: estimated prompt + tools ${all} → ${routed} (${Math.round(100 * (1 - routed / all))}% saved, prompt ${telemetry.promptBytes.total}B, schema ${telemetry.schemaBytes}B)`);
  assert.ok(routed < all && routed <= (request === "Hello" ? 5500 : 10000), "Token budget exceeded");
}
