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
  if (!routeDecision && !costBreakdown) return null;

  return (
    <div className="space-y-1.5 rounded-xl border border-line bg-surface-2/50 p-2.5 text-xs">
      {routeDecision && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink">
              Route: {routeDecision.selected.provider}/{routeDecision.selected.id}
            </span>
            <span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-muted">
              {routeDecision.localOnly ? "Local" : routeDecision.preference}
              {routeDecision.pinned ? " · pinned" : ""}
            </span>
          </div>
          <div className="text-muted">{routeDecision.reasonLabel}</div>
          {routeDecision.dataCategories.length > 0 && (
            <div className="text-muted">Categories: {routeDecision.dataCategories.join(", ")}</div>
          )}
        </>
      )}
      {costBreakdown && (
        <div className="flex flex-wrap gap-3 text-[11px] text-muted">
          <span>Measured: {formatMicros(costBreakdown.measuredCostMicros)}</span>
          <span>Estimated: {formatMicros(costBreakdown.estimatedCostMicros)}</span>
          {costBreakdown.unknownCostCalls > 0 && <span>Unknown-price calls: {costBreakdown.unknownCostCalls}</span>}
        </div>
      )}
      {(onPinRoute || onDisableAutoRouting) && (
        <div className="flex flex-wrap gap-2 pt-1">
          {onPinRoute && !routeDecision?.pinned && (
            <Button size="sm" variant="ghost" onClick={onPinRoute}>
              Pin route for chat
            </Button>
          )}
          {onDisableAutoRouting && routeDecision && !routeDecision.explicit && (
            <Button size="sm" variant="ghost" onClick={onDisableAutoRouting}>
              Turn off auto-routing
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
