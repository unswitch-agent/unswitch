import type { Plugin, Settings } from "@shared/types";
import { useState } from "react";
import { Card, SectionTitle, SettingRow, Switch } from "@/design/ui";
import { api, apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { notifyPluginInstalled, PluginSettingsSlot } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { Section } from "./SectionFrame";

/** One experiment: a plugin marked `experimental`, with its own switch and, while it is on, its settings. */
function Experiment({ plugin }: { plugin: Plugin }) {
  const [busy, setBusy] = useState(false);
  const on = plugin.state !== "available";
  const change = async (next: boolean) => {
    setBusy(true);
    const saved = await attempt(() => next ? api.installPlugin(plugin.id) : api.removePlugin(plugin.id));
    setBusy(false);
    if (!saved) return;
    useApp.setState(s => ({ plugins: s.plugins.map(p => p.id === saved.id ? saved : p) }));
    if (next) notifyPluginInstalled(plugin.id);
  };
  return (
    <div data-experiment={plugin.id}>
      <SettingRow title={plugin.name} description={plugin.description}>
        <Switch checked={on} disabled={busy} onChange={next => void change(next)} label={plugin.name} />
      </SettingRow>
      {on && plugin.hasSettings && <div className="px-4 pb-4 sm:px-5"><PluginSettingsSlot pluginId={plugin.id} /></div>}
    </div>
  );
}

export function ExperimentalSection() {
  const t = useT();
  const on = useApp(s => s.settings.experimental === true);
  const plugins = useApp(s => s.plugins);
  const [busy, setBusy] = useState(false);
  const experiments = plugins.filter(p => p.experimental);

  const change = async (next: boolean) => {
    setBusy(true);
    const saved = await attempt(() => apiRequest<{ settings: Settings; failed: string[] }>("PUT", "/settings/experimental", { enabled: next }));
    setBusy(false);
    if (!saved) return;
    const app = useApp.getState();
    app.set({ settings: saved.settings });
    if (saved.failed.length) app.toast(t(next ? "settings.experimental.startFailed" : "settings.experimental.stopFailed", { names: saved.failed.join(", ") }), "bad");
  };

  return (
    <Section title={t("settings.nav.experimental")} description={t("settings.experimental.desc")}>
      <Card>
        <SettingRow title={t("settings.experimental.title")} description={t("settings.experimental.hint")}>
          <Switch checked={on} disabled={busy} onChange={next => void change(next)} label={t("settings.experimental.title")} />
        </SettingRow>
      </Card>
      {on && (
        <div>
          <SectionTitle>{t("settings.experimental.list")}</SectionTitle>
          {experiments.length > 0
            ? <Card className="divide-y divide-line">{experiments.map(plugin => <Experiment key={plugin.id} plugin={plugin} />)}</Card>
            : <p className="text-sm text-ink-2">{t("settings.experimental.none")}</p>}
        </div>
      )}
    </Section>
  );
}
