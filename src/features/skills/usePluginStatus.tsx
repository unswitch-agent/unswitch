import { Button, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useFocusReload } from "@/lib/useFocusReload";
import { RefreshCw } from "lucide-react";
import { type SetStateAction, useCallback, useRef, useState } from "react";

/** Keep new errors and pairing codes in view even in a short, scrollable settings panel. */
export function revealPluginStatus(element: Element | null) {
  element?.scrollIntoView?.({ block: "nearest" });
}

/** Reload a settings panel on focus or retry without letting an old read replace a newer edit. */
export function usePluginStatus<T>(
  load: () => Promise<T>,
  deps: readonly [unknown, unknown?],
  onLoaded?: (status: T) => void,
  errorMessage?: string,
) {
  const t = useT();
  const [status, apply] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const reload = () => setRetry(n => n + 1);
  const version = useRef(0);
  const setStatus = useCallback((next: SetStateAction<T | null>) => {
    version.current++;
    apply(next);
  }, []);

  useFocusReload(async isActive => {
    const request = ++version.current;
    setFailed(false);
    try {
      const next = await load();
      if (!isActive() || request !== version.current) return;
      apply(next);
      onLoaded?.(next);
    } catch {
      if (isActive() && request === version.current) setFailed(true);
    }
  }, [load, ...deps, retry]);

  const fallback = status ? null : failed ? (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-3.5 py-2.5 text-xs text-ink-2">
      <span>{errorMessage ?? t("skills.details.loadFailed")}</span>
      <Button size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={reload}>
        {t("skills.details.retry")}
      </Button>
    </div>
  ) : (
    <div className="flex items-center gap-2 py-2 text-xs text-ink-3" role="status" aria-live="polite">
      <Spinner className="size-4" />
      <span>{t("common.loading")}</span>
    </div>
  );
  return { status, setStatus, fallback, reload };
}
