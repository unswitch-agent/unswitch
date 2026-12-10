// Registers frontend UI panels and artifact renderers for built-in code-backed plugins.
// Add one import here when shipping a new plugin that has frontend UI.

import "@plugins/fastforward/client";
import "@plugins/garmin/client";
import "@plugins/oura/client";
import "@plugins/podcast/client";
import "@plugins/visuals/client";
import type { PluginId } from "@shared/capabilities";

export const CLIENT_PLUGIN_IDS = {
  fastforward: true,
  garmin: true,
  oura: true,
  podcast: true,
  visuals: true,
} as const satisfies Record<PluginId, boolean>;
