// Client API wrappers and 16 kHz / 24 kHz S16LE PCM helpers for Live Desktop streaming (Phase 6).

import { apiRequest } from "@/lib/api";
import { currentLiveOwner } from "@/lib/live-owner";
import type { LiveDesktopStateSnapshot } from "@shared/types";

export interface LiveDesktopStatusResponse {
  available: boolean;
  enabled: boolean;
  hasGoogleKey: boolean;
  hostEnabled: boolean;
  model: string;
  blockedReason?: string;
  permissionWarning?: string;
  session: LiveDesktopStateSnapshot;
}

export interface LiveDesktopAppOption {
  app: string;
  windowCount: number;
  sampleTitle?: string;
  windows?: { id: string; title: string }[];
}

export function getLiveDesktopStatus(chatId: string | null, signal?: AbortSignal): Promise<LiveDesktopStatusResponse> {
  const path = chatId ? `/chats/${encodeURIComponent(chatId)}/live-desktop/status` : "/live-desktop/status";
  return apiRequest<LiveDesktopStatusResponse>("GET", path, undefined, signal);
}

export function getLiveDesktopApps(chatId: string | null, signal?: AbortSignal): Promise<{ apps: LiveDesktopAppOption[] }> {
  const path = chatId ? `/chats/${encodeURIComponent(chatId)}/live-desktop/apps` : "/live-desktop/apps";
  return apiRequest<{ apps: LiveDesktopAppOption[] }>("GET", path, undefined, signal);
}

export function startLiveDesktop(
  chatId: string,
  body: { consentConfirmed: true; selectedApps: string[]; allowCommits?: boolean; windowIds?: string[]; allowDelegation: boolean; shareResults: boolean },
  signal: AbortSignal,
): Promise<{ ok: true; state: LiveDesktopStateSnapshot }> {
  return apiRequest<{ ok: true; state: LiveDesktopStateSnapshot }>(
    "POST",
    `/chats/${encodeURIComponent(chatId)}/live-desktop/start`,
    { ...body, liveOwner: currentLiveOwner() },
    signal,
  );
}

export function heartbeatLiveDesktop(chatId: string, sessionId: string, signal: AbortSignal): Promise<{ ok: true }> {
  return apiRequest("POST", `/chats/${encodeURIComponent(chatId)}/live-desktop/heartbeat`, { sessionId, liveOwner: currentLiveOwner() }, signal);
}

export function sendLiveDesktopAudio(
  chatId: string,
  sessionId: string,
  mediaGeneration: number,
  dataBase64: string,
  signal: AbortSignal,
): Promise<{ accepted: boolean; reason?: string }> {
  return apiRequest<{ accepted: boolean; reason?: string }>(
    "POST",
    `/chats/${encodeURIComponent(chatId)}/live-desktop/audio`,
    { sessionId, liveOwner: currentLiveOwner(), mediaGeneration, dataBase64, mimeType: "audio/pcm;rate=16000" },
    signal,
  );
}

export function setLiveDesktopHold(chatId: string, sessionId: string, mediaGeneration: number, held: boolean, sequence: number): Promise<unknown> {
  return apiRequest("POST", `/chats/${encodeURIComponent(chatId)}/live-desktop/hold`, { sessionId, liveOwner: currentLiveOwner(), mediaGeneration, held, sequence });
}

export type LiveControl = "pause" | "stop" | "resume";

// Bound the entire round trip, including request signing and transports that ignore abort.
// Stay well inside the broker's ten-second lease while renewals are suspended.
export async function controlLiveDesktop(chatId: string, sessionId: string, action: LiveControl, reason?: string) {
  const abort = new AbortController();
  let timer: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      abort.abort();
      reject(abort.signal.reason);
    }, 4_000);
  });
  try {
    const request = apiRequest<{ ok: true; stopped?: boolean; state: LiveDesktopStateSnapshot }>(
      "POST", `/chats/${encodeURIComponent(chatId)}/live-desktop/${action}`,
      { sessionId, liveOwner: currentLiveOwner(), reason }, abort.signal,
    );
    const response = await Promise.race([request, deadline]);
    const state = response?.state;
    if (!response?.ok || state?.chatId !== chatId || (action === "stop"
      ? state.sessionId !== null || state.phase !== "idle" || response.stopped === false
      : state.sessionId !== sessionId || state.paused !== (action === "pause"))) {
      throw new Error("Unexpected Live Desktop control response.");
    }
    return state;
  } finally {
    window.clearTimeout(timer);
  }
}

export function stopLiveDesktop(chatId: string, sessionId: string, reason: string) {
  return controlLiveDesktop(chatId, sessionId, "stop", reason);
}
