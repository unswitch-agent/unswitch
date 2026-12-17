import type { LiveChatSession } from "./live-owner.ts";
import type { LiveDesktopBrokerBridge, LiveDesktopRuntimeHooks } from "./live-stream-tools.ts";

/** Live itself never asks: starting the session approved its actions. Only a delegated task can open
 * an approval card, because connected tools follow the user's own permissions. Register each hold synchronously and serialize the corresponding broker transitions.
 * A release can only resume media after the last review closes. */
export function liveCallApprovals(
  session: LiveChatSession,
  callId: string,
  signal: AbortSignal,
  broker: LiveDesktopBrokerBridge,
  hooks: LiveDesktopRuntimeHooks,
  publish: () => void,
  stop: (reason: string) => Promise<boolean>,
) {
  // The delegated run may open multiple cards under one Live function call.
  let reviews = 0;
  let ended = false;
  const setWaiting = (waiting: boolean): Promise<void> => {
    if (session.abort.signal.aborted) return Promise.resolve();
    const holds = session.approvalHolds;
    if (waiting) {
      if (ended || signal.aborted) return session.approvalQueue;
      reviews++;
      if (reviews > 1) return session.approvalQueue;
      holds.add(callId);
      if (holds.size > 1) return session.approvalQueue;
      session.frames?.suspend();
      session.mediaGeneration++;
      session.approvalPaused = true;
      hooks.onApprovalWaiting?.(session.chatId, true);
      publish();
    } else {
      if (reviews === 0) return session.approvalQueue;
      reviews = ended ? 0 : reviews - 1;
      if (reviews || !holds.delete(callId) || holds.size) return session.approvalQueue;
    }
    session.approvalQueue = session.approvalQueue.then(async () => {
      if (session.abort.signal.aborted || (!waiting && holds.size)) return;
      const state = await broker.setPaused(session.sessionId, {
        approvalPaused: waiting, ...(waiting ? { reason: "approval_pending" } : {}),
      }).catch(() => null);
      if (session.abort.signal.aborted) return;
      if (!state || state.approvalPaused !== waiting) {
        await stop(waiting ? "approval_pause_failed" : "approval_resume_failed");
        return;
      }
      if (!waiting && !holds.size) {
        session.approvalPaused = false;
        hooks.onApprovalWaiting?.(session.chatId, false);
        if (state.paused) session.paused = true;
        else session.frames?.schedule();
        publish();
      }
    });
    return session.approvalQueue;
  };

  const endDelegation = () => {
    // Cancellation or an exception can end a run before its last decision callback.
    ended = true;
    return setWaiting(false);
  };
  return { setWaiting, endDelegation };
}
