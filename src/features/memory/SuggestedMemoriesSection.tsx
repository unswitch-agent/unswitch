import { validNotePath } from "@shared/today-source";
import type { Chat, MemoryScope, MemorySuggestion, Project } from "@shared/types";
import { Check, Folder, Globe, Infinity as InfinityIcon, Pencil, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { Link, useInRouterContext } from "react-router";
import { Button, Card, Checkbox, Field, SectionTitle, Select, StatusPill, TextArea } from "@/design/ui";
import { MEMORY_KIND_KEY } from "@/features/memory/MemoryRow";
import { NoteChip } from "@/features/notes/NoteChip";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

function SuggestionRow({
  suggestion,
  chatExists,
  projects,
  lockedProjectId,
}: {
  suggestion: MemorySuggestion;
  chatExists: boolean;
  projects: Project[];
  lockedProjectId?: string;
}) {
  const t = useT();
  const locale = useLocale();
  const inRouter = useInRouterContext();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(suggestion.text);
  const [scopeChoice, setScopeChoice] = useState<string>(
    suggestion.scope === "project" && suggestion.projectId ? suggestion.projectId : "personal",
  );
  const [always, setAlways] = useState(Boolean(suggestion.always));
  const [busy, setBusy] = useState(false);

  const project = suggestion.scope === "project" && suggestion.projectId
    ? projects.find((p) => p.id === suggestion.projectId)
    : undefined;

  const accept = async (overrides?: {
    text?: string;
    scope?: MemoryScope;
    projectId?: string | null;
    always?: boolean;
  }) => {
    setBusy(true);
    const saved = await attempt(() => api.acceptMemorySuggestion(suggestion.id, overrides));
    setBusy(false);
    if (saved) {
      useApp.setState((s) => ({
        memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestion.id),
        memories: s.memories.some((m) => m.id === saved.id) ? s.memories : [saved, ...s.memories],
      }));
      useApp.getState().toast(t("memory.savedToast"), "ok");
      setEditing(false);
    }
  };

  const dismiss = async () => {
    setBusy(true);
    const res = await attempt(() => api.dismissMemorySuggestion(suggestion.id));
    setBusy(false);
    if (res) {
      useApp.setState((s) => ({
        memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestion.id),
      }));
    }
  };

  if (editing) {
    const scopeOptions = lockedProjectId
      ? [
          { value: "personal", label: t("memory.suggestions.scopePersonalAll") },
          ...projects
            .filter((p) => p.id === lockedProjectId)
            .map((p) => ({ value: p.id, label: t("memory.addModal.projectPrefix", { name: p.name }) })),
        ]
      : [
          { value: "personal", label: t("memory.suggestions.scopePersonalAll") },
          ...projects.map((p) => ({ value: p.id, label: t("memory.addModal.projectPrefix", { name: p.name }) })),
        ];

    return (
      <div className="px-4 py-4 sm:px-5">
        <div className="space-y-3">
          <Field label={t("memory.addModal.textLabel")}>
            <TextArea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={3}
              aria-label={t("memory.row.editAria")}
            />
          </Field>
          {scopeOptions.length > 1 && (
            <Field label={t("memory.addModal.scopeLabel")}>
              <Select
                value={scopeChoice}
                onChange={setScopeChoice}
                aria-label={t("memory.addModal.scopeLabel")}
              >
                {scopeOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Checkbox checked={always} onChange={setAlways}>
            {t("memory.row.alwaysKeep")}
          </Checkbox>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              disabled={!draft.trim()}
              onClick={() => {
                const isPersonal = scopeChoice === "personal";
                void accept({
                  text: draft.trim(),
                  scope: isPersonal ? "personal" : "project",
                  projectId: isPersonal ? null : scopeChoice,
                  always,
                });
              }}
            >
              {t("common.save")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-[0.9375rem] leading-relaxed text-ink [overflow-wrap:anywhere]">{suggestion.text}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[0.875rem] text-ink-3">
            <StatusPill tone="accent" dot={false}>
              {t(MEMORY_KIND_KEY[suggestion.kind])}
            </StatusPill>
            <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2">
              {project ? <Folder className="size-3 shrink-0" aria-hidden /> : <Globe className="size-3 shrink-0" aria-hidden />}
              {project ? project.name : t("memory.suggestions.scopePersonal")}
            </span>
            {suggestion.always && (
              <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-2 py-0.5 text-xs font-medium text-ink-2">
                <InfinityIcon className="size-3 shrink-0 text-ink-3" aria-hidden />
                {t("memory.group.alwaysTitle")}
              </span>
            )}
            {suggestion.fromExternalContext && (
              <StatusPill tone="warn" dot={false}>
                {t("memory.suggestions.fromExternal")}
              </StatusPill>
            )}
            {suggestion.sourceNotePath && validNotePath(suggestion.sourceNotePath) && (
              <NoteChip path={suggestion.sourceNotePath} />
            )}
            {chatExists && suggestion.sourceChatId && inRouter ? (
              <Link to={`/chat/${suggestion.sourceChatId}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                {suggestion.sourceLabel}
              </Link>
            ) : (
              <span>{suggestion.sourceLabel}</span>
            )}
            <span aria-hidden>·</span>
            <time dateTime={new Date(suggestion.createdAt).toISOString()}>
              {shortDate(suggestion.createdAt, locale)}
            </time>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            variant="primary"
            size="sm"
            icon={<Check className="size-3.5" aria-hidden />}
            loading={busy}
            onClick={() => void accept()}
          >
            {t("common.save")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Pencil className="size-3.5" aria-hidden />}
            disabled={busy}
            onClick={() => {
              setDraft(suggestion.text);
              setScopeChoice(suggestion.scope === "project" && suggestion.projectId ? suggestion.projectId : "personal");
              setAlways(Boolean(suggestion.always));
              setEditing(true);
            }}
          >
            {t("common.edit")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<X className="size-3.5" aria-hidden />}
            disabled={busy}
            onClick={() => void dismiss()}
          >
            {t("memory.suggestions.dismiss")}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function SuggestedMemoriesSection({
  suggestions,
  chats,
  projects,
  lockedProjectId,
}: {
  suggestions: MemorySuggestion[];
  chats: Chat[];
  projects: Project[];
  lockedProjectId?: string;
}) {
  const t = useT();
  const [clearing, setClearing] = useState(false);

  if (!suggestions.length) return null;

  const chatIds = new Set(chats.map((c) => c.id));

  const dismissAll = async () => {
    // Exactly the ones on screen: a search or filter can hide others.
    const ids = new Set(suggestions.map((s) => s.id));
    setClearing(true);
    const res = await attempt(() => api.dismissMemorySuggestions([...ids]));
    setClearing(false);
    if (res) {
      useApp.setState((s) => ({
        memorySuggestions: s.memorySuggestions.filter((x) => !ids.has(x.id)),
      }));
    }
  };

  return (
    <section className="mt-6" aria-label={t("memory.suggestions.title")}>
      <SectionTitle
        hint={t("memory.suggestions.hint")}
        action={
          suggestions.length > 1 ? (
            <Button variant="ghost" size="sm" loading={clearing} onClick={() => void dismissAll()}>
              {t("memory.suggestions.dismissAll")}
            </Button>
          ) : undefined
        }
      >
        <span className="inline-flex items-center gap-1.5">
          <Sparkles className="size-4 text-accent" aria-hidden />
          {t("memory.suggestions.title")}
        </span>
        <span className="ml-2 font-normal text-ink-3 tabular-nums">{suggestions.length}</span>
      </SectionTitle>
      <Card className="divide-y divide-line border-accent/25 bg-accent-soft/20">
        {suggestions.map((suggestion) => (
          <SuggestionRow
            key={suggestion.id}
            suggestion={suggestion}
            chatExists={Boolean(suggestion.sourceChatId && chatIds.has(suggestion.sourceChatId))}
            projects={projects}
            lockedProjectId={lockedProjectId}
          />
        ))}
      </Card>
    </section>
  );
}
