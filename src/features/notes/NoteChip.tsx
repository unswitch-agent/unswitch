import { validNotePath } from "@shared/today-source";
import { FileText } from "lucide-react";
import { cn } from "@/design/ui";
import { useApp } from "@/lib/store";

export function NoteChip({
  path,
  className,
  onOpen,
}: {
  path: string;
  className?: string;
  onOpen?: () => void;
}) {
  const notesDisabled = useApp((s) => s.settings.notes?.provider === "notion");
  const active = useApp((s) => s.noteDrawerPath === path);
  if (notesDisabled || !validNotePath(path)) return null;

  return (
    <button
      type="button"
      onClick={() => {
        useApp.getState().openNoteDrawer(path);
        onOpen?.();
      }}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors",
        active
          ? "border-accent bg-accent-soft text-accent"
          : "border-line bg-sunken/70 text-ink-2 hover:border-accent/40 hover:bg-accent-soft/60 hover:text-accent",
        className,
      )}
    >
      <FileText className="size-3 shrink-0" aria-hidden />
      <bdi className="truncate">{path}</bdi>
    </button>
  );
}
