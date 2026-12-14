import { foldSearchText, skillCategoryOrder } from "@shared/skill-categories";
import type { AppId, Connection, Plugin } from "@shared/types";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ClipboardList,
  Compass,
  Ellipsis,
  FileText,
  Landmark,
  Megaphone,
  Plus,
  Puzzle,
  RefreshCw,
  Scale,
  Search,
  Sparkles,
  Store,
  Trash2,
  TrendingUp,
  Users,
  Wand,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { AppIcon } from "@/design/icons";
import {
  Button,
  Card,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  Page,
  SectionTitle,
  Segmented,
  Spinner,
  StatusPill,
  TextInput,
} from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { notifyPluginInstalled } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import { SkillDetails } from "./SkillDetails";

type StatusFilter = "all" | "enabled" | "available";

const PLUGINS_FILTER_ID = "__plugins__";

const CATEGORY_ICONS: Record<string, typeof Wand> = {
  documents: FileText,
  notes: BookOpen,
  productivity: Sparkles,
  finance: Landmark,
  hr: Users,
  legal: Scale,
  marketing: Megaphone,
  operations: ClipboardList,
  product: Compass,
  sales: TrendingUp,
  "small-business": Store,
  general: CircleHelp,
};

function categoryKeyOf(item: Plugin): string {
  return item.categoryId || foldSearchText(item.category) || "general";
}

function categoryIconFor(categoryId: string) {
  return CATEGORY_ICONS[categoryId] ?? Wand;
}

function matchesSearch(item: Plugin, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = foldSearchText(
    [
      item.id,
      item.name,
      item.description,
      item.category,
      item.categoryId ?? "",
      ...(item.tags ?? []),
      item.about ?? "",
      ...(item.does ?? []),
      ...(item.examples ?? []),
    ].join(" "),
  );
  return tokens.every((tok) => haystack.includes(tok));
}

function matchesStatus(item: Plugin, status: StatusFilter): boolean {
  if (status === "all") return true;
  const enabled = item.state === "ready" || item.state === "needs-attention";
  return status === "enabled" ? enabled : !enabled;
}

interface SkillGroup {
  id: string;
  label: string;
  items: Plugin[];
  readyCount: number;
}

