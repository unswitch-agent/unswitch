// What the settings panel shows.

import type { Stats } from "./rank.ts";

export interface NextClicksStatus {
  /** It needs the macOS helper. */
  supported: boolean;
  record: boolean;
  hints: boolean;
  /** Missing macOS permissions keep it from working. */
  permitted: boolean;
  model: { stage: "missing" | "downloading" | "loading" | "ready" | "idle" | "error"; progress: number; mb: number; error?: string };
  stats: Stats;
}
