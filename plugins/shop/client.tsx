import { ExternalLink, ShoppingBag } from "lucide-react";
import { useState } from "react";
import { DISCLOSURE_TRUST_OWNERS } from "@shared/consent-registry";
import { Button, Notice } from "@/design/ui";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { DisclosurePolicyControl } from "@/features/connections/DisclosurePolicyControl";
import { revealPluginStatus, usePluginStatus } from "@/features/skills/usePluginStatus";
import { apiRequest } from "@/lib/api";
import { useT, type MessageKey } from "@/lib/i18n";
import { registerPluginSettings } from "@/lib/pluginUi";
import { useApp } from "@/lib/store";
import type { ShopStatus } from "./types";

const base = "/plugins/shop";
const loadStatus = () => apiRequest<ShopStatus>("GET", base + "/status");

function ShopSettings() {
  const t = useT();
  const plugin = useApp((s) => s.plugins.find((p) => p.id === "shop"));
  const enabled = plugin?.state === "ready";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const [refresh, setRefresh] = useState(0);
  const { status, setStatus, fallback } = usePluginStatus(
    loadStatus,
    [plugin, refresh],
    undefined,
    t("connections.checkError"),
  );

  if (!status) return fallback;
  const savedTrust = status.disclosurePolicy === "trust";

  const update = async (policy: "ask" | "trust") => {
    if (busy || (policy === "trust" && !enabled) || policy === status.disclosurePolicy) return;
    setBusy(true);
    setProblem(null);
    try {
      const next = policy === "ask"
        ? await apiRequest<ShopStatus>(...DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints.shop)
        : await apiRequest<ShopStatus>("PATCH", base + "/permissions", { disclosurePolicy: "trust" });
      setStatus(next);
    } catch {
      setProblem("common.actionFailed");
      setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <section className="space-y-2.5 rounded-2xl border border-line bg-surface px-4 py-3.5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <ShoppingBag className="size-4 shrink-0 text-accent" aria-hidden />
          {t("shop.title")}
        </h3>
        <p className="text-[0.8125rem] leading-relaxed text-ink-2">{t("shop.anonymous")}</p>
        <p className="text-[0.8125rem] leading-relaxed text-ink-2">{t("shop.checkoutHint")}</p>
        <a
          className="inline-flex min-h-9 items-center gap-1.5 text-[0.8125rem] font-medium text-accent underline underline-offset-2"
          href="https://shop.app"
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("shop.learnMore")} <ExternalLink className="size-3.5 shrink-0" aria-hidden />
        </a>
      </section>
      {problem && <div ref={revealPluginStatus}><Notice tone="bad">{t(problem)}</Notice></div>}
      <section className="space-y-2 border-t border-line pt-3" data-consent-control={disclosureTrustControlId("plugin")}>
        <h3 className="text-sm font-semibold text-ink">{t("disclosure.sensitiveCheck")}</h3>
        <p className="text-[0.8125rem] leading-relaxed text-ink-2">{t("shop.disclosureHint")}</p>
        {!enabled && savedTrust ? (
          <Button size="sm" disabled={busy} loading={busy} onClick={() => void update("ask")}>
            {t("sensitive.revoke")}
          </Button>
        ) : (
          <DisclosurePolicyControl
            label={t("disclosure.sensitiveCheck")}
            value={status.disclosurePolicy}
            disabled={busy || (!enabled && !savedTrust)}
            onChange={(next) => void update(next)}
          />
        )}
      </section>
    </div>
  );
}

registerPluginSettings("shop", ShopSettings);
