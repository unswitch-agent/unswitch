// What a window shows while files from the file manager arrive, and what was left out of them.
import { Button, Modal, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { type Left, useHanded } from "./handed";

const WHY = {
  private: "files.why.private", missing: "files.why.missing", large: "files.why.large", many: "files.why.many", folder: "files.why.folder",
  kind: "files.why.kind", declined: "files.why.declined", failed: "files.why.failed", online: "files.why.online",
  long: "files.why.long",
} as const satisfies Record<Left["why"], string>;

export function HandedFiles({ id }: { id: string }) {
  const t = useT();
  const { step, close, goOn } = useHanded(id);
  if (!step) return null;
  const onOpenChange = (open: boolean) => { if (!open) close(); };
  if (step.kind === "left") return (
    <Modal open onOpenChange={onOpenChange} size="sm" title={t(step.some ? "files.handed.left" : "files.handed.none")}
      footer={step.some
        ? <><Button variant="ghost" onClick={close}>{t("common.cancel")}</Button><Button variant="primary" onClick={goOn}>{t(step.skill ? "files.handed.start" : "files.handed.goOn")}</Button></>
        : <Button variant="primary" onClick={close}>{t("common.close")}</Button>}>
      <ul className="divide-y divide-line">
        {step.left.map(({ name, why }, at) => (
          <li key={at} className="py-2.5">
            <p className="text-[0.9375rem] [overflow-wrap:anywhere]">{name}</p>
            <p className="mt-0.5 text-[0.875rem] text-ink-2">{t(WHY[why])}</p>
          </li>
        ))}
        {step.more > 0 && <li className="py-2.5 text-[0.875rem] text-ink-2">{t("files.handed.more", { count: step.more })}</li>}
      </ul>
    </Modal>
  );
  if (step.kind === "folder") return <Modal open onOpenChange={onOpenChange} size="sm" title={t("files.handed.share", { name: step.folder.name })} description={t("files.handed.answer")} />;
  const { slow } = step;
  return (
    <Modal open onOpenChange={onOpenChange} size="sm" title={t("files.handed.getting")}
      description={<span className="flex items-center gap-2.5"><Spinner />{t("files.handed.count", { done: step.done, count: step.of })}</span>}
      footer={slow && <Button variant="secondary" onClick={slow.leave}>{t("files.handed.leave")}</Button>}>
      {slow && (
        <div role="status">
          <p className="text-[0.9375rem] [overflow-wrap:anywhere]">{slow.name}</p>
          <p className="mt-0.5 text-[0.875rem] text-ink-2">{t("files.handed.slow")}</p>
        </div>
      )}
    </Modal>
  );
}
