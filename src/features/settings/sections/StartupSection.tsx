import type { AutostartStatus } from "@shared/types";
import { useEffect, useState } from "react";
import { Card, SettingRow } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { Section } from "./SectionFrame";

export function StartupSection() {
  const t = useT();
  const [status, setStatus] = useState<AutostartStatus | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    void api.autostart().then(
      (s) => {
        if (!alive) return;
        setCheckFailed(false);
        setStatus(s);
      },
      () => {
        if (alive) setCheckFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const description = status?.code
    ? t(`settings.startup.reason.${status.code}`)
    : (status?.reason ?? (checkFailed ? t("settings.startup.checkError") : t("settings.startup.checking")));

  return (
    <Section title={t("settings.nav.startup")} description={t("settings.startup.desc")} voice="ask">
      <Card className="divide-y divide-line">
        <SettingRow stack title={t("settings.startup.title")} description={description} />
      </Card>
      {status && (!status.code || status.code === "not-installed") && (
        <p className="text-[0.875rem] text-ink-3">{t("settings.startup.cliNote")}</p>
      )}
    </Section>
  );
}
