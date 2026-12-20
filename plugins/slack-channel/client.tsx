import { lazy, Suspense } from "react";
import { registerPluginSettings } from "@/lib/pluginUi";

const LazySlackChannelSettings = lazy(() =>
  import("./SlackChannelSettingsPanel").then((m) => ({ default: m.SlackChannelSettingsPanel })),
);

function SlackChannelSettings() {
  return (
    <Suspense fallback={<div className="text-xs text-muted">Loading…</div>}>
      <LazySlackChannelSettings />
    </Suspense>
  );
}

registerPluginSettings("slack-channel", SlackChannelSettings);
