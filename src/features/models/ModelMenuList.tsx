import { ProviderMark } from "@/design/icons";
import { cn, MenuItem, MenuLabel, MenuSeparator } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { ModelInfo, ModelRef, ProviderInfo } from "@shared/types";
import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { mergeProviderModels, providerHasFullCatalog, splitProviderModelsForDisplay } from "./modelCatalog";

/**
 * Compact search input placed at the top of model picker menus without stealing Radix
 * keyboard navigation (`ArrowDown` / `Tab`) or closing on clearing non-empty queries.
 */
function ModelSearchBox({
  query,
  onChange,
}: {
  query: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  return (
    <div
      className="shrink-0 border-b border-line px-1.5 pt-1 pb-1.5"
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
    >
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2.5 size-3.5 text-ink-3" aria-hidden />
        <input
          type="search"
          value={query}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              if (query) {
                e.preventDefault();
                e.stopPropagation();
                onChange("");
              }
              return;
            }
            if (e.key === "ArrowDown" || e.key === "Tab") return;
            e.stopPropagation();
          }}
          placeholder={t("models.searchPlaceholder")}
          aria-label={t("models.searchAria")}
          className="h-9 w-full rounded-lg border border-line-strong bg-surface pr-8 pl-8 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button
            type="button"
            aria-label={t("models.clearSearch")}
            onClick={(e) => {
              e.stopPropagation();
              onChange("");
            }}
            className="absolute right-1.5 grid size-6 place-items-center rounded-md text-ink-3 hover:bg-sunken hover:text-ink"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Non-menuitem footer button that expands curated model lists to show all catalog models
 * (or collapses back to recommended picks) while keeping the dropdown open.
 */
function ModelCatalogToggle({
  showAll,
  onToggle,
  totalCount,
  curatedCount,
  loading,
  query,
}: {
  showAll: boolean;
  onToggle: () => void;
  totalCount: number;
  curatedCount: number;
  loading: boolean;
  query: string;
}) {
  const t = useT();
  if (query.trim()) return null;
  if (!loading && totalCount <= curatedCount) return null;

  return (
    <div
      className="shrink-0 border-t border-line px-1.5 pt-1.5 pb-0.5"
      onPointerMove={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onToggle();
        }}
        className="flex min-h-8 w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
      >
        <span>
          {loading && totalCount <= curatedCount
            ? t("models.loadingAll")
            : showAll
              ? t("models.showRecommendedOnly")
              : t("models.showAllCount", { count: totalCount })}
        </span>
      </button>
    </div>
  );
}

/**
 * The models inside an open menu: a search box, the models of every connected provider, and a button that shows
 * whole catalogs. It only exists while the menu is open, so each search starts empty.
 */
