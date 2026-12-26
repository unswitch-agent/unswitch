import { BRAND } from "@shared/brand";
import { formatBytes } from "@shared/format";
import { MAX_IMPORT_ZIP_BYTES, type Bootstrap, type DataImportSummary } from "@shared/types";
import { Check, Copy, Download, Upload } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";
import { useNavigate } from "react-router";
import { Button, Card, Checkbox, IconButton, Modal, SectionTitle, SettingRow } from "@/design/ui";
import { api, downloadFromApi } from "@/lib/api";
import { beginLocalReset, finishLocalReset } from "@/lib/events";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { ResetWarnings } from "../ResetWarnings";
import { CustomMcpSection } from "./CustomMcpSection";
import { Section } from "./SectionFrame";


export function AdvancedSection() {
  const t = useT();
  const navigate = useNavigate();
  const runtime = useApp((s) => s.runtime);
  const notesProvider = useApp((s) => s.settings.notes?.provider ?? "builtin");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const { copied, copy: copyPath } = useCopyFeedback(2000);
  const { copied: copiedUninstall, copy: copyUninstall } = useCopyFeedback(2000);
  const [forgetKeys, setForgetKeys] = useState(false);
  const uninstallCmd = `${BRAND.id} uninstall`;

  const copyWithToast = async (value: string, doCopy: (v: string) => Promise<boolean>) => {
    if (!(await doCopy(value))) {
      useApp.getState().toast(t("settings.advanced.copyFailed"), "bad");
    }
  };

  const handleExport = async () => {
    if (exporting || importing) return;
    setExporting(true);
    try {
      await attempt(() => downloadFromApi("/export", `${BRAND.id}-export.zip`));
    } finally {
      setExporting(false);
    }
  };

  const onPickImportFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) return;
    if (file.size === 0) {
      useApp.getState().toast(t("settings.advanced.importEmpty"), "bad");
      return;
    }
    if (file.size > MAX_IMPORT_ZIP_BYTES) {
      useApp.getState().toast(t("settings.advanced.importTooLarge"), "bad");
      return;
    }
    setPendingImportFile(file);
  };

  const formatImportToast = (summary: DataImportSummary): string => {
    const parts: string[] = [];
    if (summary.chats > 0) parts.push(t("settings.advanced.importCountChats", { count: summary.chats }));
    if (summary.projects > 0) parts.push(t("settings.advanced.importCountProjects", { count: summary.projects }));
    if (summary.schedules > 0) parts.push(t("settings.advanced.importCountSchedules", { count: summary.schedules }));
    const totalMemories = summary.memories + summary.memorySuggestions;
    if (totalMemories > 0) parts.push(t("settings.advanced.importCountMemories", { count: totalMemories }));
    if (summary.files > 0) parts.push(t("settings.advanced.importCountFiles", { count: summary.files }));
    if (summary.notes > 0) parts.push(t("settings.advanced.importCountNotes", { count: summary.notes }));
    if (summary.tiles > 0) parts.push(t("settings.advanced.importCountTiles", { count: summary.tiles }));
    if (summary.docks > 0) parts.push(t("settings.advanced.importCountDocks", { count: summary.docks }));
    if (summary.goals > 0) parts.push(t("settings.advanced.importCountGoals", { count: summary.goals }));
    if (summary.workflows > 0) parts.push(t("settings.advanced.importCountWorkflows", { count: summary.workflows }));
    if (summary.watches > 0) parts.push(t("settings.advanced.importCountWatches", { count: summary.watches }));
    if (summary.preferences) parts.push(t("settings.advanced.importPreferences"));

    const skippedProvider = summary.notesSkipped > 0 && summary.notesSkippedProvider ? "Obsidian" : null;

    if (parts.length === 0) {
      return skippedProvider
        ? t("settings.advanced.importNothingNewNotesSkipped", { notes: summary.notesSkipped, provider: skippedProvider })
        : t("settings.advanced.importNothingNew");
    }
    const joined = parts.join(", ");
    return skippedProvider
      ? t("settings.advanced.importSuccessNotesSkipped", { summary: joined, notes: summary.notesSkipped, provider: skippedProvider })
      : t("settings.advanced.importSuccess", { summary: joined });
  };

  const confirmImport = async () => {
    if (!pendingImportFile || importing) return;
    const file = pendingImportFile;
    setImporting(true);
    try {
      const result = await attempt(() => api.importData(file));
      if (!result) return;
      const app = useApp.getState();
      app.applyBootstrap(result.bootstrap);
      app.set({ messages: {}, loaded: {}, artifactId: null, noteDrawerPath: null, notesVersion: app.notesVersion + 1 });
      app.toast(formatImportToast(result.imported), "ok");
      setPendingImportFile(null);
    } finally {
      setImporting(false);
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
    app.set({ messages: {}, loaded: {}, drafts: {}, artifactId: null, noteDrawerPath: null, signIns: {} });
    setConfirm(false);
    navigate("/");
  };

  return (
    <Section title={t("settings.nav.advanced")} description={t("settings.advanced.desc")}>
      <ResetWarnings />
      <CustomMcpSection />

      <div>
        <SectionTitle>{t("settings.advanced.yourData")}</SectionTitle>
        <Card className="divide-y divide-line">
          <SettingRow stack title={t("settings.advanced.dataFolder")} description={t("settings.advanced.dataFolderDesc")}>
            <div className="flex items-start gap-2">
              <code className="min-w-0 flex-1 rounded-lg bg-sunken px-3 py-2.5 font-mono text-[0.875rem] leading-relaxed [overflow-wrap:anywhere] text-ink-2">
                {runtime?.dataDir ?? t("settings.advanced.notAvailable")}
              </code>
              <IconButton label={copied ? t("common.copied") : t("settings.advanced.copyPath")} size="lg" onClick={() => void copyWithToast(runtime?.dataDir ?? "", copyPath)} disabled={!runtime?.dataDir}>
                {copied ? <Check className="size-4.5 text-ok" aria-hidden /> : <Copy className="size-4.5 text-ink-3" aria-hidden />}
              </IconButton>
            </div>
          </SettingRow>
          <SettingRow title={t("settings.advanced.exportTitle")} description={t("settings.advanced.exportDesc")}>
            <Button onClick={() => void handleExport()} loading={exporting} disabled={exporting || importing}>
              <Download className="size-4 text-ink-3" aria-hidden />
              {t("common.export")}
            </Button>
          </SettingRow>
          <SettingRow title={t("settings.advanced.importTitle")} description={t("settings.advanced.importDesc")}>
            <>
              <input
                ref={importInputRef}
                type="file"
                accept=".zip,application/zip"
                aria-label={t("settings.advanced.importInputLabel")}
                className="hidden"
                onChange={onPickImportFile}
              />
              <Button onClick={() => importInputRef.current?.click()} disabled={exporting || importing}>
                <Upload className="size-4 text-ink-3" aria-hidden />
                {t("common.import")}
              </Button>
            </>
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
              <code className="min-w-0 flex-1 rounded-lg bg-sunken px-3 py-2.5 font-mono text-[0.875rem] leading-relaxed [overflow-wrap:anywhere] text-ink-2">
                {uninstallCmd}
              </code>
              <IconButton
                label={copiedUninstall ? t("common.copied") : t("settings.advanced.copyUninstall")}
                size="lg"
                onClick={() => void copyWithToast(uninstallCmd, copyUninstall)}
              >
                {copiedUninstall ? <Check className="size-4.5 text-ok" aria-hidden /> : <Copy className="size-4.5 text-ink-3" aria-hidden />}
              </IconButton>
            </div>
          </SettingRow>
        </Card>
      </div>

      <Modal
        open={pendingImportFile !== null}
        onOpenChange={(open) => {
          if (!open && !importing) setPendingImportFile(null);
        }}
        size="sm"
        title={t("settings.advanced.importModalTitle")}
        description={t("settings.advanced.importModalDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingImportFile(null)} disabled={importing}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={() => void confirmImport()} loading={importing}>
              {t("common.import")}
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-ink-2">
          {pendingImportFile && (
            <div className="rounded-lg bg-sunken px-3 py-2.5">
              <div className="text-xs text-ink-3">{t("settings.advanced.importFileLabel")}</div>
              <div className="mt-0.5 font-medium text-ink [overflow-wrap:anywhere]">{pendingImportFile.name}</div>
              <div className="mt-0.5 text-xs text-ink-3">{formatBytes(pendingImportFile.size)}</div>
            </div>
          )}
          <p>
            {notesProvider === "obsidian"
              ? t("settings.advanced.importModalNotesExternal", { provider: "Obsidian" })
              : t("settings.advanced.importModalNotesBuiltIn")}
          </p>
        </div>
      </Modal>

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
