// Decoupled runtime bridge between Live Desktop (`gemini-live-1`) and Unswitch's full
// sandboxed agent engine (`RunSession` + stronger reasoning LLM + connectors/files/notes/web/code).
// Keeping this registry leaf in `server/desktop/` avoids circular imports with `server/engine/`
// and keeps `live-stream.ts` compact.

import type { GeminiLiveFunctionCall } from "../broker/gemini-live-protocol.ts";
import { cleanText, isBlockedAppName, isBlockedBundleId, isUnswitchWindowTitle } from "./guardrails.ts";
import type { LiveDesktopRuntimeHooks, LiveDesktopToolExecOutcome } from "./live-stream-tools.ts";
import { liveWindowAllowed } from "../broker/gemini-live-protocol.ts";
import { ownPorts } from "../../shared/brand.ts";
import type { ApprovalPart, ConnectPart } from "../../shared/types.ts";

const OWN_PORTS = ownPorts();
const MAX_DELEGATED_TASK_CHARS = 4_000;

export interface LiveDelegatedScreenContext {
  jpegBase64: string;
  app: string;
  bundleId?: string;
  windowTitle: string;
}

export type LivePromptListener = (
  waiting: boolean,
  review?: { messageId: string; card: ApprovalPart | ConnectPart },
) => Promise<void> | void;

export interface LiveAgentDelegationInput {
  chatId: string;
  task: string;
  selectedApps: readonly string[];
  screen?: LiveDelegatedScreenContext;
  shareResults: boolean;
  onPromptWaiting: LivePromptListener;
  signal: AbortSignal;
}

export interface LiveAgentDelegationResult {
  ok: boolean;
  output: string;
  summary: string;
  isError?: boolean;
  mutatedDesktop?: boolean;
}

export interface LiveAgentBridge {
  describeCapabilities: (chatId: string) => Promise<string | undefined>;
  runTask: (input: LiveAgentDelegationInput) => Promise<LiveAgentDelegationResult>;
}

let registeredBridge: LiveAgentBridge | null = null;

export function registerLiveAgentBridge(bridge: LiveAgentBridge | null): void {
  registeredBridge = bridge;
}

export function getLiveAgentBridge(): LiveAgentBridge | null {
  return registeredBridge;
}

export async function executeLiveAgentDelegation(opts: {
  chatId: string;
  call: GeminiLiveFunctionCall;
  shareResults: boolean;
  windowIds?: readonly string[];
  selectedApps: readonly string[];
  hooks: LiveDesktopRuntimeHooks;
  bridge?: LiveAgentBridge | null;
  canDispatch: () => boolean;
  onPromptWaiting: LivePromptListener;
  signal: AbortSignal;
}): Promise<LiveDesktopToolExecOutcome> {
  const bridge = opts.bridge ?? registeredBridge;
  if (!bridge) {
    return {
      ok: false,
      output: "The full Unswitch agent bridge is not available in this session.",
      summary: "Agent bridge unavailable",
      isError: true,
    };
  }
  const rawTask = typeof opts.call.args.task === "string" ? opts.call.args.task.trim() : "";
  if (!rawTask) {
    return {
      ok: false,
      output: "Provide a clear task description for run_agent_task.",
      summary: "Missing task description",
      isError: true,
    };
  }
  const task = rawTask.slice(0, MAX_DELEGATED_TASK_CHARS);
  const includeScreen = opts.call.args.include_screen === true;

  opts.signal.throwIfAborted();
  if (!opts.canDispatch()) throw new Error("Live Desktop delegation is no longer authorized.");
  let screen: LiveDelegatedScreenContext | undefined;
  if (includeScreen) {
    try {
      const frame = await opts.hooks.captureFreshRedactedFrame(opts.chatId, opts.selectedApps, opts.signal);
      const blocked = opts.hooks.getBlockedApps();
      const selectedLower = new Set(opts.selectedApps.map((a) => a.toLowerCase()));
      if (
        frame.ok && liveWindowAllowed(opts.windowIds, frame.windowId) &&
        frame.redacted === true &&
        frame.prePostVerified === true &&
        selectedLower.has(frame.app.toLowerCase()) &&
        !isUnswitchWindowTitle(frame.windowTitle, OWN_PORTS) &&
        !isBlockedAppName(frame.app, blocked) &&
        !isBlockedBundleId(frame.app, blocked) &&
        (!frame.bundleId || (!isBlockedBundleId(frame.bundleId, blocked) && !isBlockedAppName(frame.bundleId, blocked)))
      ) {
        screen = {
          jpegBase64: frame.jpegBase64,
          app: cleanText(frame.app, 80),
          ...(frame.bundleId ? { bundleId: frame.bundleId } : {}),
          windowTitle: cleanText(frame.windowTitle, 120),
        };
      }
    } catch {
      // Proceed without an attached screenshot if live capture is temporarily unavailable.
    }
  }

  // Even a completed pause/resume invalidates a capture that crossed a review.
  // Check outside the capture fallback so a stale request cannot run without its picture either.
  opts.signal.throwIfAborted();
  if (!opts.canDispatch()) throw new Error("Live Desktop delegation is no longer authorized.");
  const result = await bridge.runTask({
    chatId: opts.chatId,
    task,
    selectedApps: opts.selectedApps,
    ...(screen ? { screen } : {}),
    shareResults: opts.shareResults,
    onPromptWaiting: opts.onPromptWaiting,
    signal: opts.signal,
  });

  return {
    ok: result.ok,
    output: result.output,
    summary: result.summary,
    ...(result.mutatedDesktop ? { mutated: true } : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}
