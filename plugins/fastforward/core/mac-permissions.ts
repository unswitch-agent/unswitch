import type { FastForwardSettings, FastForwardStatus } from "../types.ts";

export type MacPrivacyPermissionKind = "accessibility" | "input-monitoring" | "screen-recording";

/**
 * Determines which macOS System Settings permissions should be requested immediately after a user
 * enables Computer Use, Fast-Forward Prompt Preparation, or Ghost-Text Writer in Settings.
 */
export function missingMacPermissionsForEnable(
  prev: Pick<FastForwardSettings, "computerUseEnabled" | "promptPrepEnabled" | "ghostTextEnabled"> | undefined,
  patch: Partial<FastForwardSettings>,
  next: Pick<FastForwardStatus, "platform" | "settings" | "native">,
): MacPrivacyPermissionKind[] {
  if (next.platform !== "darwin" || next.settings.paused) return [];
  const turnedOnCu = patch.computerUseEnabled === true && prev?.computerUseEnabled !== true && next.settings.computerUseEnabled;
  const turnedOnPrep = patch.promptPrepEnabled === true && prev?.promptPrepEnabled !== true && next.settings.promptPrepEnabled;
  const turnedOnGhost = patch.ghostTextEnabled === true && prev?.ghostTextEnabled !== true && next.settings.ghostTextEnabled;
  if (!turnedOnCu && !turnedOnPrep && !turnedOnGhost) return [];

  const missing: MacPrivacyPermissionKind[] = [];
  if (!next.native.accessibility) missing.push("accessibility");
  if (!next.native.inputMonitoring) missing.push("input-monitoring");
  if ((turnedOnCu || turnedOnPrep) && !next.native.screenRecording) {
    missing.push("screen-recording");
  }
  return missing;
}
