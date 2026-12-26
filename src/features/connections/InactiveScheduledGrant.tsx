import { Button } from "@/design/ui";
import { useT } from "@/lib/i18n";

// Revoking a saved grant can force review when "Same as chat" would restore automatic access.
export function InactiveScheduledGrant({ disabled, label, reason, onRevoke }: {
  disabled: boolean; label: string; reason: string; onRevoke: () => void;
}) {
  const t = useT();
  return (
    <div data-hands="" className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-xs text-ink-3">{reason}</p>
      <Button size="sm" disabled={disabled} aria-label={`${t("sensitive.revoke")} · ${label}`} onClick={onRevoke}>
        {t("sensitive.revoke")}
      </Button>
    </div>
  );
}
