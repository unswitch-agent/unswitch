import { useT } from "@/lib/i18n";
import type { ChatMessage } from "@shared/types";
import { Button } from "@/design/ui";

function formatMicros(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

export function RouteBudgetCard({
  routeDecision,
  costBreakdown,
  onPinRoute,
  onDisableAutoRouting,
}: {
  routeDecision?: ChatMessage["routeDecision"];
  costBreakdown?: ChatMessage["costBreakdown"];
  onPinRoute?: () => void;
  onDisableAutoRouting?: () => void;
}) {
  const t = useT();
  const code = routeDecision?.reasonCode;
  const reason = code === "chat-route-pinned" ? t("route.pinned")
    : code === "sparse-evidence-keep-explicit" ? t("route.sparse")
    : code === "private-local-preferred" ? t("route.private")
    : code === "balanced-cost-latency" ? t("route.balanced")
    : code === "best-quality-approved" ? t("route.quality")
    : code === "explicit-chat-model" || code === "auto-routing-off" ? t("route.explicit")
    : routeDecision?.reasonLabel;
  if (!routeDecision && !costBreakdown) return null;

  return (
    <div className="space-y-1.5 rounded-xl border border-line bg-sunken/50 p-2.5 text-xs">
      {routeDecision && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink">
              {t("route.title")} {routeDecision.selected.provider}/{routeDecision.selected.id}
            </span>
            <span className="rounded-full bg-surface px-2 py-0.5 text-[0.625rem] text-ink-2">
              {routeDecision.localOnly ? t("route.local") : t(routeDecision.preference === "best-quality" ? "watch.quality" : routeDecision.preference === "private" ? "watch.private" : "watch.balanced")}
              {routeDecision.pinned ? " · " + t("route.pinned") : ""}
            </span>
          </div>
          <div className="text-ink-2">{reason}</div>
          {routeDecision.dataCategories.length > 0 && (
            <div className="text-ink-2">{t("route.categories")} {routeDecision.dataCategories.join(", ")}</div>
          )}
        </>
      )}
      {costBreakdown && (
        <div className="flex flex-wrap gap-3 text-[0.6875rem] text-ink-2">
          <span>{t("route.measured")} {formatMicros(costBreakdown.measuredCostMicros)}</span>
          <span>{t("route.estimated")} {formatMicros(costBreakdown.estimatedCostMicros)}</span>
          {costBreakdown.unknownCostCalls > 0 && <span>{t("route.unknown")} {costBreakdown.unknownCostCalls}</span>}
        </div>
      )}
      {(onPinRoute || onDisableAutoRouting) && (
        <div className="flex flex-wrap gap-2 pt-1">
          {onPinRoute && !routeDecision?.pinned && (
            <Button size="sm" variant="ghost" onClick={onPinRoute}>
              {t("route.pin")}
            </Button>
          )}
          {onDisableAutoRouting && routeDecision && !routeDecision.explicit && (
            <Button size="sm" variant="ghost" onClick={onDisableAutoRouting}>
              {t("route.off")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
