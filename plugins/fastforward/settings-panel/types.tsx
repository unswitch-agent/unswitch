import type { ThinkingEffort } from "@shared/types";
import type { ReactNode } from "react";
import type { FastForwardSettings } from "../settings";

export interface GuidedStep {
  id: string;
  title: string;
  done: boolean;
  pill: { tone: "ok" | "warn" | "neutral" | "accent"; label: string };
  body?: ReactNode;
  action?: ReactNode;
}

export type SaveFastForwardPatch = (
  patch: Partial<FastForwardSettings>,
  toastKey?: "fastforward.savedToast" | "fastforward.forgotToast",
) => Promise<void>;

export type FastForwardReadyModel = {
  key: string;
  provider: string;
  id: string;
  label: string;
  info: { thinkingLevels?: readonly ThinkingEffort[] };
};
