// Registers frontend UI panels and artifact renderers for built-in code-backed plugins.
// Add one entry here when shipping a new plugin that has frontend UI. A plugin that only has a settings screen
// belongs in the second group, so it isn't part of the startup script.

import "@plugins/browser/client";
import "@plugins/fastforward/client";
import "@plugins/hosted-apps/client";
import "@plugins/visuals/client";
import { loadPluginSettings } from "@/lib/pluginUi";

loadPluginSettings("garmin", () => import("@plugins/garmin/client"));
loadPluginSettings("music", () => import("@plugins/music/client"));
loadPluginSettings("next-clicks", () => import("@plugins/next-clicks/client"));
loadPluginSettings("openbudget", () => import("@plugins/openbudget/client"));
loadPluginSettings("telegram", () => import("@plugins/telegram/client"));
loadPluginSettings("slack-channel", () => import("@plugins/slack-channel/client"));
loadPluginSettings("telebee", () => import("@plugins/telebee/client"));
loadPluginSettings("oura", () => import("@plugins/oura/client"));
loadPluginSettings("podcast", () => import("@plugins/podcast/client"));
loadPluginSettings("shop", () => import("@plugins/shop/client"));
loadPluginSettings("standup", () => import("@plugins/standup/client"));
