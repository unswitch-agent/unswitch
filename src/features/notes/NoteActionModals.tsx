import { Button, Field, Modal, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { NoteTreeNode } from "@shared/types";

interface NoteFormModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  submitLabel: string;
  fieldLabel: string;
  fieldId: string;
  fieldHint?: string;
  fieldError?: string;
  placeholder?: string;
  inputClassName?: string;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}

function NoteFormModal({
  open,
  onClose,
  title,
  description,
  submitLabel,
  fieldLabel,
  fieldId,
  fieldHint,
  fieldError,
  placeholder,
  inputClassName,
  value,
  busy,
  onChange,
  onSubmit,
}: NoteFormModalProps) {
  const t = useT();
  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" loading={busy} disabled={!value.trim()} onClick={onSubmit}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <Field label={fieldLabel} htmlFor={fieldId} hint={fieldHint} error={fieldError}>
          <TextInput
            id={fieldId}
            autoFocus
            aria-invalid={!!fieldError || undefined}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className={inputClassName}
          />
        </Field>
      </form>
    </Modal>
  );
}

interface NoteActionModalsProps {
  createNoteModal: { folder: string } | null;
  onCloseCreateNote: () => void;
  onSubmitCreateNote: () => void;
  createFolderModal: { folder: string } | null;
  onCloseCreateFolder: () => void;
  onSubmitCreateFolder: () => void;
  renameTarget: NoteTreeNode | null;
  onCloseRename: () => void;
  onSubmitRename: () => void;
  deleteTarget: NoteTreeNode | null;
  deleteTargetName: string;
  onCloseDelete: () => void;
  onSubmitDelete: () => void;
  /** The note was not made, because this name is taken. */
  nameTaken: boolean;
  draftInput: string;
  onDraftInputChange: (value: string) => void;
  modalBusy: boolean;
}

export function NoteActionModals({
  createNoteModal,
  onCloseCreateNote,
  onSubmitCreateNote,
  createFolderModal,
  onCloseCreateFolder,
  onSubmitCreateFolder,
  renameTarget,
  onCloseRename,
  onSubmitRename,
  deleteTarget,
  deleteTargetName,
  onCloseDelete,
  onSubmitDelete,
  nameTaken,
  draftInput,
  onDraftInputChange,
  modalBusy,
}: NoteActionModalsProps) {
  const t = useT();

  return (
    <>
      <NoteFormModal
        open={createNoteModal !== null}
        onClose={onCloseCreateNote}
        title={t("notes.newNoteTitle")}
        description={
          createNoteModal?.folder
            ? t("notes.newNoteInDesc", { folder: createNoteModal.folder })
            : t("notes.newNoteDesc")
        }
        submitLabel={t("common.create")}
        fieldLabel={t("notes.noteNameLabel")}
        fieldId="new-note-name"
        fieldHint={t("notes.noteNameHint")}
        fieldError={nameTaken ? t("notes.nameTaken") : undefined}
        placeholder={t("notes.noteNamePlaceholder")}
        value={draftInput}
        busy={modalBusy}
        onChange={onDraftInputChange}
        onSubmit={onSubmitCreateNote}
      />

      <NoteFormModal
        open={createFolderModal !== null}
        onClose={onCloseCreateFolder}
        title={t("notes.newFolderTitle")}
        description={
          createFolderModal?.folder
            ? t("notes.newFolderInDesc", { folder: createFolderModal.folder })
            : t("notes.newFolderDesc")
        }
        submitLabel={t("common.create")}
        fieldLabel={t("notes.folderNameLabel")}
        fieldId="new-folder-name"
        fieldHint={t("notes.folderNameHint")}
        placeholder={t("notes.folderNamePlaceholder")}
        value={draftInput}
        busy={modalBusy}
        onChange={onDraftInputChange}
        onSubmit={onSubmitCreateFolder}
      />

      <NoteFormModal
        open={renameTarget !== null}
        onClose={onCloseRename}
        title={t("notes.renameTitle")}
        description={t("notes.renameDesc")}
        submitLabel={t("common.save")}
        fieldLabel={t("notes.pathLabel")}
        fieldId="rename-note-path"
        inputClassName="font-mono text-sm"
        value={draftInput}
        busy={modalBusy}
        onChange={onDraftInputChange}
        onSubmit={onSubmitRename}
      />

      <Modal
        open={deleteTarget !== null}
        onOpenChange={(o) => !o && onCloseDelete()}
        title={t("notes.deleteTitle", { name: deleteTargetName })}
        description={deleteTarget?.kind === "folder" ? t("notes.deleteFolderDesc") : t("notes.deleteNoteDesc")}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={onCloseDelete}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={modalBusy} onClick={onSubmitDelete}>
              {t("common.delete")}
            </Button>
          </>
        }
      />
    </>
  );
}
