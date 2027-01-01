import { Button, Notice, SettingRow, Switch } from "@/design/ui";
import { usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useFocusReload } from "@/lib/useFocusReload";
import { attempt } from "@/lib/store";
import { useState } from "react";
import type { Accuracy } from "./rank.ts";
import type { NextClicksStatus } from "./status.ts";

const base = "/plugins/next-clicks";
const load = () => apiRequest<NextClicksStatus>("GET", base + "/status");
const share = (part: number, { clicks }: Accuracy) => clicks ? `${Math.round(part / clicks * 100)}%` : "–";

function NextClicksSettings() {
  const t = useT();
  const { status, setStatus, fallback, reload } = usePluginStatus(load, [null]);
  const [busy, setBusy] = useState(false);
  const waiting = status?.model.stage === "downloading" || status?.model.stage === "loading";
  useFocusReload(async isActive => {
    if (!waiting) return;
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (isActive()) reload();
  }, [status, waiting]);

  if (!status) return fallback;
  if (!status.supported) return <Notice>{t("nextClicks.macOnly")}</Notice>;

  const send = async (method: "POST" | "DELETE", path: string, body?: object) => {
    setBusy(true);
    const next = await attempt(() => apiRequest<NextClicksStatus>(method, base + path, body));
    setBusy(false);
    if (next) setStatus(next);
  };
  const { model, stats } = status, onDisk = model.stage === "ready" || model.stage === "idle";
  const rows: [string, Accuracy][] = [
    [t("nextClicks.byCount"), stats.blend.clicks ? stats.countOnSame : stats.count],
    ...(stats.blend.clicks ? [[t("nextClicks.byBoth"), stats.blend] as [string, Accuracy]] : []),
  ];

  return (
    <div className="divide-y divide-line rounded-xl bg-sunken">
      <SettingRow title={t("nextClicks.record")} description={t("nextClicks.recordHint")}>
        <Switch checked={status.record} disabled={busy} onChange={record => void send("POST", "/settings", { record })} label={t("nextClicks.record")} />
      </SettingRow>
      {!status.permitted && (
        <SettingRow title={t("nextClicks.permissions")} description={t("nextClicks.permissionsHint")}>
          <Button size="sm" disabled={busy} onClick={() => void send("POST", "/permissions")}>{t("nextClicks.allow")}</Button>
        </SettingRow>
      )}
      <SettingRow title={t("nextClicks.hints")} description={t("nextClicks.hintsHint")}>
        <Switch checked={status.hints} disabled={busy || !status.record} onChange={hints => void send("POST", "/settings", { hints })} label={t("nextClicks.hints")} />
      </SettingRow>
      <SettingRow title={t("nextClicks.model")} description={model.error ?? t("nextClicks.modelHint", { size: (model.mb / 1000).toFixed(1) })}>
        {onDisk
          ? <Button size="sm" disabled={busy} onClick={() => void send("DELETE", "/model")}>{t("nextClicks.remove")}</Button>
          : <Button size="sm" disabled={busy || waiting} loading={waiting} onClick={() => void send("POST", "/model")}>
              {model.stage === "downloading" ? `${Math.round(model.progress * 100)}%` : t("nextClicks.download")}
            </Button>}
      </SettingRow>
      <SettingRow stack title={t("nextClicks.results")}
        description={stats.recorded ? t("nextClicks.recorded", { total: stats.recorded, hinted: stats.byHint, missed: stats.notListed }) : t("nextClicks.none")}>
        {stats.recorded > 0 && (
          <div className="space-y-3 text-sm text-ink">
            <table className="w-full text-left tabular-nums">
              <thead className="text-xs text-ink-2">
                <tr><td /><th scope="col" className="py-1 pr-3 font-normal">{t("nextClicks.first")}</th><th scope="col" className="py-1 font-normal">{t("nextClicks.topFive")}</th></tr>
              </thead>
              <tbody>
                {rows.map(([name, accuracy]) => (
                  <tr key={name}>
                    <th scope="row" className="py-1 pr-3 font-normal">{name}</th>
                    <td className="py-1 pr-3">{share(accuracy.first, accuracy)}</td>
                    <td className="py-1">{share(accuracy.top5, accuracy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {stats.scanMs !== null && stats.rankMs !== null && <p className="text-xs text-ink-2">{t("nextClicks.speed", { scan: stats.scanMs, rank: stats.rankMs })}</p>}
            <Button size="sm" disabled={busy} onClick={() => void send("DELETE", "/clicks")}>{t("nextClicks.delete")}</Button>
          </div>
        )}
      </SettingRow>
    </div>
  );
}

registerPluginSettings("next-clicks", NextClicksSettings);
