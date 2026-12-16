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
  body: { consentConfirmed: true; selectedApps: string[]; allowDelegation: boolean; shareResults: boolean },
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

export function pauseLiveDesktop(chatId: string, sessionId: string): Promise<{ ok: true; state: LiveDesktopStateSnapshot }> {
  return apiRequest<{ ok: true; state: LiveDesktopStateSnapshot }>("POST", `/chats/${encodeURIComponent(chatId)}/live-desktop/pause`, { sessionId, liveOwner: currentLiveOwner() });
}

export function resumeLiveDesktop(chatId: string, sessionId: string): Promise<{ ok: true; state: LiveDesktopStateSnapshot }> {
  return apiRequest<{ ok: true; state: LiveDesktopStateSnapshot }>("POST", `/chats/${encodeURIComponent(chatId)}/live-desktop/resume`, { sessionId, liveOwner: currentLiveOwner() });
}

export function stopLiveDesktop(chatId: string, sessionId: string, reason = "user_stopped"): Promise<{ ok: true; stopped: boolean; state: LiveDesktopStateSnapshot }> {
  return apiRequest<{ ok: true; stopped: boolean; state: LiveDesktopStateSnapshot }>(
    "POST",
    `/chats/${encodeURIComponent(chatId)}/live-desktop/stop`,
    { sessionId, liveOwner: currentLiveOwner(), reason },
  );
}

export function decideLiveDesktopApproval(
  chatId: string,
  body: { sessionId: string; approvalId: string; decision: "approve" | "deny"; displayedHash: string; via: "click" | "local-voice" },
): Promise<{ ok: true; resolved: boolean; approved: boolean }> {
  return apiRequest<{ ok: true; resolved: boolean; approved: boolean }>(
    "POST",
    `/chats/${encodeURIComponent(chatId)}/live-desktop/approve`,
    { ...body, liveOwner: currentLiveOwner() },
  );
}
