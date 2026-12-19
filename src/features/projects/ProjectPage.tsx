import type { Project } from "@shared/types";
import { ArrowLeft, Ellipsis, Folder, FolderInput, Pencil, SquarePen, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { Button, buttonClass, EmptyState, IconButton, Menu, MenuItem, MenuSeparator, Page, TabPanel, Tabs } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { AddExistingChatsModal } from "./MoveChatModals";
import { DeleteProjectModal, RenameProjectModal } from "./ProjectModals";
import { ProjectMark } from "./shared";
import { ProjectFilesTab } from "@/features/files/ProjectFilesTab";
import { ChatsTab } from "./tabs/ChatsTab";
import { InstructionsTab } from "./tabs/InstructionsTab";
import { MemoryTab } from "./tabs/MemoryTab";

type Tab = "chats" | "artifacts" | "instructions" | "memory";
const TABS: Tab[] = ["chats", "artifacts", "instructions", "memory"];

export function ProjectPage() {
  const t = useT();
  const { projectId } = useParams();
  const projects = useApp((s) => s.projects);
  const project = projects.find((p) => p.id === projectId);

  if (!project) {
    return (
      <Page title={t("projects.notFoundTitle")}>
        <EmptyState
          icon={<Folder className="size-5" aria-hidden />}
          title={t("projects.notFoundEmpty")}
          action={
            <Link to="/projects" className={buttonClass()}>
              <ArrowLeft className="size-4" aria-hidden />
              {t("projects.backToProjects")}
            </Link>
          }
        >
          {t("projects.notFoundBody")}
        </EmptyState>
      </Page>
    );
  }
  return <ProjectView key={project.id} project={project} />;
}

function ProjectView({ project }: { project: Project }) {
  const t = useT();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requested = params.get("tab") as Tab | null;
  const tab: Tab = requested && TABS.includes(requested) ? requested : "chats";

  const allChats = useApp((s) => s.chats);
  const allMemories = useApp((s) => s.memories);
  const allSuggestions = useApp((s) => s.memorySuggestions);
  const allArtifacts = useApp((s) => s.artifacts);
  const chats = useMemo(
    () =>
      allChats
        .filter((c) => !c.todayRunId && c.projectId === project.id)
        .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt),
    [allChats, project.id],
  );
  const memories = useMemo(() => allMemories.filter((m) => m.projectId === project.id).sort((a, b) => b.updatedAt - a.updatedAt), [allMemories, project.id]);
  const suggestions = useMemo(() => allSuggestions.filter((s) => s.projectId === project.id).sort((a, b) => b.createdAt - a.createdAt), [allSuggestions, project.id]);
  const artifacts = useMemo(() => allArtifacts.filter((a) => a.projectId === project.id), [allArtifacts, project.id]);

  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingChats, setAddingChats] = useState(false);
  const newChat = () => navigate(`/?project=${project.id}`);

  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-5 pt-4 pb-20 sm:px-8 sm:pt-9">
        <Link to="/projects" className="-ml-2 inline-flex h-10 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden />
          {t("nav.projects")}
        </Link>

        <header className="mt-3 mb-7 flex flex-wrap items-end justify-between gap-4">
          <div className="flex min-w-0 flex-1 basis-64 items-start gap-3.5">
            <ProjectMark tint={project.tint} size="lg" className="mt-0.5" />
            <div className="min-w-0">
              <h1 className="font-display text-[1.875rem] leading-tight break-words text-ink sm:text-[2.125rem]">{project.name}</h1>
              {project.description && <p className="mt-1.5 max-w-xl text-[0.9375rem] text-ink-2">{project.description}</p>}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button variant="secondary" icon={<FolderInput className="size-4" aria-hidden />} onClick={() => setAddingChats(true)}>
              {t("projects.addExistingAction")}
            </Button>
            <Button variant="primary" icon={<SquarePen className="size-4" aria-hidden />} onClick={newChat}>
              {t("nav.newChat")}
            </Button>
            <Menu
              align="end"
              trigger={
                <IconButton label={t("projects.options")} tip={false} size="lg">
                  <Ellipsis className="size-5" />
                </IconButton>
              }
            >
              <MenuItem icon={<Pencil className="size-4" />} onSelect={() => setRenaming(true)}>
                {t("common.rename")}
              </MenuItem>
              <MenuSeparator />
              <MenuItem danger icon={<Trash2 className="size-4" />} onSelect={() => setDeleting(true)}>
                {t("projects.deleteProject")}
              </MenuItem>
            </Menu>
          </div>
        </header>

        <Tabs<Tab>
          label={t("projects.sectionsAria")}
          value={tab}
          onChange={(v) => setParams(v === "chats" ? {} : { tab: v }, { replace: true })}
          tabs={[
            { value: "chats", label: t("projects.tab.chats"), count: chats.length },
            { value: "artifacts", label: t("projects.tab.artifacts"), count: artifacts.length },
            { value: "instructions", label: t("projects.tab.instructions") },
            { value: "memory", label: t("projects.tab.memory"), count: memories.length + suggestions.length },
          ]}
        >
          <TabPanel value="chats">
            <ChatsTab chats={chats} onNewChat={newChat} onAddExisting={() => setAddingChats(true)} />
          </TabPanel>
          <TabPanel value="artifacts">
            <ProjectFilesTab projectId={project.id} artifacts={artifacts} />
          </TabPanel>
          <TabPanel value="instructions">
            <InstructionsTab project={project} />
          </TabPanel>
          <TabPanel value="memory">
            <MemoryTab memories={memories} suggestions={suggestions} project={project} />
          </TabPanel>
        </Tabs>
      </div>

      {addingChats && <AddExistingChatsModal project={project} onClose={() => setAddingChats(false)} />}
      {renaming && <RenameProjectModal project={project} onClose={() => setRenaming(false)} />}
      {deleting && <DeleteProjectModal project={project} chatCount={chats.length} onClose={() => setDeleting(false)} />}
    </div>
  );
}
