import { FolderPlus, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Button, EmptyState, Page } from "@/design/ui";
import { api } from "@/lib/api";
import { relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { ProjectFormModal } from "./ProjectModals";
import { ProjectMark } from "./shared";

export function ProjectsPage() {
  const t = useT();
  const locale = useLocale();
  const projects = useApp((s) => s.projects);
  const chats = useApp((s) => s.chats);
  const artifacts = useApp((s) => s.artifacts);
  const memories = useApp((s) => s.memories);
  const [creating, setCreating] = useState(false);

  const counts = useMemo(() => {
    const map = new Map<string, { chats: number; artifacts: number; memories: number }>();
    const entry = (id: string) => {
      let e = map.get(id);
      if (!e) {
        e = { chats: 0, artifacts: 0, memories: 0 };
        map.set(id, e);
      }
      return e;
    };
    for (const chat of chats) if (chat.projectId) entry(chat.projectId).chats++;
    for (const art of artifacts) if (art.projectId) entry(art.projectId).artifacts++;
    for (const memory of memories) if (memory.projectId) entry(memory.projectId).memories++;
    return map;
  }, [chats, artifacts, memories]);

  const sorted = useMemo(() => [...projects].sort((a, b) => b.updatedAt - a.updatedAt), [projects]);

  return (
    <Page
      title={t("projects.title")}
      description={t("projects.description")}
      actions={
        <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setCreating(true)}>
          {t("projects.new")}
        </Button>
      }
    >
      {sorted.length ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {sorted.map((project) => {
            const c = counts.get(project.id);
            const chatCount = c?.chats ?? 0;
            const artCount = c?.artifacts ?? 0;
            const memCount = c?.memories ?? 0;
            return (
              <li key={project.id}>
                <Link
                  to={`/projects/${project.id}`}
                  className="group flex h-full flex-col rounded-2xl border border-line bg-surface p-5 transition-[border-color,box-shadow] duration-150 hover:border-line-strong hover:shadow-float"
                >
                  <div className="flex items-center gap-3">
                    <ProjectMark tint={project.tint} />
                    <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{project.name}</h2>
                  </div>
                  <p className="mt-3 line-clamp-2 flex-1 text-sm text-ink-2">{project.description || t("projects.noDescription")}</p>
                  <p className="mt-4 text-[0.8125rem] text-ink-3">
                    {t(chatCount === 1 ? "projects.chatCountOne" : "projects.chatCountMany", { count: chatCount })} ·{" "}
                    {t(artCount === 1 ? "projects.artifactCountOne" : "projects.artifactCountMany", { count: artCount })} ·{" "}
                    {t(memCount === 1 ? "projects.memoryCountOne" : "projects.memoryCountMany", { count: memCount })}
                  </p>
                  <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("projects.updated", { when: relativeTimeMidSentence(project.updatedAt, locale) })}</p>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState
          icon={<FolderPlus className="size-5" aria-hidden />}
          title={t("projects.emptyTitle")}
          action={
            <Button variant="primary" icon={<Plus className="size-4" aria-hidden />} onClick={() => setCreating(true)}>
              {t("projects.new")}
            </Button>
          }
        >
          {t("projects.emptyBody")}
        </EmptyState>
      )}

      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
    </Page>
  );
}

function NewProjectModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <ProjectFormModal
      idPrefix="project"
      title={t("projects.new")}
      modalDescription={t("projects.modalDesc")}
      submitLabel={t("projects.createAction")}
      namePlaceholder={t("projects.namePlaceholder")}
      descriptionHint={t("projects.descriptionHint")}
      onClose={onClose}
      onSave={async (input) => {
        try {
          const project = await api.createProject(input);
          useApp.getState().upsertProject(project);
          navigate(`/projects/${project.id}`);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : t("projects.createFailed");
        }
      }}
    />
  );
}
