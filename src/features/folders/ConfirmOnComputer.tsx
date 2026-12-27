import { cn } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useWaited } from "@/lib/useWaited";

/**
 * The computer asks before it lists or shares a new place, and the person may be looking at a phone.
 * Most requests need no answer there, so the note waits a moment before it appears.
 */
export function ConfirmOnComputer({ waiting, className }: { waiting: boolean; className?: string }) {
  const t = useT();
  const shown = useWaited(waiting, 600);
  return shown ? <p role="status" className={cn("text-sm text-ink-2", className)}>{t("folders.checkingAccess")}</p> : null;
}
