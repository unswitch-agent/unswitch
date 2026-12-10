import type { Chat } from "../../shared/types.ts";
import type { ToolSpec } from "../../server/core/tools.ts";
import { RunSession } from "../../server/engine/session.ts";
import { LOCAL_USER, user } from "../../server/store/db.ts";

/** Count actual fixture deliveries through the same unattended gates used after a restart. */
export async function permissionDeliveries() {
  const chat = user(LOCAL_USER).chats.find(c => c.id === "grants")!;
  const model = { provider: "fixture", id: "fixture", name: "Fixture" };
  const sent: string[] = [];
  const sessionFor = (name: string, tools: ToolSpec[], base: Chat = chat) =>
    new RunSession(LOCAL_USER, { ...base, id: "probe-" + name, privateSources: [] }, model, tools, { unattended: true });
  const modelSession = sessionFor("model", []);
  if (!await modelSession.reviewModelDisclosure({ prompt: "Water the plants" }, undefined, false, ["memory"])) sent.push("model");
  modelSession.stop();
  for (const id of ["notes", "gmail"] as const) {
    const tool: ToolSpec = { name: "probe_" + id, app: id, scheduledConnector: id, description: "Read a fixture", label: "Read fixture", parameters: {},
      running: () => "Reading", review: () => ({ outcome: "allow", readOnly: true }),
      accountReads: id === "gmail" ? () => [{ app: "gmail", accountId: "work", providerScope: "me", connectedAt: 1,
        label: "Work", operation: "read", args: {} }] : undefined,
      run: () => { sent.push(id); return { text: "Read", summary: "Read" }; } };
    const session = sessionFor(id, [tool]);
    await session.callTool("read", tool.name, {});
    session.stop();
  }
  return sent;
}
