import { Suspense } from "react";
import { lazyImport } from "@/design/ErrorBoundary";
import { Spinner } from "@/design/ui";
import { registerPluginEventHandler, registerPluginOnInstall, registerPluginSettings, registerSidePanel } from "@/lib/pluginUi";
import { handleBrowserPluginEvent, startBrowserImageInstall } from "./useBrowserSession";

const BrowserSettingsPanel = lazyImport(() => import("./SettingsPanel"), m => m.BrowserSettingsPanel);
registerPluginSettings("browser", () => (
  <Suspense fallback={<Spinner />}>
    <BrowserSettingsPanel />
  </Suspense>
));
// Keep the event listener live from startup. The panel (including takeover
// tools) is only mounted for users who have enabled the browser plugin.
const BrowserPanel = lazyImport(() => import("./BrowserPanel"), m => m.BrowserPanel);
registerSidePanel("browser", props => (
  <Suspense fallback={null}>
    <BrowserPanel {...props} />
  </Suspense>
));
registerPluginEventHandler("browser", handleBrowserPluginEvent);
registerPluginOnInstall("browser", () => {
  void startBrowserImageInstall().catch(() => {});
});
