import { registerPluginEventHandler, registerPluginOnInstall, registerPluginSettings, registerSidePanel } from "@/lib/pluginUi";
import { BrowserPanel } from "./BrowserPanel";
import { BrowserSettingsPanel } from "./SettingsPanel";
import { handleBrowserPluginEvent, startBrowserImageInstall } from "./useBrowserSession";

registerPluginSettings("browser", BrowserSettingsPanel);
registerSidePanel("browser", BrowserPanel);
registerPluginEventHandler("browser", handleBrowserPluginEvent);
registerPluginOnInstall("browser", () => {
  void startBrowserImageInstall().catch(() => {});
});
