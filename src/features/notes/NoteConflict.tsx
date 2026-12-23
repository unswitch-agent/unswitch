import { Button, Notice } from "@/design/ui";
import { useT } from "@/lib/i18n";

/** Shown over an editor when the note changed somewhere else. Nothing is saved until the person chooses. */
export function NoteConflict({ gone, onResolve }: { gone: boolean; onResolve: (keep: "mine" | "theirs") => void }) {
  const t = useT();
  return (
    <div role="alert" className="shrink-0 border-b border-line px-3 py-2">
      <Notice tone="warn">
        <p>{t(gone ? "notes.conflict.gone" : "notes.conflict.changed")}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" className="min-h-11" variant="primary" onClick={() => onResolve("mine")}>{t("notes.conflict.mine")}</Button>
          <Button size="sm" className="min-h-11" onClick={() => onResolve("theirs")}>{t(gone ? "notes.conflict.discard" : "notes.conflict.theirs")}</Button>
        </div>
      </Notice>
    </div>
  );
}
