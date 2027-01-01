// When the microphone is open, and for what. An approval only hears its answer, and nothing said over the assistant's voice
// ever reaches one.
import type { ListenMode } from "./capture.ts";

export interface Moment {
  /** Voice mode is on, in view, and has the microphone. */
  open: boolean;
  /** What was heard last is still being dealt with. */
  busy: boolean;
  /** An approval or a question waits for the person. */
  card: boolean;
  decisionBusy: boolean;
  connect: boolean;
  /** The assistant's voice is heard, or was a moment ago. */
  speaking: boolean;
  /** The person can be told from the assistant's voice. */
  overVoice: boolean;
  /** Someone is talking over the assistant now. */
  over: boolean;
  running: boolean;
  awaitingReply: boolean;
  desktopRunning: boolean;
  bargeInMuted: boolean;
}

export function listenModeFor(now: Moment): ListenMode | null {
  if (!now.open) return null;
  if (now.card) return now.busy || now.decisionBusy || now.speaking ? null : "decision";
  if (now.connect || now.desktopRunning && now.bargeInMuted) return null;
  if (now.over) return "over";
  if (now.speaking) return now.overVoice ? "over" : null;
  if (now.desktopRunning) return now.busy || now.awaitingReply ? null : "barge-in";
  // People pause in the middle of a sentence, so it goes on listening while it deals with the beginning.
  return now.busy || now.awaitingReply || now.running ? "over" : "conversation";
}
