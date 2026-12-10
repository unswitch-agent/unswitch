import type { Project } from "@shared/types";
import { Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import { Button, Field, Modal, TextArea, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { saveProject } from "./shared";

export function ProjectFormModal({
  idPrefix,
  title,
  modalDescription,
  submitLabel,
  namePlaceholder,
  descriptionHint,
  initialName = "",
  initialDescription = "",
  onClose,
  onSave,
}: {
  idPrefix: string;
  title: string;
  modalDescription?: string;
  submitLabel: string;
  namePlaceholder?: string;
  descriptionHint: string;
  initialName?: string;
  initialDescription?: string;
  onClose: () => void;
  onSave: (input: { name: string; description: string }) => Promise<string | null | void>;
}) {
  const t = useT();
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const formId = `${idPrefix}-project`;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError(t("projects.nameRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    const errMsg = await onSave({ name: name.trim(), description: description.trim() });
    setBusy(false);
    if (errMsg) {
      setError(errMsg);
      return;
    }
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      size="sm"
      title={title}
      description={modalDescription}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <Field label={t("common.name")} htmlFor={`${idPrefix}-name`} error={error}>
          <TextInput
            id={`${idPrefix}-name`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={namePlaceholder}
            maxLength={60}
            autoFocus
            autoComplete="off"
          />
        </Field>
        <Field label={t("projects.descriptionLabel")} htmlFor={`${idPrefix}-description`} hint={descriptionHint}>
          <TextArea
            id={`${idPrefix}-description`}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={200}
            rows={2}
            className="min-h-20"
          />
        </Field>
      </form>
    </Modal>
  );
}

export function RenameProjectModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const t = useT();
  return (
    <ProjectFormModal
      idPrefix="rename"
      title={t("projects.renameTitle")}
      submitLabel={t("common.save")}
      descriptionHint={t("common.optional")}
      initialName={project.name}
      initialDescription={project.description}
      onClose={onClose}
      onSave={async (input) => {
        await saveProject(project.id, input);
        return null;
      }}
    />
  );
}

export function DeleteProjectModal({ project, chatCount, onClose }: { project: Project; chatCount: number; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    const done = await attempt(() => api.deleteProject(project.id), t("projects.deleteFailed"));
    if (!done) {
      setBusy(false);
      return;
    }
    navigate("/projects");
    useApp.getState().removeProject(project.id);
    useApp.getState().toast(t("projects.deletedToast", { name: project.name }));
  };

  const chatsNote =
    chatCount === 0
      ? t("projects.deleteChatsNone")
      : chatCount === 1
        ? t("projects.deleteChatsOne")
        : t("projects.deleteChatsMany", { count: chatCount });

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      size="sm"
      title={t("projects.deleteTitle", { name: project.name })}
      description={t("chatMenu.cannotUndo")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("projects.keepProject")}
          </Button>
          <Button variant="danger" icon={<Trash2 className="size-4" aria-hidden />} loading={busy} onClick={confirm}>
            {t("projects.deleteProject")}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2 marker:text-ink-3">
        <li>{chatsNote}</li>
        <li>{t("projects.deleteRemovedNote")}</li>
        <li>{t("projects.deleteSchedules")}</li>
      </ul>
    </Modal>
  );
}
