import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { BROWSER_MANIFEST, browserInstructions } from "./manifest.ts";
import { browserRoutes } from "./routes.ts";
import { browserBridge } from "./session-bridge.ts";
import { browserTools } from "./tools.ts";

export const browserPlugin: BuiltInHarnessPlugin = {
  manifest: BROWSER_MANIFEST,
  instructions: () => browserInstructions(),
  tools: () => browserTools(),
  routes: () => browserRoutes(),
  allowDisabledPostPaths: ["/stop", "/install/cancel"],
  async onStart() {
    void browserBridge.ensureImageInstalling();
  },
  async onToggle(_ctx, enabled) {
    if (enabled) {
      void browserBridge.ensureImageInstalling();
    } else {
      await browserBridge.cancelImageInstall();
      await browserBridge.stopAll();
    }
  },
  async onRunEnd(chatId) {
    await browserBridge.setTurnActive(chatId, false);
  },
  async onChatDeleted(chatId) {
    await browserBridge.stopForChat(chatId);
  },
  async onReset() {
    await browserBridge.cancelImageInstall();
    await browserBridge.stopAll();
  },
};
