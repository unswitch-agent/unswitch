import type { AppId, Connection, Plugin } from "@shared/types";
import { BookMarked, Check, ChevronRight, MessageSquareText, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { AppIcon } from "@/design/icons";
import { Button, Modal, Spinner, StatusPill } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { notifyPluginInstalled, PluginSettingsSlot } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";

const NEW_CHAT_DRAFT = "new";

export function SkillDetails({ plugin, connections, onClose }: { plugin: Plugin; connections: Connection[]; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const added = plugin.state === "ready" || plugin.state === "needs-attention";
  const [installing, setInstalling] = useState(false);
  const [detail, setDetail] = useState<Plugin | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const detailEpoch = useRef({ value: 0 });

  const stateOf = (app: AppId) => connections.find((c) => c.app === app);

  const loadDetail = useCallback(async (id: string, epoch: number) => {
    setLoadingDetail(true);
    setDetailError(false);
    try {
      const full = await api.getPluginDetail(id);
      if (detailEpoch.current.value === epoch) setDetail(full);
    } catch {
      if (detailEpoch.current.value === epoch) setDetailError(true);
    } finally {
      if (detailEpoch.current.value === epoch) setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    const box = detailEpoch.current;
    const epoch = ++box.value;
    setDetail(null);
    void loadDetail(plugin.id, epoch);
    return () => {
      box.value++;
    };
  }, [plugin.id, loadDetail]);

  const resolvedInstructions = detail?.instructions ?? plugin.instructions;
  const resolvedReferences = detail?.references ?? plugin.references ?? [];
  const resolvedLicense = detail?.license ?? plugin.license;
  const resolvedAttribution = detail?.attribution ?? plugin.attribution;
  const resolvedTags = detail?.tags ?? plugin.tags ?? [];
  const hasSettings = plugin.hasSettings || detail?.hasSettings;
  const hasInstructionsSection = Boolean(resolvedInstructions) || plugin.kind === "skill" || loadingDetail || detailError;

  const install = async () => {
    setInstalling(true);
    const installed = await attempt(() => api.installPlugin(plugin.id), t("skills.addFailed", { name: plugin.name }));
    setInstalling(false);
    if (installed) {
      useApp.setState((s) => ({ plugins: s.plugins.map((p) => (p.id === installed.id ? installed : p)) }));
      if (!added) notifyPluginInstalled(plugin.id);
    }
  };

  const tryIt = (example: string) => {
    onClose();
    useApp.getState().setDraft(NEW_CHAT_DRAFT, example);
    navigate("/");
  };

  const footer = (
    <>
      <Button variant="ghost" onClick={onClose}>
        {t("common.close")}
      </Button>
      {added ? (
        <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} onClick={() => void attempt(() => api.removePlugin(plugin.id))}>
          {t("common.remove")}
        </Button>
      ) : (
        <Button variant="primary" loading={installing} icon={<Plus className="size-4" aria-hidden />} onClick={() => void install()}>
          {t("common.add")}
        </Button>
      )}
    </>
  );

  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title={plugin.name} description={plugin.description} scrollDescription footer={footer}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 text-[0.8125rem] text-ink-3">
          {plugin.state === "ready" && plugin.needsSetup ? (
            <StatusPill tone="warn">{t("skills.needsSetup")}</StatusPill>
          ) : plugin.state === "ready" ? (
            <StatusPill tone="ok">{t("skills.added")}</StatusPill>
          ) : plugin.state === "needs-attention" ? (
            <StatusPill tone="warn">{t("skills.needsAttention")}</StatusPill>
          ) : (
            <StatusPill dot={false}>{t("skills.notAdded")}</StatusPill>
          )}
          <StatusPill dot={false} tone={plugin.kind === "plugin" ? "accent" : "neutral"}>
            {plugin.kind === "plugin" ? t("skills.kindPlugin") : t("skills.kindSkill")}
          </StatusPill>
          <span>
            {plugin.category} · {t("common.versionBy", { version: plugin.version, publisher: plugin.publisher })}
          </span>
        </div>

        {plugin.about && <p className="text-[0.9375rem] leading-relaxed text-ink-2">{plugin.about}</p>}

        {(resolvedAttribution || resolvedLicense) && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-xl bg-sunken px-3.5 py-2.5 text-xs text-ink-2">
            {resolvedAttribution && <span className="min-w-0 flex-1">{resolvedAttribution}</span>}
            {resolvedLicense && (
              <span className="shrink-0 rounded-full border border-line bg-surface px-2 py-0.5 text-[0.6875rem] font-medium text-ink-2">
                {t("skills.details.license")}: {resolvedLicense}
              </span>
            )}
          </div>
        )}

        {resolvedTags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {resolvedTags.map((tag) => (
              <span key={tag} className="rounded-full bg-sunken px-2.5 py-0.5 text-xs text-ink-3">
                #{tag}
              </span>
            ))}
          </div>
        )}

        <div className="flex flex-col gap-6">
          {hasSettings && (
            <div className={plugin.needsSetup || plugin.id === "openbudget" || plugin.id === "uber" ? "order-1" : "order-4"}>
              <PluginSettingsSlot key={plugin.id} pluginId={plugin.id} />
            </div>
          )}

          {plugin.does && plugin.does.length > 0 && (
            <section className="order-2">
              <h3 className="mb-2.5 text-sm font-semibold text-ink">{t("skills.details.whatItDoes")}</h3>
              <ul className="space-y-2">
                {plugin.does.map((line) => (
                  <li key={line} className="flex items-start gap-2.5 text-sm text-ink-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-ok" strokeWidth={2.5} aria-hidden />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {plugin.examples && plugin.examples.length > 0 && (
            <section className="order-2">
              <h3 className="mb-2.5 text-sm font-semibold text-ink">{t("skills.details.examples")}</h3>
              <ul className="space-y-1.5">
                {plugin.examples.map((example) => (
                  <li key={example}>
                    {added ? (
                      <button
                        type="button"
                        onClick={() => tryIt(example)}
                        className="group flex w-full items-center gap-2.5 rounded-xl border border-line bg-surface px-3 py-2.5 text-left text-sm text-ink-2 transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
                      >
                        <MessageSquareText className="size-4 shrink-0 text-ink-3" aria-hidden />
                        <span className="min-w-0 flex-1">{example}</span>
                        <span className="hidden shrink-0 text-xs text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 sm:inline">
                          {t("skills.details.startChat")}
                        </span>
                      </button>
                    ) : (
                      <p className="flex items-center gap-2.5 rounded-xl border border-line bg-surface px-3 py-2.5 text-sm text-ink-2">
                        <MessageSquareText className="size-4 shrink-0 text-ink-3" aria-hidden />
                        {example}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(plugin.requires.length > 0 || !hasSettings) && <section className="order-3">
            <h3 className="mb-2.5 text-sm font-semibold text-ink">{t("skills.details.connections")}</h3>
            {plugin.requires.length === 0 ? (
              <p className="text-sm text-ink-2">{t("skills.details.noConnections")}</p>
            ) : (
              <ul className="divide-y divide-line rounded-2xl border border-line">
                {plugin.requires.map((app) => {
                  const conn = stateOf(app);
                  const ready = conn?.state === "ready";
                  return (
                    <li key={app} className="flex items-center gap-3 px-3.5 py-2.5">
                      <AppIcon app={app} size="sm" />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{conn?.name ?? app}</span>
                      {ready ? (
                        <StatusPill tone="ok">{t("connections.connected")}</StatusPill>
                      ) : (
                        <Button
                          size="sm"
                          onClick={() => {
                            onClose();
                            useApp.getState().set({ connectApp: app });
                          }}
                        >
                          {conn?.state === "disabled" ? t("common.turnOn") : conn?.state === "needs-attention" ? t("connections.reconnect") : t("connections.connect")}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {plugin.requires.length > 0 && <p className="mt-2 text-[0.8125rem] text-ink-3">{t("skills.details.connectionsNote")}</p>}
          </section>}
        </div>

        {plugin.adds && (
          <section>
            <h3 className="mb-2.5 text-sm font-semibold text-ink">{t("skills.details.whatItAdds")}</h3>
            <p className="text-sm leading-relaxed text-ink-2">{plugin.adds}</p>
          </section>
        )}

        {hasInstructionsSection && (
          <details className="group rounded-2xl border border-line bg-surface">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 px-4 py-3 select-none [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 shrink-0 text-ink-3 transition-transform duration-150 group-open:rotate-90" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-ink">{t("skills.details.instructionsTitle")}</span>
                <span className="block text-[0.8125rem] text-ink-3">{t("skills.details.instructionsHint")}</span>
              </span>
            </summary>
            <div className="border-t border-line px-4 py-3.5">
              {loadingDetail && !resolvedInstructions ? (
                <div className="flex items-center gap-2 py-2 text-xs text-ink-2" role="status" aria-live="polite">
                  <Spinner />
                  <span>{t("skills.details.loadingInstructions")}</span>
                </div>
              ) : detailError && !resolvedInstructions ? (
                <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-ink-2">
                  <span>{t("skills.details.loadFailed")}</span>
                  <Button size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => void loadDetail(plugin.id, detailEpoch.current.value)}>
                    {t("skills.details.retry")}
                  </Button>
                </div>
              ) : (
                <p className="max-h-80 overflow-y-auto rounded-xl bg-sunken p-3.5 text-[0.8125rem] leading-relaxed whitespace-pre-wrap break-words text-ink-2">
                  {resolvedInstructions}
                </p>
              )}
              <p className="mt-2.5 text-[0.8125rem] text-ink-3">
                {plugin.adds ? t("skills.details.instructionsPluginNote") : t("skills.details.instructionsSkillNote")}
              </p>
            </div>
          </details>
        )}

        {resolvedReferences.length > 0 && (
          <details className="group rounded-2xl border border-line bg-surface">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-3 px-4 py-3 select-none [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-4 shrink-0 text-ink-3 transition-transform duration-150 group-open:rotate-90" aria-hidden />
              <BookMarked className="size-4 shrink-0 text-ink-3" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-ink">
                  {t("skills.details.referencesTitle", { count: resolvedReferences.length })}
                </span>
                <span className="block text-[0.8125rem] text-ink-3">{t("skills.details.referencesHint")}</span>
              </span>
            </summary>
            <div className="space-y-2.5 border-t border-line px-4 py-3.5">
              {resolvedReferences.map((ref) => (
                <details key={ref.name} className="group/ref rounded-xl border border-line bg-sunken/40">
                  <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium text-ink select-none [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="size-3.5 shrink-0 text-ink-3 transition-transform duration-150 group-open/ref:rotate-90" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono">{ref.name}</span>
                  </summary>
                  <div className="border-t border-line px-3 py-2.5">
                    <p className="max-h-72 overflow-y-auto rounded-lg bg-sunken p-3 text-xs leading-relaxed whitespace-pre-wrap break-words text-ink-2">
                      {ref.content}
                    </p>
                  </div>
                </details>
              ))}
            </div>
          </details>
        )}
      </div>
    </Modal>
  );
}
