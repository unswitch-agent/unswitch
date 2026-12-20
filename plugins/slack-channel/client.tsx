import { useT } from "@/lib/i18n";
import { lazy, Suspense } from "react";
import { registerPluginSettings } from "@/lib/pluginUi";

const LazySlackChannelSettings = lazy(() =>
  import("./SlackChannelSettingsPanel").then((m) => ({ default: m.SlackChannelSettingsPanel })),
);

function SlackChannelSettings() {
  const t = useT();
  return (
    <Suspense fallback={<div className="text-xs text-ink-2">{t("common.loading")}</div>}>
      <LazySlackChannelSettings />
    </Suspense>
  );
}

registerPluginSettings("slack-channel", SlackChannelSettings);
