import { Button, cn, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { browserAddress, type BrowserNavigation } from "@shared/browser-navigation";
import { ArrowLeft, ArrowRight, RotateCw } from "lucide-react";
import { useState } from "react";
import type { BrowserSessionView } from "./useBrowserSession";

interface ToolbarProps {
  active: BrowserSessionView;
  busy: boolean;
  navigating: boolean;
  navigate: (action: BrowserNavigation) => Promise<void>;
}

export function BrowserToolbar({ active, busy, navigating, navigate }: ToolbarProps) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const [review, setReview] = useState<URL | null>(null);
  const [invalid, setInvalid] = useState(false);
  const reset = () => {
    setDraft(null);
    setReview(null);
    setInvalid(false);
  };
  const go = (action: BrowserNavigation) => {
    reset();
    void navigate(action);
  };
  const current = active.currentUrl === "about:blank" ? "" : active.currentUrl;
  return (
    <div
      className="peer shrink-0 border-b border-line bg-surface"
      data-review={!!review}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) reset();
      }}
    >
      <form
        className="flex items-center gap-1 px-2 py-1.5"
        aria-label={t("browser.navigation.toolbar")}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || review) return;
          const target = browserAddress(draft ?? current);
          if (!target) {
            setInvalid(true);
            return;
          }
          if (!active.approvedOrigins.includes(target.origin)) {
            setReview(target);
            return;
          }
          go({ direction: "open", url: target.href });
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            reset();
          }
        }}
      >
        <IconButton size="sm" label={t("browser.navigation.back")} disabled={busy} onClick={() => go({ direction: "back" })}>
          <ArrowLeft className="size-4" />
        </IconButton>
        <IconButton size="sm" label={t("browser.navigation.forward")} disabled={busy} onClick={() => go({ direction: "forward" })}>
          <ArrowRight className="size-4" />
        </IconButton>
        <IconButton size="sm" label={t("browser.action.reload")} disabled={busy || !current} onClick={() => go({ direction: "reload" })}>
          <RotateCw className={cn("size-4", navigating && "animate-spin")} />
        </IconButton>
        <input
          type="text"
          inputMode="url"
          enterKeyHint="go"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          dir="ltr"
          disabled={busy}
          aria-label={t("browser.navigation.address")}
          aria-invalid={invalid}
          placeholder={t("browser.navigation.address")}
          className="h-9 min-w-0 flex-1 rounded-lg border border-line-strong bg-bg px-2 text-base text-ink outline-none focus:border-accent sm:text-sm"
          value={draft ?? current}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setDraft(e.currentTarget.value);
            setReview(null);
            setInvalid(false);
          }}
        />
        <Button size="sm" type="submit" disabled={busy || !!review}>{t("browser.navigation.go")}</Button>
      </form>
      {invalid && <p role="alert" className="px-3 pb-2 text-xs text-bad">{t("browser.navigation.invalid")}</p>}
      {review && (
        <div className="flex max-h-[28dvh] flex-wrap items-center gap-2 overflow-y-auto border-t border-line bg-warn/10 px-3 py-2 text-xs text-ink">
          <span className="min-w-36 flex-1 [overflow-wrap:anywhere] max-sm:basis-full">
            {t("browser.navigation.review")} <bdi className="font-mono font-semibold">{review.origin}</bdi>
          </span>
          <Button size="sm" onClick={reset} disabled={busy}>{t("common.cancel")}</Button>
          <Button size="sm" variant="primary" disabled={busy}
            onClick={() => go({ direction: "open", url: review.href, approvedOrigin: review.origin })}>
            {t("browser.navigation.allow")}
          </Button>
          <Button size="sm" disabled={busy}
            onClick={() => go({ direction: "open", url: review.href, approvedOrigin: review.origin, remember: true })}>
            {t("browser.site.alwaysOpen")}
          </Button>
        </div>
      )}
    </div>
  );
}
