import { translator } from "../../shared/messages.ts";
import type { Chat } from "../../shared/types.ts";
import { getBrokerClient } from "../broker/client.ts";
import { user } from "../store/db.ts";
import { liveTodayScope } from "../today/store.ts";
import { prepareAndPersistEffect, settleEffectOutcome } from "./effects.ts";
import { createJobOccurrence, goalJobId, syncJobDefinitions, updateJobOccurrence } from "./store.ts";

export function prepareDelivery(userId: string, chat: Chat, payload: unknown) {
  const state = user(userId);
  const action = liveTodayScope(state, chat)?.action;
  if (action?.kind !== "send") return;
  const goal = state.today?.goals.find(g => g.lastChatId === chat.id);
  if (!goal || goal.actionStatus) throw new Error("No pending delivery.");
  syncJobDefinitions(userId);
  const run = createJobOccurrence(userId, goalJobId(goal.id), "delivery", {
    initialState: "running", sourceChatId: chat.id,
  });
  if (!run?.created || run.blockedReason) throw new Error("Check the previous submission before continuing.");
  const result = prepareAndPersistEffect(userId, {
    runId: run.occurrence.runId, stepId: "today-send", operationClass: "non-repeatable",
    accountId: action.accountId, targetRef: action.target, payload,
  });
  if (!result.ok) throw new Error(result.reason);
  return result.effect;
}

export function finishDelivery(userId: string, effectId: string, confirmed: boolean) {
  const effect = settleEffectOutcome(userId, effectId, confirmed ? {
    state: "verified", verificationClaim: "submitted-not-delivery", verificationMethod: "provider-acceptance",
  } : { state: "uncertain", verificationClaim: "none" });
  if (!confirmed || !effect) return;
  const state = user(userId);
  const run = state.jobs?.occurrences.find(o => o.runId === effect.runId);
  const goal = state.today?.goals.find(g => goalJobId(g.id) === run?.jobId && g.lastChatId === run?.sourceChatId);
  if (goal && (goal.actionStatus === "pending" || goal.actionStatus === "uncertain")) {
    goal.actionStatus = "confirmed";
    goal.progress = translator(state.settings.locale)("today.submitted");
    if (goal.status === "needs-input") goal.status = "review";
  }
  if (run?.state === "running" || run?.state === "uncertain") {
    updateJobOccurrence(userId, run.runId, { revision: run.revision }, occ => {
      occ.summary = translator(state.settings.locale)("today.submitted");
      return { nextState: "completed", actorClass: "worker", reasonCode: "submitted-not-delivery" };
    });
  }
}

export async function recoverDelivery(userId: string, runId: string,
  probe = (accountId: string, effectId: string) => getBrokerClient().call<boolean>("direct.submissionAccepted", { accountId, effectId })) {
  const state = user(userId);
  const run = state.jobs?.occurrences.find(o => o.runId === runId);
  const effect = state.jobs?.effects.find(e => e.runId === runId && e.stepId === "today-send");
  if (!effect?.accountId || run?.quarantined || run?.state !== "uncertain") return;
  const accepted = effect.state === "verified" || await probe(effect.accountId, effect.effectId);
  // Any job change replaces the records, so look at them again after the wait.
  if (accepted === true && state === user(userId) && state.jobs?.occurrences.some(o => o.runId === runId && o.state === "uncertain") &&
      state.jobs.effects.some(e => e.effectId === effect.effectId)) {
    finishDelivery(userId, effect.effectId, true);
  }
}
