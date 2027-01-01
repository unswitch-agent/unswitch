import { cn } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { CircleAlert, CircleCheck, X } from "lucide-react";

export function Toasts() {
  const t = useT();
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  return (
    <div aria-live="polite" className="toasts pointer-events-none fixed inset-x-0 z-[90] flex flex-col items-center gap-2 px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
      {toasts.map((item) => (
        <div
          key={item.id}
          data-toast={item.id}
          role="status"
          data-theme="dark"
          className="float-plate pointer-events-auto flex max-w-md animate-rise items-center gap-2.5 rounded-md border border-line bg-raised py-2.5 pr-2 pl-3.5 text-sm text-ink shadow-float"
        >
          {item.tone === "bad" && <CircleAlert className="size-4 shrink-0 text-bad" aria-hidden />}
          {item.tone === "ok" && <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />}
          <span className={cn("min-w-0 flex-1")}>{item.text}</span>
          {item.undo && <button type="button" onClick={() => dismiss(item.id, true)} className="-my-1.5 min-h-9 shrink-0 rounded-md px-2.5 font-medium text-accent hover:bg-hover">{t("common.undo")}</button>}
          {item.open && <button type="button" onClick={() => { dismiss(item.id); item.open?.(); }} className="-my-1.5 min-h-9 shrink-0 rounded-md px-2.5 font-medium text-accent hover:bg-hover">{t("common.open")}</button>}
          <button
            type="button"
            aria-label={t("common.dismiss")}
            onClick={() => dismiss(item.id)}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-ink-3 hover:bg-hover hover:text-ink"
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
