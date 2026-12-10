import { useEffect, useState } from "react";
import type { ReviewerStatus } from "@shared/disclosure";
import { Button, SettingRow } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";

export function DisclosureModel() {
  const t = useT();
  const [state, setState] = useState<ReviewerStatus>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (state && state !== "preparing") return;
    const controller = new AbortController();
    let timer: number;
    const refresh = async () => {
      try {
        const next = await apiRequest<ReviewerStatus>("GET", "/settings/disclosure-model", undefined, controller.signal);
        if (controller.signal.aborted) return;
        setState(next);
        if (next === "preparing") timer = window.setTimeout(refresh, 2000);
      } catch { if (!controller.signal.aborted) setState("error"); }
    };
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [state]);

  const install = async () => {
    setBusy(true);
    try { setState(await apiRequest<ReviewerStatus>("POST", "/settings/disclosure-model")); }
    catch { setState("error"); }
    finally { setBusy(false); }
  };
  return <SettingRow title={t("disclosure.title")} description={t("disclosure.description")}>
    <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="text-sm">{t(`disclosure.${state ?? "loading"}`)}</span>
      {(state === "missing" || state === "error") &&
        <Button disabled={busy} onClick={() => void install()}>{t(state === "error" ? "disclosure.retry" : "disclosure.install")}</Button>}
    </div>
  </SettingRow>;
}
