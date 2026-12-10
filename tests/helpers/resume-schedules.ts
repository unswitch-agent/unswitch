// A fresh runtime opens the disposable state written by audit-schedules.test.ts.
import assert from "node:assert/strict";
import { onRunCompleted } from "../../server/engine/run.ts";
import { type RunSession } from "../../server/engine/session.ts";
import { registerModelProvider } from "../../server/core/providers.ts";
import { runScheduledTaskNow } from "../../server/schedules/runner.ts";
import { LOCAL_USER, user } from "../../server/store/db.ts";

const state = user(LOCAL_USER);
const model = { id: "test", provider: "schedule-recording", name: "Recording provider" };
const sent: string[] = [];
const delivered: string[] = [];
const app = state.connections.find(c => c.app === "gmail")!;
Object.assign(app, { state: "ready", disclosurePolicy: "ask", access: "read" });
registerModelProvider({ id: model.provider, displayName: model.name, order: -1, allModels: () => [model], modelInfo: () => model,
  listInfo: async () => ({ id: model.provider, name: model.name, product: "", tagline: "", routes: [], status: "ready", models: [model] }),
  verify: async () => ({ ok: true }), completeOnce: async () => "", removeKey: async () => {},
  runTurn: async ({ session }, mode) => {
    const run = session as RunSession;
    if (!await run.reviewModelDisclosure({ prompt: mode.content })) {
      sent.push(mode.content);
      if (mode.content === "Look up the reference in the task name") {
        const tool = "recording_mail_read";
        run.specs.set(tool, { name: tool, app: "gmail", description: "Search", label: "Read mail", parameters: {}, live: true,
          running: () => "Read mail", review: () => ({ outcome: "allow", readOnly: true, sendsContent: true }),
          sources: () => ["gmail:work"], run: args => { delivered.push(String(args.query)); return { summary: "Done", text: "Done" }; } });
        const result = await run.callTool("search", tool, { query: "TR66257" });
        assert.ok(result.isError);
      }
    }
    return { failure: null };
  },
});
assert.equal(state.chats.some(c => c.id === "source"), false);
assert.equal(state.disclosureEvidence?.["legacy-run"]?.overflow, true);
for (const task of state.schedules) {
  const complete = new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
  runScheduledTaskNow(LOCAL_USER, task.id);
  await complete;
  assert.equal(task.lastRunStatus, task.name === "Clean" ? "ok" : "needs-approval", task.name);
}
assert.deepEqual(sent, ["Find the library hours"]);
assert.deepEqual(delivered, []);

// Under model sensitive: "trust" + connector disclosurePolicy: "ask", connector still blocks until trusted;
// trusting both model and connector allows Copied & Connector TR66257 to proceed without sensitivity prompts.
state.settings.modelDisclosure!.sensitive = "trust";
const connTask = state.schedules.find(t => t.name === "Connector TR66257")!;
{
  const complete = new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
  runScheduledTaskNow(LOCAL_USER, connTask.id);
  await complete;
  assert.equal(connTask.lastRunStatus, "needs-approval");
  assert.deepEqual(delivered, []);
}
app.disclosurePolicy = "trust";
const copiedTask = state.schedules.find(t => t.name === "Copied")!;
{
  const complete = new Promise<void>(resolve => { const off = onRunCompleted(() => { off(); resolve(); }); });
  runScheduledTaskNow(LOCAL_USER, copiedTask.id);
  await complete;
  assert.equal(copiedTask.lastRunStatus, "ok");
}
assert.ok(sent.includes("Find TR66257"));
