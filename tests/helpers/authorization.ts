import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { Chat, ConnectedAccount } from "../../shared/types.ts";
import type { ToolSpec, ApprovalRequest } from "../../server/core/tools.ts";
import { RunSession } from "../../server/engine/session.ts";
import { LOCAL_USER, resetUser } from "../../server/store/db.ts";
import { commitConnectionPolicy, reconcileAccountGrants, setConnectionEnabled } from "../../server/connectors/connection-permissions.ts";
import type { ItfTrace } from "./quint-itf.ts";

export interface AuthorizationStep extends Record<string, unknown> {
  lastAction: string;
  deliveries: number;
  accepted: boolean;
}

export function authorizationFixture(disclosure = false) {
  const state = resetUser(LOCAL_USER);
  const gmail = state.connections.find(c => c.app === "gmail")!;
  const home: ConnectedAccount = { id: "home", label: "Home", connectedAt: 1, status: "active" };
  Object.assign(gmail, { state: "ready", live: true, readPolicy: "allow", disclosurePolicy: "trust", accounts: [{ ...home }] });
  const chat: Chat = { id: "review", title: "Review", projectId: null, createdAt: 1, updatedAt: 1, pinned: false,
    preview: "", memoryPaused: true, waiting: null, running: false, model: null, privateSources: [] };
  state.chats.push(chat);
  const deliveries: string[] = [];
  const account = () => gmail.accounts![0];
  const request: ApprovalRequest = { app: "gmail", kind: "write", title: "Update fixture", noAlways: true,
    oneTimeReason: "ungrantable-action", fields: [{ label: "Item", value: "fixture" }] };
  let destination = "fixture@example.test";
  const tool: ToolSpec = {
    targetIdentity: () => destination,
    outboundDisclosure: disclosure ? () => ({ destination, outgoing: "fixture", card: request }) : undefined,
    app: "gmail", name: "fixture_update", label: "Update", description: "Update fixture", parameters: {},
    running: () => "Updating", review: () => ({ outcome: "ask", request }),
    accountReads: () => [{ app: "gmail", accountId: account().id, connectedAt: account().connectedAt,
      label: account().label, providerScope: "me", operation: "read", args: {} }],
    run: () => {
      deliveries.push(account().id + "/" + destination);
      return { text: "Updated", summary: "Updated" };
    },
  };
  const session = new RunSession(LOCAL_USER, chat, { provider: "fixture", id: "fixture", name: "Fixture" }, [tool]);
  if (disclosure) session.recordPromptSource("notes");
  const enroll = (accounts: ConnectedAccount[]) => {
    reconcileAccountGrants(gmail, accounts);
    gmail.accounts = accounts;
  };
  async function approve() {
    const gate = session.gate("one", tool.name, {});
    await setImmediate();
    const card = session.current.parts?.find(p => p.type === "approval");
    assert.ok(card && card.type === "approval");
    assert.ok(session.decide({ partId: card.id, decision: "approve", via: "click" }));
    assert.equal(await gate, null);
  }
  function change(op: string) {
    switch (op) {
      case "unrelated": setConnectionEnabled(state.connections.find(c => c.app === "google-slides")!, false); break;
      case "replace": enroll([{ ...home, id: "work", label: "Work", connectedAt: 2 }]); break;
      case "returnHome":
      case "reconnect": enroll([]); enroll([{ ...home }]); break;
      case "revokeRestore": setConnectionEnabled(gmail, false); setConnectionEnabled(gmail, true); break;
      case "newSource": session.recordPromptSource("local-files"); break;
      case "sameSource": session.recordPromptSource("notes", false, "additional fixture"); break;
      case "untrusted": session.recordPromptSource("notes", true); break;
      case "redirect": destination = "other@example.test"; break;
      case "withdrawTrust": commitConnectionPolicy(gmail, { disclosurePolicy: "ask" }); break;
      default: assert.fail("Unknown event " + op);
    }
  }
  return { session, tool, deliveries, approve, change };
}

export async function replayAuthorization(trace: ItfTrace<AuthorizationStep>, disclosure = false) {
  const { session, tool, deliveries, approve, change } = authorizationFixture(disclosure);
  try {
    for (const [step, state] of trace.states.entries()) {
      const op = state.lastAction;
      if (op === "review") {
        assert.equal(step, 0);
        await approve();
      } else if (op === "dispatch") {
        const result = await session.execute("one", tool.name, {});
        assert.equal(!result.isError, state.accepted, result.text);
      } else change(op);
      assert.deepEqual(deliveries, Array(state.deliveries).fill("home/fixture@example.test"), "step " + step + " " + op);
    }
  } finally {
    session.stop();
  }
}
