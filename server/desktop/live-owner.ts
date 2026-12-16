import { randomUUID } from "node:crypto";
import type { GeminiLiveThinkingLevel } from "../broker/gemini-live-protocol.ts";
import type { LiveFrameLoop } from "./live-frames.ts";
import type { LiveHistory } from "./live-history.ts";
import type { LiveToolProgress } from "./live-progress.ts";
import type { PendingLocalApproval } from "./live-stream-tools.ts";
import type { LiveViewNotes } from "./live-view-notes.ts";
import type { LiveDesktopPhase, LiveDesktopStreamEvent } from "../../shared/types.ts";

/** One authenticated, direct-loopback event stream, not every tab sharing the browser cookie. */
export interface LiveOwner {
  token: string;
  browserId: string;
  signal: AbortSignal;
  send(event: LiveDesktopStreamEvent): void;
}

const streams = new Map<string, LiveOwner>();

export function attachLiveOwner(browserId: string, send: LiveOwner["send"]) {
  const token = randomUUID();
  const abort = new AbortController();
  streams.set(token, { token, browserId, signal: abort.signal, send });
  return {
    token,
    close() {
      streams.delete(token);
      abort.abort();
    },
  };
}

export function liveOwner(browserId: string | undefined, token: unknown): LiveOwner | undefined {
  if (!browserId || typeof token !== "string") return;
  const stream = streams.get(token);
  return stream?.browserId === browserId ? stream : undefined;
}

export interface LiveChatSession {
  history: LiveHistory;
  owner?: LiveOwner;
  chatId: string;
  sessionId: string;
  selectedApps: string[];
  selectedAppsLower: Set<string>;
  allowDelegation: boolean;
  shareResults: boolean;
  thinkingLevel: GeminiLiveThinkingLevel;
  phase: LiveDesktopPhase;
  paused: boolean;
  approvalPaused: boolean;
  videoPausedReason?: string;
  videoSharingApp?: string;
  videoFramesSent: number;
  error?: string;
  startedAt: number;
  abort: AbortController;
  frames?: LiveFrameLoop;
  mediaGeneration: number;
  holdSequence: number;
  speaking?: boolean;
  view: LiveViewNotes;
  lastActionAt?: number;
  turnStartedAt?: number;
  progress: LiveToolProgress;
  calls: Map<string, { name: string; controller: AbortController; started?: boolean; recorded?: boolean }>;
  seenIds: Set<string>;
  pendingApproval: PendingLocalApproval | null;
  approvalHolds: Set<string>;
  approvalQueue: Promise<void>;
  delegationActive: boolean;
  cancelledIds: Set<string>;
  completedByCallId: Map<string, { name: string; summary: string; reported: boolean }>;
  toolQueue: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
  readySettled: boolean;
}
