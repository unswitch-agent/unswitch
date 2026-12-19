import { Search, X } from "lucide-react";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { Button, EmptyState, Field, Notice, Page, Select, Spinner, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { FileList } from "./FileList";
import { FileSemanticStrip } from "./FileSemanticStrip";
import { useFileSearch } from "./useFileSearch";

export function FilesPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const projects = useApp((s) => s.projects);
  const artifacts = useApp((s) => s.artifacts);
  const memorySearch = useApp((s) => s.memorySearch);
  const [query, setQuery] = useState("");

  const requested = params.get("scope");
  const scope = requested === "general" || projects.some((p) => p.id === requested) ? requested : null;
  const scopedFiles = scope ? artifacts.filter((a) => (a.projectId ?? "general") === scope) : artifacts;

  const search = useFileSearch({ query, scope, artifacts: scopedFiles });
  const showStrip =
    artifacts.length > 0 ||
    search.searching ||
    memorySearch?.stage === "downloading" ||
    memorySearch?.stage === "starting" ||
    memorySearch?.stage === "error";

  const headerMeta = search.searching ? (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" role="status" aria-live="polite">
      <span>
        {search.loading && !search.hasResult
          ? t("files.searching")
          : search.mode === "semantic"
            ? t("files.searchShowingSemantic", { count: search.orderedArtifacts.length, total: search.totalSearched })
            : t("files.searchShowingKeyword", { count: search.orderedArtifacts.length, total: search.totalSearched })}
      </span>
      <button
        type="button"
        onClick={() => setQuery("")}
        className="font-medium text-accent underline-offset-4 hover:underline"
      >
        {t("files.clearSearch")}
      </button>
    </div>
  ) : null;

  const emptyState = search.searching ? (
    search.loading ? (
      <div className="flex items-center justify-center gap-2 py-12 text-sm text-ink-3" role="status">
        <Spinner className="size-4" />
        <span>{t("files.searching")}</span>
      </div>
    ) : (
      <EmptyState
        icon={<Search className="size-5" aria-hidden />}
        title={t("files.noMatchTitle")}
        action={<Button onClick={() => setQuery("")}>{t("files.clearSearch")}</Button>}
      >
        {t("files.noMatchBody")}
        {memorySearch && !memorySearch.downloaded && memorySearch.stage !== "ready" && (
          <span className="mt-1 block">{t("files.noMatchHintModel")}</span>
        )}
      </EmptyState>
    )
  ) : undefined;

  return (
    <Page title={t("nav.files")} description={t("files.description")}>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="relative min-w-0 flex-1 basis-56">
          {search.loading ? (
            <Spinner className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" />
          ) : (
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
          )}
          <TextInput
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                search.submitNow();
              }
            }}
            placeholder={t("files.searchPlaceholder")}
            aria-label={t("files.searchPlaceholder")}
            className="pr-9 pl-10"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("files.clearSearch")}
              className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
        <div className="w-full sm:w-52">
          <Field htmlFor="file-scope" label={t("files.location")}>
            <Select id="file-scope" value={scope ?? ""} onChange={(value) => setParams(value ? { scope: value } : {})}>
              <option value="">{t("files.all")}</option>
              <option value="general">{t("files.general")}</option>
              {projects.length > 0 && (
                <optgroup label={t("nav.projects")}>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>
        </div>
      </div>

      {showStrip && <FileSemanticStrip />}

      {search.error && (
        <Notice
          tone="bad"
          className="mb-4"
          action={
            <Button size="sm" variant="secondary" onClick={search.retry}>
              {t("common.tryAgain")}
            </Button>
          }
        >
          {t("files.searchError")}
        </Notice>
      )}

      <FileList
        artifacts={search.orderedArtifacts}
        showLocation={!scope}
        preserveOrder={search.searching}
        matchById={search.matchById}
        headerMeta={headerMeta}
        emptyState={emptyState}
      />
    </Page>
  );
}
