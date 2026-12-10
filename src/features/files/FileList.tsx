import type { Artifact } from "@shared/types";
import { FileText, Trash2 } from "lucide-react";
import { useState } from "react";
import { ArtifactIcon, artifactLabel } from "@/design/icons";
import { Button, Card, EmptyState, IconButton, Modal } from "@/design/ui";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

export function FileList({ artifacts, showLocation = false }: { artifacts: Artifact[]; showLocation?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const projects = useApp(s => s.projects);
  const [selected, setSelected] = useState<Artifact | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function remove() {
    if (!selected || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.deleteArtifact(selected.id);
      useApp.setState(s => ({ artifacts: s.artifacts.filter(a => a.id !== selected.id),
        ...(s.artifactId === selected.id && { artifactId: null }) }));
      setSelected(null);
    } catch {
      setFailed(true);
    } finally { setBusy(false); }
  }

  return <>
    {artifacts.length ? <Card className="divide-y divide-line">
      {[...artifacts].sort((a, b) => b.createdAt - a.createdAt).map(a => {
        const source = a.file?.source === "upload" ? t("files.uploaded") : a.file?.source === "connector" ? t("files.received") : t("files.created");
        const location = showLocation && (projects.find(p => p.id === a.projectId)?.name ?? t("files.general"));
        return <div key={a.id} className="flex items-center gap-1 px-2 sm:px-3">
          <button type="button" onClick={() => useApp.getState().set({ artifactId: a.id })}
            className="flex min-h-16 min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-3 text-left hover:bg-hover">
            <ArtifactIcon kind={a.kind} />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              <span className="block text-[0.9375rem] font-medium text-ink">{a.title}</span>
              <span className="block text-[0.8125rem] text-ink-3">{[location, source, artifactLabel(a.kind, locale), shortDate(a.createdAt, locale)].filter(Boolean).join(" · ")}</span>
            </span>
          </button>
          <IconButton label={t("files.deleteNamed", { name: a.title })} onClick={() => { setFailed(false); setSelected(a); }}>
            <Trash2 className="size-4" aria-hidden />
          </IconButton>
        </div>;
      })}
    </Card> : <EmptyState icon={<FileText className="size-5" aria-hidden />} title={t("files.empty")}>{t("files.emptyHint")}</EmptyState>}
    {selected && <Modal open onOpenChange={open => { if (!open && !busy) setSelected(null); }}
      title={t("files.deleteTitle")} description={<span className="[overflow-wrap:anywhere]">{t("files.deleteBody", {
        name: selected.title, location: projects.find(p => p.id === selected.projectId)?.name ?? t("files.general"),
      })}</span>}
      footer={<>
        <Button variant="ghost" disabled={busy} onClick={() => setSelected(null)}>{t("common.cancel")}</Button>
        <Button variant="danger" loading={busy} onClick={() => void remove()}>{t("common.delete")}</Button>
      </>}>
      {failed ? <p role="alert" className="text-sm text-bad">{t("files.deleteError")}</p> : undefined}
    </Modal>}
  </>;
}
