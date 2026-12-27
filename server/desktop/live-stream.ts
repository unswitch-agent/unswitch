import { randomUUID } from "node:crypto";
import { executeLiveAgentDelegation, getLiveAgentBridge, type LiveAgentBridge } from "./live-agent-bridge.ts";
import { liveCallApprovals } from "./live-approvals.ts";
import { LiveToolProgress } from "./live-progress.ts";
import { LiveHistory, liveFailureGuidance } from "./live-history.ts";
import { liveOwner, type LiveOwner, type LiveChatSession } from "./live-owner.ts";
import { liveChatProblem, releaseLiveChat, reserveLiveChat } from "./live-eligibility.ts";
import { isRunning } from "../engine/run.ts";
import { LiveFrameLoop, type LiveView } from "./live-frames.ts";
import { LiveViewNotes } from "./live-view-notes.ts";
import { recordDesktopStepTiming } from "./telemetry.ts";
import type { LiveDesktopStateSnapshot, LiveDesktopStreamEvent } from "../../shared/types.ts";
import {
  GEMINI_LIVE_MIN_VIDEO_INTERVAL_MS, normalizeThinkingLevel, validateLiveWindowIds, validateSelectedApps,
  type GeminiLiveFunctionCall, type GeminiLiveFunctionResponse, type GeminiLiveServerEvent, type GeminiLiveThinkingLevel,
} from "../broker/gemini-live-protocol.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { LOCAL_USER } from "../store/db.ts";
import { isBlockedAppName, isBlockedBundleId } from "./guardrails.ts";
import {
  buildLiveDesktopSnapshot, defaultBrokerBridge, validateLiveDesktopCall,
  LIVE_DESKTOP_FUNCTION_DECLARATIONS, unavailableHooks,
  type LiveDesktopBrokerBridge, type LiveDesktopRuntimeHooks,
  type LiveDesktopSelectableApp, type LiveDesktopToolExecOutcome,
} from "./live-stream-tools.ts";
import { isLocalVoiceHeld, setVoiceDesktopHold } from "./voice-hold.ts";

export type { LiveDesktopBrokerBridge, LiveDesktopCapturedFrame, LiveDesktopRuntimeHooks, LiveDesktopSelectableApp } from "./live-stream-tools.ts";

export interface LiveDesktopStartOptions {
  consentConfirmed: boolean;
  allowCommits?: boolean;
  windowIds?: string[];
  allowDelegation?: boolean;
  shareResults?: boolean;
  selectedApps: string[];
  thinkingLevel?: GeminiLiveThinkingLevel;
  voiceName?: string;
}

export interface LiveDesktopControllerOptions {
  broker?: LiveDesktopBrokerBridge;
  hooks?: LiveDesktopRuntimeHooks;
  agentBridge?: LiveAgentBridge;
  emitEvent?: (userId: string, event: LiveDesktopStreamEvent) => void;
  inactivityMs?: number;
  frameIntervalMs?: number;
}

export class LiveDesktopController {
  private readonly closing = new Map<string, Promise<void>>();
  private readonly sessions = new Map<string, LiveChatSession>();
  private broker: LiveDesktopBrokerBridge;
  private hooks: LiveDesktopRuntimeHooks;
  private readonly agentBridge?: LiveAgentBridge;
  private readonly emitEvent: (userId: string, event: LiveDesktopStreamEvent) => void;
  private readonly inactivityMs: number;
  private readonly frameIntervalMs: number;

  constructor(opts: LiveDesktopControllerOptions = {}) {
    const isTest = process.env.NODE_ENV === "test";
    if (!isTest && (opts.broker || opts.agentBridge || opts.emitEvent || opts.inactivityMs !== undefined || opts.frameIntervalMs !== undefined)) {
      throw new Error("LiveDesktopController test overrides are only allowed when NODE_ENV is test.");
    }
    this.broker = opts.broker ?? defaultBrokerBridge;
    this.hooks = opts.hooks ?? unavailableHooks;
    this.agentBridge = opts.agentBridge;
    this.emitEvent = opts.emitEvent ?? ((_uid, event) => {
      const chatId = event.kind === "state" ? event.state.chatId : event.chatId;
      this.sessions.get(chatId)?.owner?.send(event);
    });
    this.inactivityMs = opts.inactivityMs ?? 5 * 60_000;
    this.frameIntervalMs = isTest && opts.frameIntervalMs !== undefined
      ? Math.max(20, opts.frameIntervalMs)
      : GEMINI_LIVE_MIN_VIDEO_INTERVAL_MS;
  }

