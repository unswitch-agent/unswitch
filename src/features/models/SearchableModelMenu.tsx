import { ProviderMark } from "@/design/icons";
import { cn, Menu, MenuItem, MenuLabel, MenuSeparator } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import type { ModelRef, ProviderInfo } from "@shared/types";
import { Search, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { mergeProviderModels, providerHasFullCatalog, splitProviderModelsForDisplay } from "./modelCatalog";

/**
 * Compact search input placed at the top of model picker menus without stealing Radix
 * keyboard navigation (`ArrowDown` / `Tab`) or closing on clearing non-empty queries.
 */
export function ModelSearchBox({
  query,
  onChange,
  className,
}: {
  query: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  const t = useT();
  return (
    <div
      className={cn("shrink-0 border-b border-line px-1.5 pt-1 pb-1.5", className)}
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
          className="h-9 w-full rounded-lg border border-line-strong bg-surface pr-8 pl-8 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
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
export function ModelCatalogToggle({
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
 * Reusable searchable model selector dropdown backed by curated provider models
 * plus lazily-loaded full provider catalogs from `useApp`.
 */
export function SearchableModelMenu({
  providers,
  selectedRef,
  onSelect,
  trigger,
  align = "start",
  side = "bottom",
  contentClassName,
  defaultOption,
}: {
  providers: ProviderInfo[];
  selectedRef: ModelRef | null | undefined;
  onSelect: (ref: ModelRef | null) => void;
  trigger: ReactNode;
  align?: "start" | "end" | "center";
  side?: "top" | "bottom";
  contentClassName?: string;
  defaultOption?: {
    label: string;
    checked: boolean;
    onSelect: () => void;
  };
}) {
  const t = useT();
  const providerCatalogs = useApp((s) => s.providerCatalogs);
  const providerCatalogLoading = useApp((s) => s.providerCatalogLoading);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (open) {
      void useApp.getState().loadReadyProviderCatalogs();
    } else {
      setQuery("");
      setShowAll(false);
    }
  }, [open]);

  const ready = providers.filter((p) => p.status === "ready" && p.models.length > 0);
  const curatedCount = ready.reduce((sum, p) => {
    const baseFree = p.id === "openrouter" ? Math.min(3, openrouterFreeModels.length) : 0;
    return sum + p.models.filter((m) => !m.free).length + baseFree;
  }, 0);
  const totalCount = ready.reduce((sum, p) => {
    const catalog = providerHasFullCatalog(p) ? providerCatalogs[p.id] : undefined;
    const merged = mergeProviderModels(p.models, catalog);
    return sum + (p.id === "openrouter" ? mergeProviderModels(merged, openrouterFreeModels).length : merged.length);
  }, 0);
  const loadingAny = ready.some((p) => providerHasFullCatalog(p) && Boolean(providerCatalogLoading[p.id]));

  const trimmedQuery = query.trim();
  const groups = ready
    .map((p) => {
      const catalog = providerHasFullCatalog(p) ? providerCatalogs[p.id] : undefined;
      const split = splitProviderModelsForDisplay({
        provider: p,
        catalog,
        freeModels: p.id === "openrouter" ? openrouterFreeModels : undefined,
        query,
        showAll,
        selectedRef,
      });
      return {
        provider: p,
        models: split.regular,
        freeModels: split.free,
      };
    })
    .filter((g) => !trimmedQuery || g.models.length > 0 || g.freeModels.length > 0);

  const showDefaultOption = Boolean(
    defaultOption && (!trimmedQuery || defaultOption.label.toLowerCase().includes(trimmedQuery.toLowerCase())),
  );

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      align={align}
      side={side}
      contentClassName={cn("flex w-80 max-w-[calc(100vw-1.5rem)] flex-col sm:w-96", contentClassName)}
      trigger={trigger}
    >
      {ready.length > 0 && <ModelSearchBox query={query} onChange={setQuery} />}

      <div
        role="group"
        aria-label={t("models.modelLabel")}
        className="relative min-h-11 flex-initial overflow-y-auto overscroll-contain"
      >
        {showDefaultOption && defaultOption && (
          <>
            <MenuItem checked={defaultOption.checked} onSelect={defaultOption.onSelect}>
              {defaultOption.label}
            </MenuItem>
            {groups.length > 0 && <MenuSeparator />}
          </>
        )}

        {groups.map((g, gi) => (
          <div key={g.provider.id}>
            {gi > 0 && <MenuSeparator />}
            <MenuLabel>{g.provider.name}</MenuLabel>
            {g.models.map((m) => {
              const checked = Boolean(selectedRef && selectedRef.provider === g.provider.id && selectedRef.id === m.id);
              const showSlugHint = (Boolean(trimmedQuery) || showAll) && m.id !== m.name;
              const hint = m.recommended ? t("common.recommended") : showSlugHint ? m.id : undefined;
              return (
                <MenuItem
                  key={`${g.provider.id}/${m.id}`}
                  icon={<ProviderMark id={g.provider.id} size="xs" />}
                  hint={hint}
                  checked={checked}
                  onSelect={() => onSelect({ provider: g.provider.id, id: m.id })}
                >
                  {m.name}
                </MenuItem>
              );
            })}
            {g.freeModels.length > 0 && (
              <div>
                <div className="mt-1 border-t border-line/70 px-2.5 pt-2 pb-1">
                  <p className="text-xs font-semibold text-ink-2">{t("models.freeSectionTitle")}</p>
                  <p className="mt-0.5 text-[0.75rem] leading-snug text-ink-3">{t("models.freeDisclaimer")}</p>
                </div>
                {g.freeModels.map((m) => {
                  const checked = Boolean(selectedRef && selectedRef.provider === g.provider.id && selectedRef.id === m.id);
                  const hint = (Boolean(trimmedQuery) || showAll) && m.id !== m.name ? m.id : t("models.freeBadge");
                  return (
                    <MenuItem
                      key={`${g.provider.id}/${m.id}`}
                      icon={<ProviderMark id={g.provider.id} size="xs" />}
                      hint={hint}
                      checked={checked}
                      onSelect={() => onSelect({ provider: g.provider.id, id: m.id })}
                    >
                      {m.name}
                    </MenuItem>
                  );
                })}
              </div>
            )}
          </div>
        ))}

        {ready.length > 0 && groups.length === 0 && !showDefaultOption && trimmedQuery && (
          <p className="px-2.5 py-4 text-center text-xs text-ink-3">{t("models.noMatches", { query: trimmedQuery })}</p>
        )}

        {ready.length === 0 && !showDefaultOption && <MenuLabel>{t("settings.model.noneConnected")}</MenuLabel>}
      </div>

      {ready.length > 0 && (
        <ModelCatalogToggle
          showAll={showAll}
          onToggle={() => setShowAll((v) => !v)}
          totalCount={totalCount}
          curatedCount={curatedCount}
          loading={loadingAny}
          query={query}
        />
      )}
    </Menu>
  );
}
