import { BRAND, brandCopy } from "@shared/brand";
import type { UpdateCheckResult } from "@shared/types";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Button, Card, Kbd, LinkButton, SectionTitle, SettingRow } from "@/design/ui";
import { api } from "@/lib/api";
import { modKey } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { Section } from "./SectionFrame";

function Keys({ keys, then }: { keys: string[]; then?: string }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {keys.map((k) => (
        <Kbd key={k}>{k}</Kbd>
      ))}
      {then && <span className="text-[0.875rem] text-ink-3">{then}</span>}
    </span>
  );
}

export function HelpSection() {
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const runtime = useApp((s) => s.runtime);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const [installing, setInstalling] = useState<"asking" | "started" | null>(null);

  const replay = async () => {
    await useApp.getState().patchSetup({ completed: false, step: "model", modelReady: false });
    navigate("/setup");
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const res = await api.checkUpdate();
      setUpdateResult(res);
    } catch (err) {
      setUpdateResult(null);
      setUpdateError(err instanceof Error && err.message ? err.message : t("settings.help.updateError"));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const installUpdate = async () => {
    setInstalling("asking");
    const found = await attempt(() => api.installUpdate());
    if (found) setUpdateResult(found);
    setInstalling(found?.updateAvailable ? "started" : null);
  };

  const shortcuts: { label: string; keys: string[]; afterKey?: string }[] = [
    { label: t("settings.help.scSearch"), keys: [modKey, "K"] },
    { label: t("settings.help.scNewChat"), keys: [modKey, "K"], afterKey: t("settings.help.scNewChatThen") },
    { label: t("settings.help.scSend"), keys: ["Enter"] },
    { label: t("settings.help.scNewLine"), keys: ["Shift", "Enter"] },
    { label: t("settings.help.scStop"), keys: ["Esc"] },
  ];

  const brandName = brandCopy(locale).name;
  const versionDescription = installing === "asking"
    ? t("settings.startup.confirming")
    : installing && updateResult
    ? t("settings.help.updateInstalling", { version: updateResult.latestVersion })
    : updateError
    ? updateError
    : updateResult
      ? updateResult.updateAvailable
        ? t(updateResult.canInstall ? "settings.help.updateReady" : "settings.help.updateAvailable", { version: updateResult.latestVersion })
        : t("settings.help.upToDate", { version: updateResult.currentVersion })
      : t("settings.help.builtOn", { version: runtime?.piVersion ?? t("common.unknown") });

  return (
    <Section title={t("settings.nav.help")} description={t("settings.help.desc")} voice="ask">
      <div className="[@media(hover:none)]:hidden">
        <SectionTitle>{t("settings.help.shortcuts")}</SectionTitle>
        <Card className="divide-y divide-line">
          {shortcuts.map((s) => (
            <div key={s.label} className="flex min-h-12 flex-wrap items-center justify-between gap-x-6 gap-y-1.5 px-4 py-3 sm:px-5">
              <span className="text-[0.9375rem] text-ink">{s.label}</span>
              <Keys keys={s.keys} then={s.afterKey} />
            </div>
          ))}
        </Card>
      </div>

      <Card className="divide-y divide-line">
        <SettingRow title={t("settings.help.replayTitle")} description={t("settings.help.replayDesc")}>
          <Button onClick={() => void replay()}>{t("settings.help.replayTitle")}</Button>
        </SettingRow>
        <SettingRow
          title={
            <span className="inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <span>{`${brandName} ${runtime?.version ?? ""}`.trim()}</span>
              <span className="text-[0.75rem] font-medium tracking-[0.03em] text-ink-3 lowercase">
                {t("common.experimental")}
              </span>
            </span>
          }
          description={versionDescription}
        >
          {updateResult?.updateAvailable && updateResult.canInstall ? (
            <Button onClick={() => void installUpdate()} disabled={installing === "asking"}>
              {t("settings.help.installUpdate")}
            </Button>
          ) : (
            <Button onClick={() => void handleCheckUpdate()} disabled={checkingUpdate}>
              {checkingUpdate ? t("settings.help.checkingUpdate") : t("settings.help.checkUpdate")}
            </Button>
          )}
        </SettingRow>
        <SettingRow title={t("settings.help.openSourceTitle")} description={t("settings.help.openSourceDesc")}>
          {BRAND.issuesUrl && (
            <LinkButton href={BRAND.issuesUrl} target="_blank" rel="noreferrer noopener">
              {t("settings.help.reportLink")}
              <ExternalLink className="size-4 text-ink-3" aria-hidden />
            </LinkButton>
          )}
        </SettingRow>
      </Card>
    </Section>
  );
}