  registerHooks(hooks: LiveDesktopRuntimeHooks): void {
    this.hooks = hooks;
  }

  hasSession(chatId: string): boolean {
    return this.sessions.has(chatId);
  }

  ownsSession(chatId: string, browserId: string | undefined, token: unknown): boolean {
    const owner = liveOwner(browserId, token);
    return !!owner && this.sessions.get(chatId)?.owner === owner;
  }

  snapshot(chatId: string): LiveDesktopStateSnapshot {
    const active = this.sessions.get(chatId);
    return buildLiveDesktopSnapshot(
      chatId,
      active ? {
        ...active, hasFrames: Boolean(active.frames), stalled: active.progress.stalled,
        historyId: active.history.id, lastActivity: active.history.last,
      } : undefined,
    );
  }

  private publishState(chatId: string): void {
    const session = this.sessions.get(chatId);
    if (session?.frames) this.hooks.onSharingState?.(chatId,
      session.paused || session.approvalPaused ? "paused" : session.phase === "live" ? "sharing" : "reconnecting");
    this.emitEvent(LOCAL_USER, { kind: "state", state: this.snapshot(chatId) });
  }

  async status(chatId: string | null): Promise<{
    available: boolean;
    enabled: boolean;
    hasGoogleKey: boolean;
    hostEnabled: boolean;
    model: string;
    blockedReason?: string;
    permissionWarning?: string;
    session: LiveDesktopStateSnapshot;
  }> {
    const brokerStatus = await this.broker.status();
    const enabled = this.hooks.isEnabled();
    const eligibilityError = liveChatProblem(chatId, true);
    const available = enabled && brokerStatus.available && !eligibilityError;
    const blockedReason =
      eligibilityError ??
      (!enabled
        ? "Enable Live Desktop streaming in Skills → Computer Use & Fast-Forward first."
        : !brokerStatus.hasGoogleKey
          ? "Connect a Google Gemini API key in Settings first."
          : !brokerStatus.hostEnabled
            ? "Confirm Live Desktop streaming in host permissions first."
            : undefined);
    const permissionWarning = available
      ? await this.hooks.checkCapturePermissions?.().catch(() => undefined)
      : undefined;
    return {
      available,
      enabled,
      hasGoogleKey: brokerStatus.hasGoogleKey,
      hostEnabled: brokerStatus.hostEnabled,
      model: brokerStatus.model,
      ...(blockedReason ? { blockedReason } : {}),
      ...(permissionWarning ? { permissionWarning } : {}),
      session: buildLiveDesktopSnapshot(chatId ?? ""),
    };
  }

  async listSelectableApps(chatId: string | null, signal?: AbortSignal): Promise<LiveDesktopSelectableApp[]> {
    const problem = liveChatProblem(chatId, !chatId);
    if (problem) throw new Error(problem);
    if (!this.hooks.isEnabled() || !(await this.broker.status()).hostEnabled) {
      throw new Error("Live Desktop streaming is turned off or paused in Settings.");
    }
    signal?.throwIfAborted();
    const blocked = this.hooks.getBlockedApps();
    const raw = await this.hooks.listSelectableApps(chatId, signal);
    return raw.filter(
      (item) =>
        item.app.trim().length > 0 &&
        !isBlockedAppName(item.app, blocked) &&
        !isBlockedBundleId(item.app, blocked) &&
        !item.app.toLowerCase().includes("unswitch"),
    );
  }

