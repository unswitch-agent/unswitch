// Built-in server plugins registry.
// Add new code-backed plugins here so the runtime registers their tools, routes, and hooks.

import { PLUGIN_IDS, type PluginId } from "../shared/capabilities.ts";
import { registerPlugin, type BuiltInHarnessPlugin } from "../server/core/plugins.ts";
import { browserPlugin } from "./browser/server.ts";
import { fastForwardPlugin } from "./fastforward/server.ts";
import { hostedAppsPlugin } from "./hosted-apps/server.ts";
import { garminPlugin } from "./garmin/server.ts";
import { musicPlugin } from "./music/server.ts";
import { ouraPlugin } from "./oura/server.ts";
import { telegramPlugin } from "./telegram/server.ts";
import { slackChannelPlugin } from "./slack-channel/server.ts";
import { telebeeServerPlugin } from "./telebee/server.ts";
import { openBudgetPlugin } from "./openbudget/server.ts";
import { shopPlugin } from "./shop/server.ts";
import { podcastPlugin } from "./podcast/server.ts";
import { standupPlugin } from "./standup/server.ts";
import { nextClicksPlugin } from "./next-clicks/server.ts";
import { visualsPlugin } from "./visuals/server.ts";

export const SERVER_PLUGINS = {
  podcast: podcastPlugin,
  standup: standupPlugin,
  music: musicPlugin,
  visuals: visualsPlugin,
  fastforward: fastForwardPlugin,
  browser: browserPlugin,
  garmin: garminPlugin,
  oura: ouraPlugin,
  telegram: telegramPlugin,
  "slack-channel": slackChannelPlugin,
  telebee: telebeeServerPlugin,
  openbudget: openBudgetPlugin,
  shop: shopPlugin,
  "next-clicks": nextClicksPlugin,
  "hosted-apps": hostedAppsPlugin,
} as const satisfies Record<PluginId, BuiltInHarnessPlugin>;

let registered = false;

export function registerBuiltInPlugins(): void {
  if (registered) return;
  registered = true;
  for (const id of PLUGIN_IDS) {
    registerPlugin(SERVER_PLUGINS[id]);
  }
}
