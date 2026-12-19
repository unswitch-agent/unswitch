import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { WebApprovals } from "../server/egress/approval.ts";
import { loadQuintTraces } from "./helpers/quint-itf.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
interface ApprovalState extends Record<string, unknown> {
  lastAction: string;
  accepted: boolean;
  consumed: number;
}

for (const [index, trace] of loadQuintTraces<ApprovalState>("web_approval").entries()) {
  test("replay signed web approval " + index, t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1700000000000 });
    const approvals = new WebApprovals();
    const url = "https://example.test/send";
    const request = { url, method: "POST", headers: {}, body: "fixture" };
    const card = approvals.stage("chat", { operation: "web_request", requests: [request] });
    let consumed = 0;
    for (const [step, state] of trace.states.entries()) {
      const op = state.lastAction;
      let accepted = false;
      switch (op) {
        case "stage":
          assert.equal(step, 0);
          break;
        case "discard":
          approvals.discard(card.id);
          break;
        case "expire":
          t.mock.timers.tick(300000);
          break;
        case "badHash":
        case "approve": {
          const body = JSON.stringify({ partId: card.id, decision: "approve",
            displayedHash: hash(op === "badHash" ? "different payload" : card.details) });
          approvals.observeDecisionOutcome("/api/chats/chat/decisions", hash(body), body)?.commit();
          break;
        }
        case "consume":
        case "otherChat":
        case "otherUrl": {
          const consume = () => approvals.consume(card.id, op === "otherChat" ? "other" : "chat",
            op === "otherUrl" ? url + "/other" : url);
          if (state.accepted) {
            assert.deepEqual(consume().request, request);
            consumed++;
            accepted = true;
          } else assert.throws(consume, /fresh web consent/);
          break;
        }
        default: assert.fail("Unknown action " + op);
      }
      assert.equal(accepted, state.accepted);
      assert.equal(consumed, state.consumed);
    }
  });
}