  async start(chatId: string, opts: LiveDesktopStartOptions, source?: { owner: LiveOwner; sessionId: string; signal: AbortSignal }): Promise<LiveDesktopStateSnapshot> {
    if (!source && this.broker === defaultBrokerBridge) throw new Error("A connected local tab is required.");
    if (!this.hooks.isEnabled()) throw new Error("Live Desktop streaming is turned off or paused in Settings.");
    const eligibilityError = liveChatProblem(chatId);
    if (eligibilityError) throw new Error(eligibilityError);
    if (opts.allowCommits === true) throw new Error("Live submissions require manual action.");
    if (opts.consentConfirmed !== true) {
      throw new Error("Explicit per-session consent is required before starting Live Desktop streaming.");
    }
    const selectedApps = validateSelectedApps(opts.selectedApps, this.hooks.getBlockedApps());
    const windowIds = validateLiveWindowIds(opts.windowIds);
    const thinkingLevel = normalizeThinkingLevel(opts.thinkingLevel);
    const allowDelegation = opts.allowDelegation === true;
    const shareResults = allowDelegation && opts.shareResults === true;

    const brokerStatus = await this.broker.status();
    if (!brokerStatus.hostEnabled) {
      throw new Error("Live Desktop streaming has not been confirmed in host permissions.");
    }
    if (!brokerStatus.hasGoogleKey) {
      throw new Error("Connect a Google Gemini API key in Settings before starting Live Desktop streaming.");
    }

    await Promise.all(this.closing.values());
    if (this.sessions.size) throw new Error("Stop the active Live Desktop session first.");
    source?.owner.signal.throwIfAborted();
    source?.signal.throwIfAborted();

    const sessionId = source?.sessionId ?? `glive_${randomUUID()}`;
    const abort = new AbortController();
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const session: LiveChatSession = {
      history: new LiveHistory(chatId),
      owner: source?.owner,
      chatId,
      sessionId,
      selectedApps, windowIds,
      allowDelegation, shareResults,
      selectedAppsLower: new Set(selectedApps.map((a) => a.toLowerCase())),
      thinkingLevel,
      phase: "connecting",
      paused: false,
      approvalPaused: false,
      videoFramesSent: 0,
      startedAt: Date.now(),
      abort,
      holdSequence: 0,
      mediaGeneration: 1,
      progress: new LiveToolProgress(),
      view: new LiveViewNotes(),
      calls: new Map(),
      seenIds: new Set(),
      approvalHolds: new Set(),
      approvalQueue: Promise.resolve(),
      delegationActive: false,
      cancelledIds: new Set(),
      completedByCallId: new Map(),
      toolQueue: Promise.resolve(),
      resolveReady,
      rejectReady,
      readySettled: false,
    };
    // The broker status check yielded. Recheck and reserve without another await
    // so a concurrent ordinary send can never share the Live chat.
    if (isRunning(chatId)) throw new Error("A chat turn is active. Wait for it to finish or stop it before starting Live Desktop.");
    reserveLiveChat(chatId);
    this.sessions.set(chatId, session);
    const lost = () => {
      if (this.sessions.get(chatId) === session) void this.stop(chatId, "owner_disconnected").catch(() => undefined);
    };
    source?.owner.signal.addEventListener("abort", lost, { once: true, signal: abort.signal });
    source?.signal.addEventListener("abort", lost, { once: true, signal: abort.signal });
    this.publishState(chatId);

    let systemInstructions: string | undefined;
    try {
      abort.signal.throwIfAborted();
      await this.hooks.beforeConnect?.(chatId, abort.signal);
      abort.signal.throwIfAborted();
      const bridge = this.agentBridge ?? getLiveAgentBridge();
      systemInstructions = allowDelegation ? await bridge?.describeCapabilities(chatId).catch(() => undefined) : undefined;
      abort.signal.throwIfAborted();
      if (liveChatProblem(chatId) || !this.hooks.isEnabled()) throw new Error("Live Desktop is no longer available.");
    } catch (err) {
      this.cleanupSession(session, "setup_failed");
      throw err;
    }
    const sessionRun = this.broker.runSession(
      {
        sessionId,
        chatId,
        selectedApps, windowIds, allowCommits: false, allowDelegation, shareResults,
        thinkingLevel,
        ...(opts.voiceName ? { voiceName: opts.voiceName } : {}),
        ...(systemInstructions ? { systemInstructions } : {}),
        functionDeclarations: LIVE_DESKTOP_FUNCTION_DECLARATIONS.filter(fn => allowDelegation || fn.name !== "run_agent_task"),
      },
      (event) => this.handleBrokerEvent(session, event),
      abort.signal,
    );

    void sessionRun
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!session.readySettled) {
          session.readySettled = true;
          session.rejectReady(err instanceof Error ? err : new Error(msg));
        }
        if (this.sessions.get(chatId) === session) {
          session.error = msg;
          this.cleanupSession(session, "error");
        }
      })
      .then(() => {
        if (!session.readySettled) {
          session.readySettled = true;
          session.rejectReady(new Error("Live Desktop session ended before connecting."));
        }
        if (this.sessions.get(chatId) === session) {
          this.cleanupSession(session, "closed");
        }
      });

    await readyPromise;
    try {
      abort.signal.throwIfAborted();
      await this.hooks.onSessionStarted?.(chatId, session.selectedApps, sessionId, abort.signal, windowIds);
      abort.signal.throwIfAborted();
      session.frames = new LiveFrameLoop({
        chatId, sessionId, selectedApps, windowIds, selectedAppsLower: session.selectedAppsLower, signal: abort.signal,
        hooks: this.hooks, broker: this.broker, intervalMs: this.frameIntervalMs,
        canStream: () => !session.progress.stalled && this.canStream(session),
        onStatus: (reason) => {
          if (abort.signal.aborted) return;
          const nextSharing = reason ? undefined : session.videoSharingApp;
          if (session.videoPausedReason === reason && session.videoSharingApp === nextSharing) return;
          session.videoPausedReason = reason;
          session.videoSharingApp = nextSharing;
          this.publishState(chatId);
        },
        onView: (view) => {
          if (view.paused === undefined) {
            const changed = session.videoFramesSent === 0 || session.videoSharingApp !== view.app;
            session.videoFramesSent++;
            session.videoSharingApp = view.app;
            if (changed) this.publishState(chatId);
          }
          this.noteView(session, view);
        },
      });
      recordDesktopStepTiming({ tool: "live_setup", outcome: "ok", durations: { liveSetupMs: Date.now() - session.startedAt } });
      session.frames.schedule();
      this.armInactivityPause(session);
      this.publishState(chatId);
      source?.signal.removeEventListener("abort", lost);
      return this.snapshot(chatId);
    } catch (err) {
      if (this.sessions.get(chatId) === session) await this.stop(chatId, "setup_failed");
      throw err;
    }
  }

  private noteView(session: LiveChatSession, view: LiveView): void {
    const busy = (session.speaking && isLocalVoiceHeld(session.chatId)) || session.calls.size > 0 || !this.canStream(session);
    const note = session.view.next(view, !busy);
    if (note === undefined) return;
    void this.broker
      .sendClientContent(session.sessionId, { text: wrapUntrusted("desktop", note, "the live picture"), turnComplete: false })
      .catch(() => undefined);
  }

  private look(session: LiveChatSession, call: GeminiLiveFunctionCall, signal: AbortSignal): Promise<LiveDesktopToolExecOutcome> {
    const windowId = typeof call.args.window_id === "string" ? call.args.window_id.trim() : undefined;
    const aimed = this.hooks.aimCapture ? this.hooks.aimCapture(session.chatId, windowId) : windowId === undefined;
    return session.view.look(session.frames, aimed, signal);
  }

  private handleBrokerEvent(session: LiveChatSession, event: GeminiLiveServerEvent): void {
    if (this.sessions.get(session.chatId) !== session || event.sessionId !== session.sessionId) return;
    const finished = session.thinkingLevel === "minimal"
      ? event.kind === "turnComplete"
      : event.kind === "interactionStatus" && event.status === "IDLE";
    if (finished && session.turnStartedAt !== undefined && !session.calls.size) {
      recordDesktopStepTiming({ tool: "live_turn", outcome: "ok", durations: { liveTurnMs: performance.now() - session.turnStartedAt } });
      session.turnStartedAt = undefined;
      session.lastActionAt = undefined;
    }

    if (
      event.kind === "audio" ||
      event.kind === "outputTranscription" ||
      event.kind === "toolCall" ||
      (event.kind === "interactionStatus" && event.status === "IN_PROGRESS")
    ) {
      session.view.replying = true;
    } else if (finished || event.kind === "interrupted") {
      session.view.replying = false;
    }

    switch (event.kind) {
      case "setupComplete":
        if (!session.readySettled) {
          session.readySettled = true;
          session.resolveReady();
        }
        return;
      case "state":
        if (session.phase === "live" && event.state !== "live" && !session.paused && !session.approvalPaused) session.mediaGeneration++;
        session.phase = event.state;
        if (typeof event.paused === "boolean") session.paused = event.paused;
        if (typeof event.approvalPaused === "boolean") session.approvalPaused = event.approvalPaused || session.approvalHolds.size > 0;
        if (event.state === "closed") {
          this.cleanupSession(session, event.reason ?? "closed");
          return;
        }
        if (event.state === "live") session.frames?.schedule();
        else session.frames?.suspend();
        this.publishState(session.chatId);
        return;
      case "audio":
        if (session.progress.stalled || !this.canStream(session)) return;
        this.emitEvent(LOCAL_USER, {
          kind: "audio",
          chatId: session.chatId,
          sessionId: session.sessionId,
          data: event.data,
          mimeType: event.mimeType,
        });
        return;
      case "inputTranscription":
      case "outputTranscription":
        if (event.kind === "inputTranscription" && event.text.trim() && this.canStream(session)) this.armInactivityPause(session);
        this.emitEvent(LOCAL_USER, {
          kind: "transcript",
          chatId: session.chatId,
          sessionId: session.sessionId,
          role: event.kind === "inputTranscription" ? "user" : "assistant",
          text: event.text,
          finished: event.finished,
        });
        return;
      case "interrupted":
        if (session.calls.size) this.handleToolCallCancellation(session, [...session.calls.keys()]);
        this.emitEvent(LOCAL_USER, { kind: "interrupted", chatId: session.chatId, sessionId: session.sessionId });
        return;
      case "turnComplete":
        this.emitEvent(LOCAL_USER, { kind: "turnComplete", chatId: session.chatId, sessionId: session.sessionId });
        return;
      case "interactionStatus":
        this.emitEvent(LOCAL_USER, {
          kind: "interactionStatus",
          chatId: session.chatId,
          sessionId: session.sessionId,
          status: event.status,
        });
        return;
      case "toolCall":
        this.enqueueToolCalls(session, event.functionCalls);
        return;
      case "toolCallCancellation":
        this.handleToolCallCancellation(session, event.ids);
        return;
      case "error":
        session.error = event.message;
        this.emitEvent(LOCAL_USER, {
          kind: "error",
          chatId: session.chatId,
          sessionId: session.sessionId,
          message: event.message,
        });
        this.publishState(session.chatId);
        return;
      default:
        return;
    }
  }

  private canStream(session: LiveChatSession): boolean {
    if (this.sessions.get(session.chatId) !== session || !session.frames || session.phase !== "live" ||
        session.paused || session.approvalPaused || session.approvalHolds.size) return false;
    if (!this.hooks.isEnabled() || liveChatProblem(session.chatId)) {
      void this.stop(session.chatId, "disabled");
      return false;
    }
    return true;
  }

  private enqueueToolCalls(session: LiveChatSession, calls: readonly GeminiLiveFunctionCall[]): void {
    if (!this.canStream(session)) return;
    const progress = session.progress;
    if (progress.stalled) {
      // Resolve delayed calls here, before a new voice hold could make them runnable.
      const rejected = progress.rejectLateCalls(calls, session.seenIds, session.cancelledIds);
      if (!rejected) return;
      void this.broker.sendToolResponse(session.sessionId, rejected.responses).catch(() => null).then(() => {
        if (rejected.pause && session.progress === progress && this.canStream(session)) {
          return this.pause(session.chatId, "no_progress").catch(() => this.stop(session.chatId, "pause_failed"));
        }
      });
      return;
    }
    for (const incoming of calls) {
      // Queue our own immutable-by-ownership copy. The caller cannot change arguments during a review.
      const call = structuredClone(incoming);
      if (session.seenIds.has(call.id) || session.cancelledIds.has(call.id)) continue;
      session.seenIds.add(call.id);
      const controller = new AbortController();
      const queuedAt = performance.now();
      session.calls.set(call.id, { name: call.name, controller });
      const runNonBlockingDelegation = call.name === "run_agent_task";
      if (runNonBlockingDelegation) {
        void this.runSingleToolCall(session, call, controller.signal, queuedAt)
          .catch(() => undefined)
          .finally(() => { session.calls.delete(call.id); });
      } else {
        session.toolQueue = session.toolQueue
          .then(() => this.runSingleToolCall(session, call, controller.signal, queuedAt))
          .catch(() => undefined)
          .finally(() => { session.calls.delete(call.id); });
      }
    }
  }

  private async runSingleToolCall(session: LiveChatSession, call: GeminiLiveFunctionCall, signal: AbortSignal, queuedAt: number): Promise<void> {
    if (signal.aborted || !this.canStream(session) || session.cancelledIds.has(call.id)) return;
    const started = performance.now();
    const pending = session.calls.get(call.id);
    if (pending) pending.started = true;
    const progress = session.progress;
    const checked = validateLiveDesktopCall(call);
    const dispatch = checked.ok ? checked.dispatch : undefined;
    const valid = checked.ok;
    const target = typeof call.args.app === "string" ? call.args.app.trim() : undefined;
    const blocked = this.hooks.getBlockedApps();
    const outside = target && (!session.selectedAppsLower.has(target.toLowerCase()) ||
      isBlockedAppName(target, blocked) || isBlockedBundleId(target, blocked) || target.toLowerCase().includes("unswitch"));
    const { setWaiting, endDelegation } = liveCallApprovals(
      session, call.id, signal, this.broker, this.hooks,
      () => this.publishState(session.chatId),
      (reason) => this.stop(session.chatId, reason),
    );

    const isDelegation = dispatch === "delegate";
    const holdFrames = dispatch === "action";
    let outcome: LiveDesktopToolExecOutcome;
    try {
      if (!checked.ok) throw new Error(checked.reason);
      if (outside) throw new Error("Choose an app selected for this Live Desktop session.");
      if (holdFrames) session.frames?.beginAction();
      if (isDelegation) {
        if (!session.allowDelegation) throw new Error("Delegation is off for this session.");
        if (session.delegationActive) {
          outcome = { ok: false, isError: true, summary: "Delegated task already running", output: "Wait for the current delegated task to finish before starting another." };
        } else {
          session.delegationActive = true;
          try {
            const generation = session.mediaGeneration;
            outcome = await executeLiveAgentDelegation({
              chatId: session.chatId,
              call,
              selectedApps: session.selectedApps,
              windowIds: session.windowIds,
              shareResults: session.shareResults,
              hooks: this.hooks,
              bridge: this.agentBridge,
              canDispatch: () => generation === session.mediaGeneration && this.canStream(session),
              onPromptWaiting: setWaiting,
              signal,
            });
          } finally {
            await endDelegation();
            session.delegationActive = false;
          }
        }
      } else {
        outcome = dispatch === "capture"
          ? await this.look(session, call, signal)
          : await this.hooks.reviewAndExecuteTool(session.chatId, call, {
              selectedApps: session.selectedApps,
              canDispatch: () => this.canStream(session),
              signal,
            });
      }
    } catch (err) {
      outcome = {
        ok: false,
        issue: !valid ? "invalid" : outside ? "unselected" : isDelegation ? "unavailable" : "failed",
        output: isDelegation ? "Delegated task unavailable." : err instanceof Error ? err.message : "Desktop action failed.",
        summary: "Desktop action failed",
        isError: true,
      };
    }
    if (holdFrames) session.frames?.endAction(outcome.mutated === true);

    if (this.sessions.get(session.chatId) !== session || session.abort.signal.aborted) return;

    const finished = performance.now();
    if (pending) pending.recorded = true;
    const activity = session.history.record(call.name, signal.aborted && !outcome.mutated
      ? { ok: false, issue: "interrupted", tabAttempt: outcome.tabAttempt }
      : outcome);
    this.publishState(session.chatId);
    recordDesktopStepTiming({
      tool: valid ? call.name : "live_invalid_call", outcome: outcome.ok ? "ok" : "error",
      durations: {
        liveQueueMs: started - queuedAt,
        liveToolMs: finished - started,
        liveActionIntervalMs: outcome.mutated && session.lastActionAt !== undefined ? finished - session.lastActionAt : undefined,
      },
    });
    if (outcome.mutated) {
      session.lastActionAt = finished;
      this.emitEvent(LOCAL_USER, { kind: "action", chatId: session.chatId, sessionId: session.sessionId });
      session.completedByCallId.set(call.id, { name: call.name, summary: outcome.summary, reported: false });
    }

    if (!this.canStream(session)) return;
    if (session.cancelledIds.has(call.id)) {
      await this.reportCompletedAfterCancel(session, call.id);
      return;
    }

    const progressHint = progress.record(call, outcome);
    const guidance = progress.stalled ? progressHint : liveFailureGuidance(activity) ?? progressHint;
    const response: GeminiLiveFunctionResponse = {
      id: call.id,
      name: call.name,
      response: {
        ok: outcome.ok,
        ...(activity.issue ? { issue: activity.issue } : {}),
        ...(guidance ? { guidance } : {}),
        output: wrapUntrusted("desktop", outcome.output || outcome.summary, "live desktop tool result"),
      },
    };
    const stalled = session.progress === progress && progress.stalled;
    const responses = [response];
    if (stalled) {
      // Also resolve calls queued in the same provider turn. No queued action
      // can run between this reply and the pause because dispatch is serial.
      for (const [id, pending] of session.calls) {
        if (id === call.id || pending.controller.signal.aborted) continue;
        pending.controller.abort();
        // A delegated task runs beside the queue, so it can be under way here.
        const error = pending.started
          ? "Stopped while running. Part of it may have completed; check before repeating."
          : "Not run. Automation paused.";
        responses.push({ id, name: pending.name, response: { ok: false, error } });
      }
    }
    const sent = await this.broker.sendToolResponse(session.sessionId, responses).catch(() => null);
    if (stalled && session.progress === progress && !signal.aborted && this.canStream(session)) {
      await this.pause(session.chatId, "no_progress").catch(() => this.stop(session.chatId, "pause_failed"));
      return;
    }
    if (sent && sent.skippedCancelledIds.includes(call.id)) {
      await this.reportCompletedAfterCancel(session, call.id);
    }
  }

  private async reportCompletedAfterCancel(session: LiveChatSession, callId: string): Promise<void> {
    const completed = session.completedByCallId.get(callId);
    if (!completed || completed.reported) return;
    completed.reported = true;
    await this.broker
      .sendClientContent(session.sessionId, {
        text: `Do not repeat actions completed before the interruption unless asked.\n${wrapUntrusted("desktop", completed.summary, "desktop progress")}`,
        turnComplete: false,
      })
      .catch(() => undefined);
  }

  private handleToolCallCancellation(session: LiveChatSession, ids: readonly string[]): void {
    const completedSummaries: string[] = [];
    for (const id of ids) {
      session.cancelledIds.add(id);
      session.calls.get(id)?.controller.abort();
      const completed = session.completedByCallId.get(id);
      if (completed && !completed.reported) {
        completed.reported = true;
        completedSummaries.push(completed.summary);
      }
    }
    // A provider interruption can arrive while the user's correction is still
    // being spoken. Release physical inputs without dropping the speech hold.
    const held = !session.paused && session.speaking === true && isLocalVoiceHeld(session.chatId);
    void setVoiceDesktopHold(session.chatId, held, { cancelActive: true }).catch(() => undefined);
    void Promise.resolve(this.hooks.onReleaseInputs?.(session.chatId)).catch(() => undefined);
    if (completedSummaries.length > 0 && this.canStream(session)) {
      void this.broker
        .sendClientContent(session.sessionId, {
          text: `Do not repeat actions completed before the interruption unless asked.\n${wrapUntrusted("desktop", completedSummaries.join("\n").slice(0, 7500), "desktop progress")}`,
          turnComplete: false,
        })
        .catch(() => undefined);
    }
    this.publishState(session.chatId);
  }

  async hold(chatId: string, sessionId: string, mediaGeneration: number, held: boolean, sequence: number): Promise<{ accepted: boolean }> {
    const session = this.sessions.get(chatId);
    if (!session || session.sessionId !== sessionId || mediaGeneration !== session.mediaGeneration || !this.canStream(session) ||
        !Number.isSafeInteger(sequence) || sequence <= session.holdSequence) return { accepted: false };
    session.holdSequence = sequence;
    if (held && (!session.speaking || !isLocalVoiceHeld(chatId))) {
      const stalled = session.progress.stalled;
      session.progress = new LiveToolProgress();
      this.armInactivityPause(session);
      this.hooks.onInstruction?.(chatId);
      if (stalled) {
        session.frames?.schedule();
        this.publishState(chatId);
      }
      session.turnStartedAt ??= performance.now();
    }
    session.speaking = held;
    session.view.heard();
    const result = await setVoiceDesktopHold(chatId, held);
    return { accepted: result.held === held };
  }

  async sendAudio(chatId: string, input: { sessionId: string; mediaGeneration: number; dataBase64: string; mimeType?: string }): Promise<{ accepted: boolean; reason?: string }> {
    const session = this.sessions.get(chatId);
    if (!session) return { accepted: false, reason: "closed" };
    if (input.sessionId !== session.sessionId) return { accepted: false, reason: "stale_session" };
    if (!this.canStream(session)) {
      return { accepted: false, reason: session.approvalPaused ? "approval_paused" : "paused" };
    }
    if (input.mediaGeneration !== session.mediaGeneration) return { accepted: false, reason: "stale_audio" };
    return this.broker.sendAudio(session.sessionId, { dataBase64: input.dataBase64, mimeType: input.mimeType });
  }

  // Only user speech, starting and explicit resume renew this clock. Silent PCM,
  // frames, model output, reconnects and tab heartbeats provide no evidence of supervision.
  private armInactivityPause(session: LiveChatSession): void {
    clearTimeout(session.inactivityTimer);
    if (session.paused || session.abort.signal.aborted) return;
    session.inactivityTimer = setTimeout(() => {
      if (this.sessions.get(session.chatId) !== session || session.paused) return;
      void this.pause(session.chatId, "inactivity").catch(() => {
        if (this.sessions.get(session.chatId) === session) return this.stop(session.chatId, "pause_failed");
      });
    }, this.inactivityMs).unref();
  }

  async pause(chatId: string, reason = "user_paused"): Promise<LiveDesktopStateSnapshot> {
    const session = this.sessions.get(chatId);
    if (!session) return this.snapshot(chatId);
    clearTimeout(session.inactivityTimer);
    session.inactivityPaused = reason === "inactivity";
    session.paused = true;
    session.view.replying = false;
    session.mediaGeneration++;
    session.frames?.suspend();
    this.handleToolCallCancellation(session, [...session.calls.keys()]);
    await this.broker.setPaused(session.sessionId, { paused: true, reason });
    this.publishState(chatId);
    return this.snapshot(chatId);
  }

  async resume(chatId: string): Promise<LiveDesktopStateSnapshot> {
    const session = this.sessions.get(chatId);
    if (!session) throw new Error("No active Live Desktop session for this chat.");
    if (!this.hooks.isEnabled() || liveChatProblem(chatId)) {
      await this.stop(chatId, "disabled");
      throw new Error("Live Desktop streaming is turned off or paused in Settings.");
    }
    const state = await this.broker.setPaused(session.sessionId, { paused: false });
    session.paused = state.paused;
    session.inactivityPaused = false;
    this.armInactivityPause(session);
    session.frames?.schedule();
    this.publishState(chatId);
    return this.snapshot(chatId);
  }

  async stop(chatId: string, reason = "stopped"): Promise<boolean> {
    const session = this.sessions.get(chatId);
    if (!session) {
      await this.closing.get(chatId);
      return false;
    }
    const sessionId = session.sessionId;
    this.cleanupSession(session, reason);
    await Promise.all([this.closing.get(chatId), this.broker.stop(sessionId, reason).catch(() => undefined)]);
    return true;
  }

  async stopAll(reason = "stopped"): Promise<number> {
    const chatIds = [...this.sessions.keys()];
    for (const chatId of chatIds) {
      await this.stop(chatId, reason);
    }
    return chatIds.length;
  }

  private cleanupSession(session: LiveChatSession, reason: string): void {
    if (this.sessions.get(session.chatId) !== session) return;
    this.sessions.delete(session.chatId);
    clearTimeout(session.inactivityTimer);
    session.frames?.suspend();
    for (const { name, controller, started, recorded } of session.calls.values()) {
      if (started && !recorded) session.history.record(name, { ok: false, issue: "interrupted" });
      controller.abort();
    }
    session.phase = "closed";
    if (!session.abort.signal.aborted) {
      session.abort.abort(new DOMException(reason, "AbortError"));
    }
    void setVoiceDesktopHold(session.chatId, false, { cancelActive: true }).catch(() => undefined);
    void Promise.resolve(this.hooks.onReleaseInputs?.(session.chatId)).catch(() => undefined);
    this.hooks.onApprovalWaiting?.(session.chatId, false);
    const closing = Promise.resolve(this.hooks.onSessionEnded?.(session.chatId))
      .finally(() => {
        this.closing.delete(session.chatId);
        releaseLiveChat(session.chatId);
      });
    this.closing.set(session.chatId, closing);
    void closing.catch(() => undefined);
    session.owner?.send({ kind: "state", state: this.snapshot(session.chatId) });
    this.publishState(session.chatId);
    if (session.frames && reason !== "reset" && reason !== "chat_deleted") session.history.finish();
  }
}

export const liveDesktopController = new LiveDesktopController();

export function registerLiveDesktopRuntimeHooks(hooks: LiveDesktopRuntimeHooks): void {
  liveDesktopController.registerHooks(hooks);
}
