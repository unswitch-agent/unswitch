// The owning tab keeps recent captions in memory. Nothing here enters the app store,
// a model prompt, a ChatMessage, browser storage or a request.
import type { LiveDesktopStreamEvent } from "@shared/types";
import { useSyncExternalStore } from "react";
import { currentLiveOwner, onLiveOwnerLost } from "./live-owner";

const MAX_SESSIONS = 8;
const MAX_LINES = 80;
const MAX_LINE_CHARS = 4_000;
type Line = { role: "user" | "assistant"; text: string };
type Transcript = { chatId: string; lines: Line[]; shortened: boolean };
const transcripts = new Map<string, Transcript>();
const listeners = new Set<() => void>();
let current: {
  sessionId: string;
  historyId: string;
  chatId: string;
  open: Partial<Record<Line["role"], number>>;
} | undefined;

onLiveOwnerLost(() => { current = undefined; });

function publish() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLiveTranscript(chatId: string, historyId?: string) {
  return useSyncExternalStore(subscribe, () => {
    const value = historyId ? transcripts.get(historyId) : undefined;
    return value?.chatId === chatId ? value : undefined;
  }, () => undefined);
}

export function clearLiveTranscripts(chatId?: string) {
  if (!chatId || current?.chatId === chatId) current = undefined;
  const before = transcripts.size;
  for (const [id, transcript] of transcripts) {
    if (!chatId || transcript.chatId === chatId) transcripts.delete(id);
  }
  if (before !== transcripts.size) publish();
}

export function receiveLiveTranscript(event: LiveDesktopStreamEvent) {
  if (!currentLiveOwner()) return;
  if (event.kind === "state") {
    const { chatId, sessionId, historyId, phase, paused, approvalPaused } = event.state;
    if (!sessionId || !historyId || phase === "idle" || phase === "closed") {
      if (current?.chatId === chatId) current = undefined;
    } else if (sessionId !== current?.sessionId || historyId !== current.historyId || current.chatId !== chatId) {
      current = { sessionId, historyId, chatId, open: {} };
    } else if (paused || approvalPaused || phase === "reconnecting") current.open = {};
    return;
  }
  if (!current || event.chatId !== current.chatId || event.sessionId !== current.sessionId) return;
  if (event.kind === "turnComplete" || event.kind === "interrupted" ||
      (event.kind === "interactionStatus" && event.status === "IDLE")) {
    current.open = {};
    return;
  }
  if (event.kind !== "transcript") return;
  // Google can interleave the two speakers. Append exact deltas, including leading spaces,
  // to each speaker's unfinished utterance until a final fragment or turn boundary.
  const { chatId, historyId, open } = current;
  const previous = transcripts.get(historyId);
  const lines = previous?.lines.slice() ?? [];
  const index = open[event.role] ?? lines.length;
  const text = (lines[index]?.text ?? "") + event.text;
  lines[index] = { role: event.role, text: text.slice(-MAX_LINE_CHARS) };
  if (event.finished) delete open[event.role];
  else open[event.role] = index;
  const shortened = Boolean(previous?.shortened || text.length > MAX_LINE_CHARS || lines.length > MAX_LINES);
  if (lines.length > MAX_LINES) {
    lines.shift();
    for (const role of ["user", "assistant"] as const) {
      const i = open[role];
      if (i) open[role] = i - 1;
      else delete open[role];
    }
  }
  transcripts.set(historyId, { chatId, lines, shortened });
  if (transcripts.size > MAX_SESSIONS) transcripts.delete(transcripts.keys().next().value!);
  publish();
}
