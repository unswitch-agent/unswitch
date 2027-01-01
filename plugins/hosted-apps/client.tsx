import { AppWindow } from "lucide-react";
import { lazyImport } from "@/design/ErrorBoundary";
import { registerPluginPages } from "@/lib/pluginUi";

registerPluginPages("hosted-apps", {
  path: "apps",
  Icon: AppWindow,
  Page: lazyImport(() => import("./AppsPage"), m => m.AppsPage),
  Tile: lazyImport(() => import("./AppPage"), m => m.AppPage),
});
