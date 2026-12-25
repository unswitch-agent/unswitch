import { BRAND } from "@shared/brand";
import { ALWAYS_BUDGET, type Memory } from "@shared/types";
import { Brain, Download, Info, Plus, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Button, Card, cn, EmptyState, Notice, SectionTitle, Segmented, SettingRow, Switch, TextInput } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { downloadFromApi } from "@/lib/api";
import { attempt, useApp } from "@/lib/store";
import { AddMemoryModal, alwaysUsed } from "./AddMemoryModal";
import { MeaningSearch } from "./MeaningSearch";
import { MemoryRow } from "./MemoryRow";
import { SuggestedMemoriesSection } from "./SuggestedMemoriesSection";

type ScopeFilter = "all" | "personal" | "project";

interface Group {
  key: string;
  title: string;
  hint: string;
  items: Memory[];
  meter?: string;
}

export function MemoryListTab() {
  const t = useT();
  const locale = useLocale();
  const memories = useApp((s) => s.memories);
  const suggestions = useApp((s) => s.memorySuggestions);
  const projects = useApp((s) => s.projects);
  const chats = useApp((s) => s.chats);
  const enabled = useApp((s) => s.settings.memoryEnabled);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [adding, setAdding] = useState(false);

  const chatIds = useMemo(() => new Set(chats.map((c) => c.id)), [chats]);

  const groups = useMemo<Group[]>(() => {
    const q = query.trim().toLowerCase();
    const visible = memories
      .filter((m) => scope === "all" || m.scope === scope)
      .filter((m) => !q || m.text.toLowerCase().includes(q) || m.sourceLabel.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(a.outdated)) - Number(Boolean(b.outdated)) || b.updatedAt - a.updatedAt);

    const out: Group[] = [];
    const always = visible.filter((m) => m.always && !m.outdated);
    const rest = visible.filter((m) => !(m.always && !m.outdated));
    if (always.length) {
      out.push({
        key: "always",
        title: t("memory.group.alwaysTitle"),
        hint: t("memory.group.alwaysHint"),
        items: always,
        meter: t("memory.group.alwaysMeter", {
          used: alwaysUsed(memories).toLocaleString(locale),
          total: ALWAYS_BUDGET.toLocaleString(locale),
        }),
      });
    }
    const personal = rest.filter((m) => m.scope === "personal");
    if (personal.length) {
      out.push({ key: "personal", title: t("memory.group.relevantTitle"), hint: t("memory.group.relevantHint"), items: personal });
    }
    for (const project of projects) {
      const items = rest.filter((m) => m.scope === "project" && m.projectId === project.id);
      if (items.length) out.push({ key: project.id, title: project.name, hint: t("memory.group.projectHint"), items });
    }
    const known = new Set(projects.map((p) => p.id));
    const orphans = rest.filter((m) => m.scope === "project" && (!m.projectId || !known.has(m.projectId)));
    if (orphans.length) {
      out.push({ key: "orphans", title: t("memory.group.otherProjectsTitle"), hint: t("memory.group.otherProjectsHint"), items: orphans });
    }
    return out;
  }, [memories, projects, query, scope, locale, t]);

  const filteredSuggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return suggestions
      .filter((s) => scope === "all" || s.scope === scope)
      .filter((s) => !q || s.text.toLowerCase().includes(q) || s.sourceLabel.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [suggestions, query, scope]);

  const filtering = Boolean(query.trim()) || scope !== "all";
  const searching = useApp((s) => s.memorySearch?.stage === "ready");

  const settings = (
    <Card className="mt-8 divide-y divide-line">
      <SettingRow title={t("memory.toggleTitle")} description={t("memory.toggleDesc")}>
        <Switch checked={enabled} onChange={(v) => void useApp.getState().patchSettings({ memoryEnabled: v })} label={t("memory.toggleTitle")} />
      </SettingRow>
      <MeaningSearch />
    </Card>
  );

  return (
    <div>
      {!enabled && (
        <Notice icon={<Info className="size-4" aria-hidden />} title={t("memory.offTitle")}>
          {t("memory.offBody")}
        </Notice>
      )}

      {(memories.length > 0 || suggestions.length > 0) && (
        <div className={cn("flex flex-wrap items-center gap-2.5", !enabled && "mt-6")}>
          <div className="relative min-w-0 flex-1 basis-56">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <TextInput
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("memory.searchPlaceholder")}
              aria-label={t("memory.searchPlaceholder")}
              className="pl-10"
            />
          </div>
          <Segmented<ScopeFilter>
            label={t("memory.scopeAria")}
            value={scope}
            onChange={setScope}
            options={[
              { value: "all", label: t("memory.scope.all") },
              { value: "personal", label: t("memory.scope.personal") },
              { value: "project", label: t("memory.scope.project") },
            ]}
          />
          <div className="flex items-center gap-2.5">
            <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setAdding(true)}>
              {t("common.add")}
            </Button>
            <Button onClick={() => void attempt(() => downloadFromApi("/memories/export", `${BRAND.id}-memory.json`))}>
              <Download className="size-4 text-ink-3" aria-hidden />
              {t("common.export")}
            </Button>
          </div>
        </div>
      )}

      <SuggestedMemoriesSection suggestions={filteredSuggestions} chats={chats} projects={projects} />

      {groups.length === 0 && filteredSuggestions.length === 0 ? (
        <div className="mt-8">
          {filtering && (memories.length > 0 || suggestions.length > 0) ? (
            <EmptyState
              icon={<Search className="size-5" aria-hidden />}
              title={t("memory.noMatchTitle")}
              action={
                <Button
                  onClick={() => {
                    setQuery("");
                    setScope("all");
                  }}
                >
                  {t("memory.showEverything")}
                </Button>
              }
            >
              {t("memory.noMatchBody")}
            </EmptyState>
          ) : (
            <EmptyState
              icon={<Brain className="size-5" aria-hidden />}
              title={t("memory.emptyTitle")}
              action={
                <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setAdding(true)}>
                  {t("memory.addAction")}
                </Button>
              }
            >
              {t("memory.emptyBody")}
            </EmptyState>
          )}
        </div>
      ) : (
        groups.map((group) => (
          <section key={group.key} className="mt-8" aria-label={group.title}>
            <SectionTitle hint={group.hint}>
              {group.title}
              <span className={cn("ml-2 inline-block font-normal text-ink-3", group.meter && "text-[0.9375rem] tracking-normal")}>{group.meter ?? group.items.length}</span>
            </SectionTitle>
            <Card className="divide-y divide-line">
              {group.items.map((memory) => (
                <MemoryRow key={memory.id} memory={memory} chatExists={Boolean(memory.sourceChatId && chatIds.has(memory.sourceChatId))} />
              ))}
            </Card>
          </section>
        ))
      )}

      {settings}

      <p className="mt-4 text-[0.875rem] leading-relaxed text-ink-3">
        {t("memory.footerExplain", { meaning: searching ? t("memory.footerMeaningSuffix") : "" })}
      </p>

      <AddMemoryModal open={adding} onOpenChange={setAdding} />
    </div>
  );
}
