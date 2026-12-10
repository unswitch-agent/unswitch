import type { Memory, MemorySuggestion, Project } from "@shared/types";
import { Brain, ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { Card, EmptyState } from "@/design/ui";
import { MemoryRow } from "@/features/memory/MemoryRow";
import { SuggestedMemoriesSection } from "@/features/memory/SuggestedMemoriesSection";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

export function MemoryTab({
  memories,
  suggestions = [],
  project,
}: {
  memories: Memory[];
  suggestions?: MemorySuggestion[];
  project?: Project;
}) {
  const t = useT();
  const chats = useApp((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const chatIds = useMemo(() => new Set(chats.map((c) => c.id)), [chats]);

  return (
    <div className="space-y-4">
      <SuggestedMemoriesSection
        suggestions={suggestions}
        chats={chats}
        projects={projects}
        lockedProjectId={project?.id}
      />

      {memories.length ? (
        <>
          <p className="text-sm text-ink-2">{t("projects.memoryIntro")}</p>
          <Card className="divide-y divide-line">
            {memories.map((memory) => (
              <MemoryRow key={memory.id} memory={memory} chatExists={Boolean(memory.sourceChatId && chatIds.has(memory.sourceChatId))} />
            ))}
          </Card>
        </>
      ) : suggestions.length === 0 ? (
        <EmptyState icon={<Brain className="size-5" aria-hidden />} title={t("projects.memoryEmptyTitle")}>
          {t("projects.memoryEmptyBody")}
        </EmptyState>
      ) : null}
      <Link to="/memory" className="inline-flex h-10 items-center gap-1.5 text-sm font-medium text-accent hover:underline hover:underline-offset-2">
        {t("projects.seeAllMemory")}
        <ChevronRight className="size-4" aria-hidden />
      </Link>
    </div>
  );
}
