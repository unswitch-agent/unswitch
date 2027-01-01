import type { SpeechSegmenter } from "@shared/voice-speech";

/** What of a reply was read aloud so far. */
export interface Turn {
  /** Ignore conversation history already present when this utterance was sent. */
  earlierMessages: Set<string>;
  /** The person cut the reply short; nothing more from it is read aloud. */
  interrupted: boolean;
  segmenters: Map<string, SpeechSegmenter>;
  /** Review cards and errors already announced. */
  announced: Set<string>;
}
