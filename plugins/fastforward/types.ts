import type { ModelRef, ThinkingEffort } from "../../shared/types.ts";
import type { AgentDesktopCheck } from "./core/agent-desktop.ts";

export interface NativePermissions {
  supported: boolean;
  running: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  inputMonitoring: boolean;
  secureInput: boolean;
  onDeviceModelAvailable: boolean;
  frontmostApp: string;
  frontmostBundleId: string;
  bufferedScreens: number;
  bufferedEvents: number;
  observing?: boolean;
  responsibleAppName: string;
  responsibleAppPath: string;
  buildError?: string;
  eventTapActive?: boolean;
  eventTapMode?: "active" | "listen-only" | "inactive";
  adHocSigned?: boolean;
  macOSMajorVersion?: number;
}

export type ComputerUseAccess = "full-control" | "read-only" | "ask-every";
export type FastForwardHotkey = "right-option" | "alt-shift-f" | "off";

export interface FastForwardSettings {
  // Independent capability switches
  computerUseEnabled: boolean;
  desktopNeedsReauthorization: boolean;
  promptPrepEnabled: boolean;
  ghostTextEnabled: boolean;

  // Global pause for passive observation & ghost text
  paused: boolean;

  // Computer Use settings
  computerUseAccess: ComputerUseAccess;
  fullControlCommitGate: boolean;
  allowPhysicalInput: boolean;
  liveStreamingEnabled: boolean;
  computerUseModel: ModelRef | null;
  computerUseEscalationModel: ModelRef | null;
  computerUseThinkingEffort: ThinkingEffort;

  // Fast-Forward Prompt Preparation settings (RAM-only — never persisted to disk)
  hotkey: FastForwardHotkey;
  focusOnHotkey: boolean;
  recorderScreens: number;
  shareTypedContext: boolean;
  inferenceModel: ModelRef | null;

  // Inline Ghost-Text Writer settings (100% on-device)
  onDeviceCompletions: boolean;
  dictionaryCompletions: boolean;
  localLLMEnabled: boolean;
  localLLMURL: string;
  localLLMModel: string;

  // Additional user-configured blocked apps (bundle IDs or app names)
  extraBlockedBundleIds: string[];
}

export interface FastForwardStatus {
  enabled: boolean;
  platform: string;
  settings: FastForwardSettings;
  defaultBlockedBundleIds: readonly string[];
  agentDesktop: AgentDesktopCheck;
  native: NativePermissions;
  inferring: boolean;
  inferStage: "capturing" | "analyzing" | null;
  inferScreenCount: number;
  reviewPending: boolean;
  lastError?: { id: string; message: string };
  computerUseActive?: boolean;
  computerUseLabel?: string;
  nativeOverlayActive?: boolean;
  observingNativeOverlay?: boolean;
  hostBridge?: { required: boolean; connected: boolean };
  linuxSession?: { available: boolean; backend: "wayland" | "x11" | "none"; atSpiAvailable: boolean };
}

/** Local step timings. Durations and tool names only, never window titles, text or app names. */
export interface ComputerUseTimingReport {
  summary: Record<string, { count: number; medianMs: number; p95Ms: number; maxMs: number } | undefined>;
  steps: { ts: number; tool: string; outcome: string; durations: Record<string, number | undefined> }[];
}
