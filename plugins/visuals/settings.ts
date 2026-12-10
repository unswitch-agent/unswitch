// Settings management for the Visuals plugin (Smart vs On-demand trigger mode).

import type { PluginContext } from "../../server/core/plugins.ts";

export type VisualMode = "smart" | "on-demand";

export interface VisualSettingsStatus {
  mode: VisualMode;
}

export function currentVisualMode(ctx: PluginContext): VisualMode {
  return ctx.getSetting<VisualMode>("mode") === "on-demand" ? "on-demand" : "smart";
}

export function visualSettingsStatus(ctx: PluginContext): VisualSettingsStatus {
  return { mode: currentVisualMode(ctx) };
}

export function setVisualMode(ctx: PluginContext, mode: VisualMode): VisualSettingsStatus {
  const next: VisualMode = mode === "on-demand" ? "on-demand" : "smart";
  ctx.setSetting("mode", next);
  ctx.notifyCatalogChanged();
  return { mode: next };
}