export function ModelMenuList({
  label,
  providers,
  selectedRef,
  onSelect,
  compact = false,
  defaultOption,
}: {
  label: string;
  providers: ProviderInfo[];
  selectedRef: ModelRef | null | undefined;
  onSelect: (ref: ModelRef) => void;
  /** Shows names alone until the person searches or asks for all models. */
  compact?: boolean;
  defaultOption?: { label: string; checked: boolean; onSelect: () => void };
}) {
  const t = useT();
  const catalogs = useApp((s) => s.providerCatalogs);
  const catalogLoading = useApp((s) => s.providerCatalogLoading);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void useApp.getState().loadReadyProviderCatalogs();
    // Wait a frame so Floating UI applies --radix-popper-available-height before measuring.
    const frame = requestAnimationFrame(() => {
      const el = list.current;
      const active = el?.querySelector<HTMLElement>("[data-checked]");
      if (el && active && active.offsetTop + active.offsetHeight > el.clientHeight) {
        el.scrollTop = Math.max(0, active.offsetTop - Math.floor((el.clientHeight - active.offsetHeight) / 2));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const wanted = query.trim();
  const detailed = Boolean(wanted) || showAll;
  const connected = providers.filter((p) => p.status === "ready" && p.models.length > 0).map((provider) => {
    const catalog = providerHasFullCatalog(provider) ? catalogs[provider.id] : undefined;
    const freeModels = provider.id === "openrouter" ? openrouterFreeModels : undefined;
    return {
      provider,
      curated: provider.models.filter((m) => !m.free).length + Math.min(3, freeModels?.length ?? 0),
      total: mergeProviderModels(mergeProviderModels(provider.models, catalog), freeModels).length,
      loading: providerHasFullCatalog(provider) && Boolean(catalogLoading[provider.id]),
      ...splitProviderModelsForDisplay({ provider, catalog, freeModels, query, showAll, selectedRef }),
    };
  });
  const groups = connected.filter((g) => !wanted || g.regular.length > 0 || g.free.length > 0);
  const shown = groups.reduce((sum, g) => sum + g.regular.length + g.free.length, 0);
  const labelled = compact ? detailed && groups.length > 1 : true;
  const offered = defaultOption && (!wanted || defaultOption.label.toLowerCase().includes(wanted.toLowerCase())) ? defaultOption : undefined;
  if (compact && !connected.length) return null;

  const item = (provider: ProviderInfo, m: ModelInfo, note?: string) => (
    <MenuItem
      key={`${provider.id}/${m.id}`}
      icon={<ProviderMark id={provider.id} size="xs" />}
      hint={note ?? (detailed && m.id !== m.name ? m.id : m.free ? t("models.freeBadge") : undefined)}
      checked={selectedRef?.provider === provider.id && selectedRef.id === m.id}
      onSelect={() => onSelect({ provider: provider.id, id: m.id })}
    >
      {m.name}
    </MenuItem>
  );

  return (
    <>
      {connected.length > 0 && <ModelSearchBox query={query} onChange={setQuery} />}
      <div
        ref={list}
        role="group"
        aria-label={label}
        className={cn(
          "relative overflow-y-auto overscroll-contain",
          // A few names never have to make room for what follows them in the menu.
          compact && !detailed && shown <= 3 ? "shrink-0" : "min-h-11 flex-initial",
        )}
      >
        {offered && (
          <>
            <MenuItem checked={offered.checked} onSelect={offered.onSelect}>
              {offered.label}
            </MenuItem>
            {groups.length > 0 && <MenuSeparator />}
          </>
        )}
        {groups.map(({ provider, regular, free }, index) => (
          <div key={provider.id}>
            {labelled && index > 0 && <MenuSeparator />}
            {labelled && <MenuLabel>{provider.name}</MenuLabel>}
            {regular.map((m) => item(provider, m, m.recommended && (!compact || detailed) ? t("common.recommended") : undefined))}
            {free.length > 0 && (
              <div>
                <div className="mt-1 border-t border-line/70 px-2.5 pt-2 pb-1">
                  <p className="text-xs font-semibold text-ink-2">{t("models.freeSectionTitle")}</p>
                  <p className="mt-0.5 text-[0.75rem] leading-snug text-ink-3">{t("models.freeDisclaimer")}</p>
                </div>
                {free.map((m) => item(provider, m))}
              </div>
            )}
          </div>
        ))}
        {connected.length > 0 && groups.length === 0 && !offered && (
          <p className="px-2.5 py-4 text-center text-xs text-ink-3">{t("models.noMatches", { query: wanted })}</p>
        )}
        {connected.length === 0 && !offered && <MenuLabel>{t("settings.model.noneConnected")}</MenuLabel>}
      </div>
      {connected.length > 0 && (
        <ModelCatalogToggle
          showAll={showAll}
          onToggle={() => setShowAll((v) => !v)}
          totalCount={connected.reduce((sum, g) => sum + g.total, 0)}
          curatedCount={connected.reduce((sum, g) => sum + g.curated, 0)}
          loading={connected.some((g) => g.loading)}
          query={query}
        />
      )}
    </>
  );
}
