import type { SignalStatus } from "@plugins/signal/types";
import type { TelegramStatus } from "@shared/telegram";
import { ChevronRight, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { AppIcon } from "@/design/icons";
import { Button, Modal, Spinner, StatusPill } from "@/design/ui";
import { api, apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { notifyPluginInstalled, PluginSettingsSlot } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";

type Messenger = "signal" | "telegram";
interface Summary {
  accounts: string[];
  problem?: boolean;
  failed?: boolean;
}

async function loadSummary(network: Messenger): Promise<Summary> {
  if (network === "telegram") {
    const status = await apiRequest<TelegramStatus>("GET", "/plugins/telegram/status");
    return { accounts: status.account ? [`@${status.account.username}`] : [], problem: Boolean(status.problem) };
  }
  const status = await apiRequest<SignalStatus>("GET", "/plugins/signal/status");
  return { accounts: status.connected ? status.accounts.map((account) => account.label) : [], problem: Boolean(status.problem) };
}

function useMessenger(network: Messenger) {
  const plugin = useApp((s) => s.plugins.find((p) => p.kind === "plugin" && p.id === network));
  const active = plugin?.state === "ready" || plugin?.state === "needs-attention";
  const [refresh, setRefresh] = useState(0);
  const [summary, setSummary] = useState<Summary>();
  const revision = useRef(0);
  useFocusReload(async (isActive) => {
    if (!active) {
      setSummary(undefined);
      return;
    }
    const request = ++revision.current;
    const result: Summary = await loadSummary(network).catch(() => ({ accounts: [], failed: true }));
    if (isActive() && request === revision.current) setSummary(result);
  }, [plugin, refresh]);
  return {
    plugin, active,
    accounts: active ? summary?.accounts ?? [] : [],
    failed: active && summary?.failed,
    problem: plugin?.state === "needs-attention" || (active && summary?.problem),
    loading: active && !summary,
    reload: () => setRefresh((n) => n + 1),
  };
}

export function useMessengers() {
  return { signal: useMessenger("signal"), telegram: useMessenger("telegram") };
}

export function MessengerRow({ network, status }: { network: Messenger; status: ReturnType<typeof useMessenger> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const { plugin, active, accounts, failed, problem, loading, reload } = status;
  if (!plugin) return null;
  const name = plugin.name;
  const add = async () => {
    setAdding(true);
    const installed = await attempt(() => api.installPlugin(network), t("skills.addFailed", { name }));
    setAdding(false);
    if (!installed) {
      setOpen(false);
      return;
    }
    useApp.setState((s) => ({ plugins: s.plugins.map((p) => p.id === installed.id ? installed : p) }));
    notifyPluginInstalled(network);
  };
  const onOpenChange = (next: boolean) => {
    // Only a click opens setup. A late installation must never reopen it over another app.
    setOpen(next);
    if (next && !active && !adding) void add();
    if (!next && active) reload();
  };
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-4 sm:gap-4 sm:px-5">
      <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
        <AppIcon app={network} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h3 className="text-[0.9375rem] font-semibold text-ink">{name}</h3>
            {loading ? (
              <span role="status" className="inline-flex items-center gap-1 text-xs text-ink-3"><Spinner />{t("common.loading")}</span>
            ) : failed || problem ? (
              <StatusPill tone="warn">{t("connections.state.needsAttention")}</StatusPill>
            ) : accounts.length ? (
              <StatusPill tone="ok">{t("connections.state.ready")}</StatusPill>
            ) : (
              <StatusPill>{t("connections.state.needsSetup")}</StatusPill>
            )}
          </div>
          <p className="mt-1 text-sm text-ink-2">{t(`connections.description.${network}`)}</p>
          {!!accounts.length && <p className="mt-1 text-[0.8125rem] text-ink-3 [overflow-wrap:anywhere]">{accounts.join(" · ")}</p>}
          {failed && (
            <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-2">
              {t("connections.checkError")}
              <Button size="sm" onClick={reload}>{t("skills.details.retry")}</Button>
            </div>
          )}
        </div>
      </div>
      <Modal open={open} onOpenChange={onOpenChange} title={name}
        trigger={!active ? (
          <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} loading={adding}>
            {t("skills.addAria", { name })}
          </Button>
        ) : (
          <Button variant={accounts.length ? "ghost" : "primary"} aria-label={t("connections.detailsAria", { name })}>
            {accounts.length ? t("connections.details") : t("skills.setupAction")}
            <ChevronRight className="size-4" aria-hidden />
          </Button>
        )}>
        {adding ? (
          <div role="status" className="flex items-center gap-2 text-sm text-ink-2"><Spinner />{t("common.loading")}</div>
        ) : active ? (
          <PluginSettingsSlot pluginId={network} />
        ) : null}
      </Modal>
    </div>
  );
}