function SemanticSearchStrip() {
  const t = useT();
  const status = useApp((s) => s.memorySearch);
  const downloadSemanticModel = useApp((s) => s.downloadSemanticModel);
  if (!status) return null;

  const mb = status.downloadMb || 129;
  const percent = Math.max(0, Math.min(100, Math.round((status.progress ?? 0) * 100)));
  const isReady = status.downloaded || status.stage === "ready";
  const isDownloading = status.stage === "downloading";
  const isStarting = status.stage === "starting";
  const isError = status.stage === "error";

  const body = isDownloading
    ? t("skills.semantic.downloading", { mb, percent })
    : isStarting
      ? t("skills.semantic.starting")
      : isError
        ? status.error || t("skills.semantic.error")
        : isReady
          ? t("skills.semantic.ready")
          : t("skills.semantic.idle", { mb });

  return (
    <Card className="px-4 py-3" role="region" aria-label={t("skills.semantic.title")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-xs font-semibold text-ink">{t("skills.semantic.title")}</div>
            <p className={`text-xs ${isError ? "text-bad" : "text-ink-3"}`}>{body}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isDownloading ? (
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label={t("skills.semantic.title")}
              className="h-1.5 w-24 overflow-hidden rounded-full bg-surface-2"
            >
              <div className="h-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
            </div>
          ) : isStarting ? (
            <Spinner className="size-4 text-accent" />
          ) : isReady && !isError ? (
            <StatusPill tone="ok">{t("skills.semantic.readyBadge")}</StatusPill>
          ) : (
            <Button size="sm" onClick={() => void downloadSemanticModel()}>
              {isError ? t("skills.semantic.retry") : t("skills.semantic.download", { mb })}
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * Unified Skills & Plugins page: searchable, filterable by status and category,
 * with collapsible skill category groups and code-backed plugins clearly separated.
 */
export function SkillsPage() {
  const t = useT();
  const extensions = useApp((s) => s.plugins);
  const connections = useApp((s) => s.connections);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const details = detailsId ? extensions.find((p) => p.id === detailsId) : undefined;

  const tokens = useMemo(
    () =>
      foldSearchText(query)
        .split(/\s+/)
        .filter(Boolean),
    [query],
  );

  // Items matching search + status (used to compute live category pill counts).
  const baseMatched = useMemo(
    () => extensions.filter((item) => matchesStatus(item, status) && matchesSearch(item, tokens)),
    [extensions, status, tokens],
  );

  // All available category pills from the full catalog, paired with live match counts.
  const categoryPills = useMemo(() => {
    const labelByCat = new Map<string, string>();
    const totalByCat = new Map<string, number>();
    const matchByCat = new Map<string, number>();
    let totalPlugins = 0;
    let matchedPlugins = 0;

    for (const item of extensions) {
      if (item.kind === "plugin") {
        totalPlugins++;
      } else {
        const cid = categoryKeyOf(item);
        if (!labelByCat.has(cid)) labelByCat.set(cid, item.category);
        totalByCat.set(cid, (totalByCat.get(cid) ?? 0) + 1);
      }
    }

    for (const item of baseMatched) {
      if (item.kind === "plugin") {
        matchedPlugins++;
      } else {
        const cid = categoryKeyOf(item);
        matchByCat.set(cid, (matchByCat.get(cid) ?? 0) + 1);
      }
    }

    const sortedCats = [...labelByCat.entries()]
      .sort(([aId, aLabel], [bId, bLabel]) => {
        const diff = skillCategoryOrder(aId) - skillCategoryOrder(bId);
        return diff !== 0 ? diff : aLabel.localeCompare(bLabel);
      })
      .map(([id, label]) => ({
        id,
        label,
        total: totalByCat.get(id) ?? 0,
        count: matchByCat.get(id) ?? 0,
      }));

    return { sortedCats, totalPlugins, matchedPlugins };
  }, [extensions, baseMatched]);

  const filtering = tokens.length > 0 || status !== "all" || selectedCategory !== "all";
  const autoExpand = tokens.length > 0 || selectedCategory !== "all" || status === "available";

  // Final filtered skills grouped by canonical category + filtered plugins.
  const { skillGroups, visiblePlugins, shownCount } = useMemo(() => {
    const groupsMap = new Map<string, SkillGroup>();
    const plugins: Plugin[] = [];

    for (const item of baseMatched) {
      if (item.kind === "plugin") {
        if (selectedCategory === "all" || selectedCategory === PLUGINS_FILTER_ID) {
          plugins.push(item);
        }
        continue;
      }
      const cid = categoryKeyOf(item);
      if (selectedCategory !== "all" && selectedCategory !== cid) continue;
      let group = groupsMap.get(cid);
      if (!group) {
        group = { id: cid, label: item.category, items: [], readyCount: 0 };
        groupsMap.set(cid, group);
      }
      group.items.push(item);
      if (item.state === "ready") group.readyCount++;
    }

    const groups = [...groupsMap.values()].sort((a, b) => {
      const diff = skillCategoryOrder(a.id) - skillCategoryOrder(b.id);
      return diff !== 0 ? diff : a.label.localeCompare(b.label);
    });
    for (const g of groups) {
      g.items.sort((a, b) => a.name.localeCompare(b.name));
    }

    const skillsShown = groups.reduce((acc, g) => acc + g.items.length, 0);
    return {
      skillGroups: groups,
      visiblePlugins: plugins,
      shownCount: skillsShown + plugins.length,
    };
  }, [baseMatched, selectedCategory]);

  const allCollapsed = useMemo(
    () => skillGroups.length > 0 && skillGroups.every((g) => Boolean(collapsed[g.id])),
    [skillGroups, collapsed],
  );

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleAllGroups = () => {
    if (allCollapsed) {
      setCollapsed({});
    } else {
      const next: Record<string, boolean> = {};
      for (const g of skillGroups) next[g.id] = true;
      setCollapsed(next);
    }
  };

  const clearFilters = () => {
    setQuery("");
    setStatus("all");
    setSelectedCategory("all");
  };

  return (
    <Page title={t("skills.title")} description={t("skills.description")}>
      <div className="space-y-6">
        {/* Search, status filter, and category pills */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-0 flex-1 basis-56">
              <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
              <TextInput
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("skills.searchPlaceholder")}
                aria-label={t("skills.searchPlaceholder")}
                className="pl-10 pr-9"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={t("skills.clearSearch")}
                  className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </div>

            <Segmented<StatusFilter>
              label={t("skills.statusAria")}
              value={status}
              onChange={setStatus}
              options={[
                { value: "all", label: t("skills.status.all") },
                { value: "enabled", label: t("skills.status.enabled") },
                { value: "available", label: t("skills.status.available") },
              ]}
            />
          </div>

          <nav aria-label={t("skills.categoriesAria")} className="flex flex-wrap items-center gap-1.5">
            <CategoryPill
              active={selectedCategory === "all"}
              label={t("skills.categoryAll")}
              count={baseMatched.length}
              onClick={() => setSelectedCategory("all")}
            />
            {categoryPills.sortedCats.map((cat) => {
              if (tokens.length > 0 && cat.count === 0 && selectedCategory !== cat.id) return null;
              return (
                <CategoryPill
                  key={cat.id}
                  active={selectedCategory === cat.id}
                  label={cat.label}
                  count={cat.count}
                  onClick={() => setSelectedCategory(selectedCategory === cat.id ? "all" : cat.id)}
                />
              );
            })}
            {categoryPills.totalPlugins > 0 && (tokens.length === 0 || categoryPills.matchedPlugins > 0 || selectedCategory === PLUGINS_FILTER_ID) && (
              <CategoryPill
                active={selectedCategory === PLUGINS_FILTER_ID}
                label={t("skills.sectionPlugins")}
                count={categoryPills.matchedPlugins}
                onClick={() => setSelectedCategory(selectedCategory === PLUGINS_FILTER_ID ? "all" : PLUGINS_FILTER_ID)}
              />
            )}
          </nav>

          {filtering && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3" role="status" aria-live="polite">
              <span>{t("skills.showingCount", { shown: shownCount, total: extensions.length })}</span>
              <button
                type="button"
                onClick={clearFilters}
                className="font-medium text-accent underline-offset-4 hover:underline"
              >
                {t("skills.clearFilters")}
              </button>
            </div>
          )}
        </div>

        <SemanticSearchStrip />

        {/* Empty filter state */}
        {shownCount === 0 ? (
          <EmptyState
            icon={<Search className="size-5" aria-hidden />}
            title={t("skills.noMatchTitle")}
            action={<Button onClick={clearFilters}>{t("skills.clearFilters")}</Button>}
          >
            {t("skills.noMatchBody")}
          </EmptyState>
        ) : (
          <div className="space-y-8">
            {/* Grouped Skills */}
            {skillGroups.length > 0 && (
              <section className="space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <SectionTitle hint={t("skills.sectionSkillsHint")}>{t("skills.sectionSkills")}</SectionTitle>
                  </div>
                  {skillGroups.length > 1 && !autoExpand && (
                    <button
                      type="button"
                      onClick={toggleAllGroups}
                      className="mb-3 shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                    >
                      {allCollapsed ? t("skills.expandAll") : t("skills.collapseAll")}
                    </button>
                  )}
                </div>

                <div className="space-y-4">
                  {skillGroups.map((group) => {
                    const isOpen = autoExpand || !collapsed[group.id];
                    const GroupIcon = categoryIconFor(group.id);
                    return (
                      <div key={group.id} className="space-y-2.5">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => toggleGroup(group.id)}
                          disabled={autoExpand}
                          className="flex min-h-10 w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                        >
                          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-sunken text-ink-2" aria-hidden>
                            <GroupIcon className="size-4" strokeWidth={1.9} />
                          </span>
                          <span className="min-w-0 flex-1 text-sm font-semibold text-ink">{group.label}</span>
                          <span className="shrink-0 rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium text-ink-2">
                            {t("skills.categoryCount", { active: group.readyCount, total: group.items.length })}
                          </span>
                          {!autoExpand &&
                            (isOpen ? (
                              <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />
                            ) : (
                              <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
                            ))}
                        </button>

                        {isOpen && (
                          <div className="space-y-2.5">
                            {group.items.map((item) => (
                              <ExtensionCard
                                key={item.id}
                                item={item}
                                connections={connections}
                                showCategory={false}
                                onDetails={() => setDetailsId(item.id)}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Code-backed Plugins */}
            {visiblePlugins.length > 0 && (
              <section>
                <SectionTitle hint={t("skills.sectionPluginsHint")}>{t("skills.sectionPlugins")}</SectionTitle>
                <div className="space-y-2.5">
                  {visiblePlugins.map((item) => (
                    <ExtensionCard
                      key={item.id}
                      item={item}
                      connections={connections}
                      showCategory
                      onDetails={() => setDetailsId(item.id)}
                    />
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>

      {details && <SkillDetails plugin={details} connections={connections} onClose={() => setDetailsId(null)} />}
    </Page>
  );
}

function CategoryPill({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={
        active
          ? "inline-flex min-h-8 items-center gap-1.5 rounded-full border border-accent/35 bg-accent-soft px-3 py-1 text-xs font-medium text-accent transition-colors"
          : "inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink-2 transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
      }
    >
      <span>{label}</span>
      <span className={active ? "text-[0.6875rem] text-accent/80" : "text-[0.6875rem] text-ink-3"}>{count}</span>
    </button>
  );
}

function ExtensionCard({
  item,
  connections,
  showCategory,
  onDetails,
}: {
  item: Plugin;
  connections: Connection[];
  showCategory: boolean;
  onDetails: () => void;
}) {
  const t = useT();
  const [installing, setInstalling] = useState(false);
  const nameOf = (app: AppId) => connections.find((c) => c.app === app)?.name ?? app;
  const missing = item.requires.filter((app) => connections.find((c) => c.app === app)?.state !== "ready");
  const fixLabel = (app: AppId) => {
    const state = connections.find((c) => c.app === app)?.state;
    const action = state === "disabled" ? t("common.turnOn") : state === "needs-attention" ? t("connections.reconnect") : t("connections.connect");
    return `${action} ${nameOf(app)}`;
  };

  const install = async () => {
    const wasAvailable = item.state === "available";
    setInstalling(true);
    const installed = await attempt(() => api.installPlugin(item.id), t("skills.addFailed", { name: item.name }));
    setInstalling(false);
    if (installed) {
      useApp.setState((s) => ({ plugins: s.plugins.map((p) => (p.id === installed.id ? installed : p)) }));
      if (wasAvailable) notifyPluginInstalled(item.id);
      if (installed.needsSetup && installed.hasSettings) onDetails();
    }
  };

  const Icon = item.kind === "plugin" ? Puzzle : categoryIconFor(categoryKeyOf(item));

  return (
    <Card className="px-4 py-3.5 transition-colors hover:border-line-strong sm:px-5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 sm:flex-nowrap">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-sunken text-ink-2" aria-hidden>
          <Icon className="size-4.5" strokeWidth={1.9} />
        </span>

        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-[0.9375rem] font-semibold text-ink">
              <button type="button" onClick={onDetails} className="rounded-md text-left underline-offset-4 hover:underline">
                {item.name}
              </button>
            </h3>
            {showCategory && <span className="text-xs text-ink-3">{item.category}</span>}
            {item.source === "user" && (
              <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[0.6875rem] font-medium text-accent">{t("skills.sourceUser")}</span>
            )}
            {item.requires.length > 0 && (
              <span className="inline-flex items-center gap-1 text-xs text-ink-3">
                {showCategory && <span aria-hidden>·</span>}
                {item.requires.map((app) => (
                  <span key={app} title={nameOf(app)} className="inline-flex">
                    <AppIcon app={app} size="xs" />
                    <span className="sr-only">{nameOf(app)}</span>
                  </span>
                ))}
              </span>
            )}
          </div>
          <p className="mt-1 line-clamp-2 text-[0.8125rem] leading-relaxed text-ink-2">{item.description}</p>
        </div>

        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onDetails}
            aria-label={t("skills.readMoreAria", { name: item.name })}
            className="inline-flex h-8 items-center gap-0.5 rounded-lg px-2 text-[0.8125rem] font-medium text-accent transition-colors hover:bg-hover"
          >
            {t("skills.readMore")}
            <ChevronRight className="size-3.5" aria-hidden />
          </button>

          {installing ? (
            <span className="inline-flex items-center gap-2 text-xs text-ink-2" role="status" aria-live="polite">
              <Spinner />
              {t("skills.adding")}
            </span>
          ) : item.state === "available" ? (
            <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={install} aria-label={t("skills.addAria", { name: item.name })}>
              {t("common.add")}
            </Button>
          ) : item.state === "ready" && item.needsSetup ? (
            <StatusPill tone="warn">{t("skills.needsSetup")}</StatusPill>
          ) : item.state === "ready" ? (
            <StatusPill tone="ok">{t("skills.ready")}</StatusPill>
          ) : (
            <StatusPill tone="warn">{t("skills.needsAttention")}</StatusPill>
          )}

          {(item.state === "ready" || item.state === "needs-attention") && !installing && (
            <Menu
              align="end"
              trigger={
                <IconButton label={t("skills.moreOptions", { name: item.name })} tip={false} size="sm">
                  <Ellipsis className="size-4" />
                </IconButton>
              }
            >
              <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={() => void attempt(() => api.removePlugin(item.id))}>
                {t("common.remove")}
              </MenuItem>
            </Menu>
          )}
        </div>
      </div>

      {item.state === "ready" && item.needsSetup && item.hasSettings && !installing && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-line pt-3 sm:pl-13">
          <p className="text-xs text-ink-2">{t("skills.setupBanner")}</p>
          <Button size="sm" variant="primary" onClick={onDetails}>
            {t("skills.setupAction")}
          </Button>
        </div>
      )}

      {item.state === "needs-attention" && !installing && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-line pt-3 sm:pl-13">
          <p className="text-xs text-ink-2">
            {missing.length ? t("skills.missingApps", { apps: missing.map(nameOf).join(", ") }) : t("skills.allReadyCheck")}
          </p>
          <div className="flex flex-wrap gap-2">
            {missing.map((app) => (
              <Button key={app} size="sm" variant="primary" onClick={() => useApp.getState().set({ connectApp: app })}>
                {fixLabel(app)}
              </Button>
            ))}
            <Button size="sm" icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={install}>
              {t("common.checkAgain")}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
