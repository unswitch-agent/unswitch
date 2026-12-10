import { BRAND } from "@shared/brand";
import type { Bootstrap } from "@shared/types";
import { Check, Copy, Download } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { Button, Card, Checkbox, IconButton, Modal, SectionTitle, SettingRow } from "@/design/ui";
import { api, downloadFromApi } from "@/lib/api";
import { beginLocalReset, finishLocalReset } from "@/lib/events";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { CustomMcpSection } from "./CustomMcpSection";
import { Section } from "./SectionFrame";

export function AdvancedSection() {
  const t = useT();
  const navigate = useNavigate();
  const runtime = useApp((s) => s.runtime);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const { copied, copy: copyPath } = useCopyFeedback(2000);
  const { copied: copiedUninstall, copy: copyUninstall } = useCopyFeedback(2000);
  const [forgetKeys, setForgetKeys] = useState(false);
  const uninstallCmd = `${BRAND.id} uninstall`;

  const copyWithToast = async (value: string, doCopy: (v: string) => Promise<boolean>) => {
    if (!(await doCopy(value))) {
      useApp.getState().toast(t("settings.advanced.copyFailed"), "bad");
    }
  };

  const reset = async () => {
    if (!confirm) return;
    setBusy(true);
    beginLocalReset();
    let fresh: Bootstrap | undefined;
    try {
      fresh = await attempt(() => api.reset(forgetKeys));
    } finally {
      finishLocalReset(fresh?.installId);
      setBusy(false);
    }
    if (!fresh) return;
    const app = useApp.getState();
    app.applyBootstrap(fresh);
    app.set({ messages: {}, loaded: {}, drafts: {}, artifactId: null, signIns: {} });
    setConfirm(false);
    navigate("/");
  };

  return (
    <Section title={t("settings.nav.advanced")} description={t("settings.advanced.desc")}>
      <CustomMcpSection />

      <div>
        <SectionTitle>{t("settings.advanced.yourData")}</SectionTitle>
        <Card className="divide-y divide-line">
          <SettingRow stack title={t("settings.advanced.dataFolder")} description={t("settings.advanced.dataFolderDesc")}>
            <div className="flex items-start gap-2">
              <code className="min-w-0 flex-1 rounded-lg border border-line bg-sunken px-3 py-2.5 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere] text-ink-2">
                {runtime?.dataDir ?? t("settings.advanced.notAvailable")}
              </code>
              <IconButton label={copied ? t("common.copied") : t("settings.advanced.copyPath")} size="lg" onClick={() => void copyWithToast(runtime?.dataDir ?? "", copyPath)} disabled={!runtime?.dataDir}>
                {copied ? <Check className="size-4.5 text-ok" aria-hidden /> : <Copy className="size-4.5" aria-hidden />}
              </IconButton>
            </div>
          </SettingRow>
          <SettingRow title={t("settings.advanced.exportTitle")} description={t("settings.advanced.exportDesc")}>
            <Button onClick={() => void attempt(() => downloadFromApi("/export", `${BRAND.id}-export.json`))}>
              <Download className="size-4 text-ink-3" aria-hidden />
              {t("common.export")}
            </Button>
          </SettingRow>
        </Card>
      </div>

      <div>
        <SectionTitle>{t("settings.advanced.startAgain")}</SectionTitle>
        <Card className="divide-y divide-line">
          <SettingRow title={t("settings.advanced.resetTitle")} description={t("settings.advanced.resetDesc")}>
            <Button variant="danger" onClick={() => setConfirm(true)}>
              {t("settings.advanced.startOver")}
            </Button>
          </SettingRow>
          <SettingRow stack title={t("settings.advanced.uninstallTitle")} description={t("settings.advanced.uninstallDesc")}>
            <div className="flex items-start gap-2">
              <code className="min-w-0 flex-1 rounded-lg border border-line bg-sunken px-3 py-2.5 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere] text-ink-2">
                {uninstallCmd}
              </code>
              <IconButton
                label={copiedUninstall ? t("common.copied") : t("settings.advanced.copyUninstall")}
                size="lg"
                onClick={() => void copyWithToast(uninstallCmd, copyUninstall)}
              >
                {copiedUninstall ? <Check className="size-4.5 text-ok" aria-hidden /> : <Copy className="size-4.5" aria-hidden />}
              </IconButton>
            </div>
          </SettingRow>
        </Card>
      </div>

      <Modal
        open={confirm}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(false);
        }}
        size="sm"
        title={t("settings.advanced.resetModalTitle")}
        description={t("settings.advanced.resetModalDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(false)} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" onClick={() => void reset()} loading={busy}>
              {t("settings.advanced.startOver")}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5 text-sm text-ink-2">
          <Checkbox checked={forgetKeys} onChange={setForgetKeys}>
            {t("settings.advanced.forgetKeys")}
          </Checkbox>
          <p>{t("settings.advanced.resetModalNote1")}</p>
          <p>
            {t("settings.advanced.resetModalNote2Prefix")}
            <span className="font-medium text-ink">{t("settings.advanced.exportTitle")}</span>.
          </p>
        </div>
      </Modal>
    </Section>
  );
}
