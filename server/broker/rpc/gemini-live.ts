// Broker RPC handlers for the broker-owned Gemini Live 1 WebSocket manager.

import type { Duplex } from "node:stream";
import { DEFAULT_GEMINI_LIVE_THINKING_LEVEL } from "../gemini-live-protocol.ts";
import type { LiveOwnerLeases } from "../live-owner-leases.ts";
import type {
  GeminiLiveFunctionDeclaration,
  GeminiLiveFunctionResponse,
  GeminiLiveManager,
} from "../gemini-live.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDeclarations(raw: unknown): GeminiLiveFunctionDeclaration[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: GeminiLiveFunctionDeclaration[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.description !== "string") continue;
    out.push({
      name: item.name,
      description: item.description,
      ...(isRecord(item.parameters) ? { parameters: item.parameters } : {}),
      ...(item.behavior === "NON_BLOCKING" || item.behavior === "BLOCKING" ? { behavior: item.behavior } : {}),
    });
  }
  return out;
}

function parseFunctionResponses(raw: unknown): GeminiLiveFunctionResponse[] {
  if (!Array.isArray(raw)) throw new Error("functionResponses must be an array.");
  const out: GeminiLiveFunctionResponse[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || !isRecord(item.response)) {
      throw new Error("Invalid function response entry.");
    }
    out.push({
      id: item.id,
      name: item.name,
      response: item.response,
      ...(item.scheduling === "INTERRUPT" || item.scheduling === "WHEN_IDLE" || item.scheduling === "SILENT"
        ? { scheduling: item.scheduling }
        : {}),
    });
  }
  return out;
}

export async function dispatchGeminiLiveRpc(
  manager: GeminiLiveManager,
  owners: LiveOwnerLeases,
  channel: Duplex,
  method: string,
  params: Record<string, unknown>,
  emitEvent: (event: unknown) => void,
  signal: AbortSignal,
): Promise<{ handled: true; result: unknown } | { handled: false }> {
  switch (method) {
    case "geminiLive.status":
      return { handled: true, result: await manager.status() };
    case "geminiLive.session": {
      const grant = owners.claim(channel, params);
      try {
        const allowDelegation = params.allowDelegation === true;
        const result = await manager.runSession(
          {
            ...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
            chatId: String(params.chatId ?? ""),
            selectedApps: Array.isArray(params.selectedApps)
              ? params.selectedApps.filter((v): v is string => typeof v === "string")
              : [],
            allowDelegation, allowCommits: grant.allowCommits, windowIds: grant.windowIds,
            shareResults: allowDelegation && params.shareResults === true,
            thinkingLevel: DEFAULT_GEMINI_LIVE_THINKING_LEVEL,
            ...(typeof params.voiceName === "string" ? { voiceName: params.voiceName } : {}),
            ...(allowDelegation && typeof params.systemInstructions === "string" ? { systemInstructions: params.systemInstructions } : {}),
            functionDeclarations: parseDeclarations(params.functionDeclarations)?.filter(fn => allowDelegation || fn.name !== "run_agent_task"),
          },
          emitEvent,
          AbortSignal.any([signal, grant.signal]),
          grant.valid,
        );
        return { handled: true, result };
      } finally {
        grant.close();
      }
    }
    case "geminiLive.sendAudio":
      return {
        handled: true,
        result: await manager.sendAudio(String(params.sessionId ?? ""), {
          dataBase64: String(params.dataBase64 ?? ""),
          ...(typeof params.mimeType === "string" ? { mimeType: params.mimeType } : {}),
        }),
      };
    case "geminiLive.sendVideoFrame":
      return {
        handled: true,
        result: await manager.sendVideoFrame(String(params.sessionId ?? ""), {
          dataBase64: String(params.dataBase64 ?? ""),
          ...(typeof params.mimeType === "string" ? { mimeType: params.mimeType } : {}),
          ...(typeof params.windowId === "string" ? { windowId: params.windowId } : {}),
          app: String(params.app ?? ""),
          ...(typeof params.bundleId === "string" ? { bundleId: params.bundleId } : {}),
          redacted: params.redacted === true,
          prePostVerified: params.prePostVerified === true,
        }),
      };
    case "geminiLive.sendToolResponse":
      return {
        handled: true,
        result: await manager.sendToolResponse(String(params.sessionId ?? ""), parseFunctionResponses(params.functionResponses)),
      };
    case "geminiLive.sendClientContent":
      return {
        handled: true,
        result: await manager.sendClientContent(String(params.sessionId ?? ""), {
          text: String(params.text ?? ""),
          ...(typeof params.turnComplete === "boolean" ? { turnComplete: params.turnComplete } : {}),
        }),
      };
    case "geminiLive.setPaused":
      return {
        handled: true,
        result: await manager.setPaused(String(params.sessionId ?? ""), {
          ...(typeof params.paused === "boolean" ? { paused: params.paused } : {}),
          ...(typeof params.approvalPaused === "boolean" ? { approvalPaused: params.approvalPaused } : {}),
          ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
        }),
      };
    case "geminiLive.stop":
      return {
        handled: true,
        result: {
          stopped: typeof params.sessionId === "string" && params.sessionId
            ? manager.stop(params.sessionId, typeof params.reason === "string" ? params.reason : "stopped")
            : manager.stopAll(typeof params.reason === "string" ? params.reason : "stopped") > 0,
        },
      };
    default:
      return { handled: false };
  }
}
