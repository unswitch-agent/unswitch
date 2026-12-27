import { MAX_DOCK_NAME, type DockSummary } from "@shared/docks";
import { useId, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Button, Checkbox, Field, Modal, Select, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

export function RenameDock({ dock, onClose }: { dock: DockSummary; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState(dock.name);
  const [busy, setBusy] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    const saved = await attempt(() => api.changeDock(dock.id, { changes: [{ op: "rename", name }] }));
    setBusy(false);
    if (saved) onClose();
  };
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} size="sm" title={t("canvas.rename")} footer={<>
      <Button className="min-h-11" onClick={onClose}>{t("common.cancel")}</Button>
      <Button className="min-h-11" variant="primary" type="submit" form={id} disabled={!name.trim() || busy}>{t("common.save")}</Button>
    </>}>
      <form id={id} onSubmit={event => void save(event)}>
        <Field htmlFor={`${id}-name`} label={t("common.name")}><TextInput id={`${id}-name`} autoFocus value={name} maxLength={MAX_DOCK_NAME} onChange={e => setName(e.target.value)} /></Field>
      </form>
    </Modal>
  );
}

export function CopyDock({ dock, onClose }: { dock: DockSummary; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const navigate = useNavigate();
  const projects = useApp(s => s.projects);
  const [name, setName] = useState(t("canvas.copy.name", { name: dock.name }).slice(0, MAX_DOCK_NAME));
  const [projectId, setProjectId] = useState(dock.projectId ?? "");
  const [links, setLinks] = useState(false);
  const [busy, setBusy] = useState(false);
  const elsewhere = projectId !== (dock.projectId ?? "");
  const copy = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    const made = await attempt(() => api.copyDock(dock.id, { name, keepLinks: links && !elsewhere, projectId: projectId || null }));
    setBusy(false);
    if (!made) return;
    onClose();
    navigate(`/canvas/${made.id}`);
  };
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} size="sm" title={t("canvas.copy.title")} description={t("canvas.copy.body")} footer={<>
      <Button className="min-h-11" onClick={onClose}>{t("common.cancel")}</Button>
      <Button className="min-h-11" variant="primary" type="submit" form={id} disabled={!name.trim() || busy}>{t("canvas.copy.submit")}</Button>
    </>}>
      <form id={id} className="space-y-4" onSubmit={event => void copy(event)}>
        <Field htmlFor={`${id}-name`} label={t("common.name")}><TextInput id={`${id}-name`} autoFocus value={name} maxLength={MAX_DOCK_NAME} onChange={e => setName(e.target.value)} /></Field>
        {projects.length > 0 && (
          <Field htmlFor={`${id}-place`} label={t("canvas.place")}>
            <Select id={`${id}-place`} value={projectId} onChange={setProjectId}>
              <option value="">{t("canvas.personal")}</option>
              {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </Select>
          </Field>
        )}
        <div>
          <Checkbox checked={links && !elsewhere} disabled={elsewhere} onChange={setLinks}>{t("canvas.copy.links")}</Checkbox>
          <p className="mt-1 text-xs text-ink-3">{t(elsewhere ? "canvas.copy.noLinks" : "canvas.copy.linksHint")}</p>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteDock({ dock, onClose, onDeleted }: { dock: DockSummary; onClose: () => void; onDeleted?: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    const done = await attempt(() => api.deleteDock(dock.id));
    setBusy(false);
    if (!done) return;
    useApp.getState().removeDockDraft(dock.id);
    onClose();
    onDeleted?.();
  };
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} size="sm" title={t("canvas.delete.title", { name: dock.name })} description={t("canvas.delete.body")} footer={<>
      <Button className="min-h-11" onClick={onClose}>{t("common.keepIt")}</Button>
      <Button className="min-h-11" variant="danger" disabled={busy} onClick={() => void remove()}>{t("common.delete")}</Button>
    </>} />
  );
}
