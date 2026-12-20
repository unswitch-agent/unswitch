import type { MemoryScope, MemorySuggestion } from "@shared/types";
import { Check, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { Button, cn, Segmented } from "@/design/ui";
import { NoteChip } from "@/features/notes/NoteChip";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

export interface SaveMemoryChipSuggestion {
  id: string;
  text: string;
  scope: MemoryScope;
  projectId?: string;
  sourceNotePath?: string;
}

/** Subtle one-click chip shown when a lasting preference or fact is spotted inside a note. */
export function SaveMemoryChip({
  suggestion,
  className,
}: {
  suggestion: SaveMemoryChipSuggestion | MemorySuggestion;
  className?: string;
}) {
  const t = useT();
  const projects = useApp((s) => s.projects);
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<MemoryScope>(suggestion.scope);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"saved" | "dismissed" | null>(null);

  if (done === "dismissed") return null;
  if (done === "saved") {
    return (
      <span className={cn("inline-flex items-center gap-1 rounded-full bg-ok-soft px-2.5 py-0.5 text-xs font-medium text-ok", className)}>
        <Check className="size-3 shrink-0" aria-hidden />
        {t("memory.savedChip")}
      </span>
    );
  }

  const project = suggestion.projectId ? projects.find((p) => p.id === suggestion.projectId) : undefined;
  const activeScope: MemoryScope = project ? scope : "personal";

  const saveSuggestion = async () => {
    setBusy(true);
    const saved = await attempt(() =>
      api.acceptMemorySuggestion(suggestion.id, {
        scope: activeScope,
        projectId: activeScope === "project" ? project?.id ?? null : null,
      }),
    );
    setBusy(false);
    if (saved) {
      useApp.setState((s) => ({
        memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestion.id),
        memories: s.memories.some((m) => m.id === saved.id) ? s.memories : [saved, ...s.memories],
      }));
      useApp.getState().toast(t("memory.savedToast"), "ok");
      setDone("saved");
    }
  };

  const dismissSuggestion = async () => {
    setBusy(true);
    const res = await attempt(() => api.dismissMemorySuggestion(suggestion.id));
    setBusy(false);
    if (res) {
      useApp.setState((s) => ({
        memorySuggestions: s.memorySuggestions.filter((x) => x.id !== suggestion.id),
      }));
      setDone("dismissed");
    }
  };

  return (
    <div className={cn("inline-flex max-w-full flex-col items-start gap-2", open && "w-full", className)}>
      <button
        type="button"
        aria-expanded={open}
        title={suggestion.text}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent-line bg-accent-soft/60 px-2.5 py-0.5 text-xs font-medium text-accent transition-colors hover:bg-accent-soft"
      >
        <Sparkles className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{t("memory.saveToMemoryPrompt")}</span>
      </button>

      {open && (
        <div className="w-full max-w-md rounded-xl border border-line bg-surface p-3 text-xs">
          <p className="text-sm leading-relaxed text-ink [overflow-wrap:anywhere]">{suggestion.text}</p>
          {suggestion.sourceNotePath && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <NoteChip path={suggestion.sourceNotePath} />
            </div>
          )}
          {project && (
            <div className="mt-2.5">
              <Segmented<MemoryScope>
                label={t("memory.addModal.scopeLabel")}
                value={activeScope}
                onChange={setScope}
                disabled={busy}
                options={[
                  { value: "personal", label: t("memory.suggestions.scopePersonal") },
                  { value: "project", label: project.name },
                ]}
              />
            </div>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="primary"
              icon={<Check className="size-3.5" aria-hidden />}
              loading={busy}
              onClick={() => void saveSuggestion()}
            >
              {t("common.save")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<X className="size-3.5" aria-hidden />}
              disabled={busy}
              onClick={() => void dismissSuggestion()}
            >
              {t("memory.suggestions.dismiss")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
