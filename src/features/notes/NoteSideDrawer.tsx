import { lazy, Suspense } from "react";
import { ArrowUpRight, FileText, Pencil, X } from "lucide-react";
import { Link, useInRouterContext } from "react-router";
import { Button, buttonClass, IconButton, Notice, Spinner } from "@/design/ui";
import { Markdown } from "@/features/chat/Markdown";
import { useT } from "@/lib/i18n";
import { NoteConflict } from "./NoteConflict";
import { useNoteDrawer } from "./useNoteDrawer";

const RichNoteEditor = lazy(() =>
  import("./RichNoteEditor").then((m) => ({ default: m.RichNoteEditor })),
);

function noteTitleFromPath(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.md$/i, "");
}

/** Quick side drawer to preview or lightly edit a referenced Markdown note without leaving the current screen. */
export function NoteSideDrawer() {
  const t = useT();
  const inRouter = useInRouterContext();
  const drawer = useNoteDrawer();

  if (!drawer.path) return null;
  const { path } = drawer;
  const title = noteTitleFromPath(path);
  const notesHref = `/notes?path=${encodeURIComponent(path)}`;
  const saveLabel =
    drawer.save === "saving"
      ? t("notes.saving")
      : drawer.save === "saved"
        ? t("common.saved")
        : t("notes.unsaved");

  return (
    <>
      <button
        type="button"
        aria-hidden
        tabIndex={-1}
        onClick={drawer.close}
        className="fixed inset-0 z-20 animate-fade bg-scrim lg:hidden"
      />
      <aside
        aria-label={t("notes.drawer.title")}
        className="safe-t safe-b fixed inset-y-0 right-0 z-30 flex w-full animate-fade flex-col bg-surface sm:w-[27rem] sm:border-l sm:border-line sm:shadow-overlay lg:static lg:z-auto lg:w-[27rem] lg:shrink-0 lg:pt-0 lg:pb-0 lg:shadow-none xl:w-[32rem]"
      >
        <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line pr-2 pl-4">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent" aria-hidden>
            <FileText className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[0.9375rem] font-medium text-ink">
              <bdi>{title}</bdi>
            </h2>
            <p className="truncate text-xs text-ink-3">
              <bdi>{path}</bdi>
              {drawer.editing && <> · {saveLabel}</>}
            </p>
          </div>
          {!drawer.isNotion && drawer.status === "ready" && (
            <Button
              size="sm"
              variant={drawer.editing ? "soft" : "ghost"}
              icon={!drawer.editing ? <Pencil className="size-3.5" aria-hidden /> : undefined}
              onClick={drawer.toggleEdit}
            >
              {drawer.editing ? t("notes.drawer.done") : t("notes.drawer.edit")}
            </Button>
          )}
          <IconButton label={t("notes.drawer.close")} size="sm" onClick={drawer.close}>
            <X className="size-4.5" />
          </IconButton>
        </header>

        {drawer.save === "conflict" && <NoteConflict gone={drawer.gone} onResolve={drawer.resolve} />}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          {drawer.isNotion ? (
            <Notice>{t("notes.drawer.notionNotice")}</Notice>
          ) : drawer.status === "loading" ? (
            <div className="flex items-center gap-2 text-sm text-ink-3">
              <Spinner />
              {t("common.loading")}
            </div>
          ) : drawer.status === "failed" ? (
            <Notice
              tone="bad"
              action={
                <Button size="sm" onClick={drawer.reload}>
                  {t("common.tryAgain")}
                </Button>
              }
            >
              {t("notes.drawer.loadError")}
            </Notice>
          ) : drawer.editing ? (
            <Suspense
              fallback={
                <div className="flex items-center gap-2 text-sm text-ink-3">
                  <Spinner />
                  {t("common.loading")}
                </div>
              }
            >
              <RichNoteEditor
                noteKey={path}
                value={drawer.content}
                externalRevision={drawer.revision}
                placeholder={t("notes.editorPlaceholder")}
                ariaLabel={title}
                onChange={drawer.edit}
                onSaveNow={() => void drawer.saveNow()}
                onBlurSave={() => void drawer.saveNow()}
              />
            </Suspense>
          ) : (
            <Markdown text={drawer.content} className="prose-chat text-sm leading-relaxed" />
          )}
        </div>

        {!drawer.isNotion && (
          <footer className="flex shrink-0 items-center justify-end border-t border-line px-4 py-2.5">
            {inRouter ? (
              <Link to={notesHref} onClick={drawer.close} className={buttonClass({ size: "sm", variant: "ghost" })}>
                {t("notes.drawer.openInNotes")}
                <ArrowUpRight className="size-3.5" aria-hidden />
              </Link>
            ) : (
              <a href={notesHref} onClick={drawer.close} className={buttonClass({ size: "sm", variant: "ghost" })}>
                {t("notes.drawer.openInNotes")}
                <ArrowUpRight className="size-3.5" aria-hidden />
              </a>
            )}
          </footer>
        )}
      </aside>
    </>
  );
}
