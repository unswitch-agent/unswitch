// Small apps that the assistant builds from a description (an experiment, see README.md).
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { HOSTED_APPS_MANIFEST } from "./manifest.ts";
import { appRoutes } from "./routes.ts";
import { buildAppTools } from "./tools.ts";
import { stopAllApps } from "./vm.ts";

export const hostedAppsPlugin: BuiltInHarnessPlugin = {
  manifest: HOSTED_APPS_MANIFEST,
  instructions: () => "Apps (hosted-apps). When the person asks for a small app, tracker, calculator or game to keep using, call app_read and then build it with app_save. " +
    "Change one the same way when they ask, and say in a sentence what is new. An app can refresh data from the person's connections, such as Garmin, mail or a calendar, so never tell them that it can't. " +
    "Its tile on Start is live: app_schedule keeps it up to date by itself, also in the background and without a model, so never make an ordinary scheduled task for that.",
  tools: () => buildAppTools(),
  routes: () => appRoutes,
  onToggle: (_ctx, on) => { if (!on) stopAllApps(); },
  onReset: stopAllApps,
};
