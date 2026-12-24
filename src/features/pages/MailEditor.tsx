// Writes one message: an answer, a forwarded one or a new one. Pressing Send is the permission for exactly this message.
import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { Button, Checkbox, Field, Modal, Notice, Select, TextArea, TextInput } from "@/design/ui";
import { ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { addressesIn, looksLikeAddress, type MailDraft, type MailFields } from "./mailDraft";
import { pageApi } from "./pageApi";
import type { ShownAccount } from "./pageAccounts";
import { usePageT } from "./usePageT";

/** Text left behind, until it is sent, discarded or the window closes. */
const unsent = new Map<string, MailFields & { from: number; files: boolean }>();

export function MailEditor({ draft, title, accounts, onClose }: { draft: MailDraft; title: string; accounts: readonly ShownAccount[]; onClose: () => void }) {
  const app = useT(), t = usePageT();
  const field = useId();
  const start = { to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, text: draft.text, from: 0, files: true };
  const [fields, setFields] = useState(() => unsent.get(draft.key) ?? start);
  const [copies, setCopies] = useState(!!(fields.cc || fields.bcc));
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { to, cc, bcc, subject, text, from, files } = fields;
  const account = draft.account ?? accounts[from]?.known;
  const change = (part: Partial<typeof fields>) => {
    const next = { ...fields, ...part };
    unsent.set(draft.key, next);
    setFields(next);
    setProblem(undefined);
  };
  const discard = () => { unsent.delete(draft.key); onClose(); };

  const send = async () => {
    if (!account || busy) return;
    const wrong = [to, cc, bcc].flatMap(addressesIn).find(address => !looksLikeAddress(address));
    if (wrong) return setProblem(t("write.badAddress", { address: wrong }));
    setBusy(true);
    setProblem(undefined);
    const { original } = draft;
    try {
      const { missed } = await pageApi.sendMail({ account, to: to.trim(), cc: cc.trim(), bcc: bcc.trim(), subject: subject.trim(), text, ...(draft.answers ? { answers: draft.answers } : {}), ...(original && files ? { forwards: original.ref } : {}) });
      unsent.delete(draft.key);
      useApp.getState().toast(missed ? t("write.missed", { addresses: missed.join(", ") }) : t("write.sent"), missed ? "bad" : "ok");
      onClose();
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setProblem(status === 0 && err instanceof Error ? err.message : t(status === 409 ? "write.unsure" : status === 403 ? "change.notAllowed" : status === 404 ? "change.gone" : "write.refused"));
      setBusy(false);
    }
  };

  const line = (name: "to" | "cc" | "bcc" | "subject", label: string, hint?: string) => (
    <Field label={label} htmlFor={`${field}-${name}`} hint={hint}>
      <TextInput id={`${field}-${name}`} type="text" inputMode={name === "subject" ? "text" : "email"} autoComplete="off" autoCapitalize={name === "subject" ? "sentences" : "none"} spellCheck={name === "subject"}
        aria-describedby={hint ? `${field}-${name}-desc` : undefined} maxLength={name === "subject" ? 900 : 8_000} autoFocus={name === "to" && !draft.to} value={fields[name]} onChange={event => change({ [name]: event.target.value })} />
    </Field>
  );
  return (
    <Modal open onOpenChange={open => { if (!open && !busy) onClose(); }} title={title} size="lg"
      footer={<>
        <Button variant="ghost" className="mr-auto" disabled={busy} icon={<Trash2 className="size-4" aria-hidden />} onClick={discard}>{t("write.discard")}</Button>
        <Button disabled={busy} onClick={onClose}>{app("common.close")}</Button>
        <Button variant="primary" loading={busy} disabled={!account || !to.trim() || !text.trim() && !subject.trim()} onClick={() => void send()}>{t("write.send")}</Button>
      </>}>
      <div className="grid gap-4">
        {problem && <Notice tone="warn"><span role="alert">{problem}</span></Notice>}
        {!draft.account && accounts.length > 1 && (
          <Field label={t("write.from")} htmlFor={`${field}-from`}>
            <Select id={`${field}-from`} value={String(from)} onChange={value => change({ from: Number(value) })}>{accounts.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</Select>
          </Field>
        )}
        {line("to", t("write.to"), t("write.addresses"))}
        {copies ? <>{line("cc", t("write.cc"))}{line("bcc", t("write.bcc"))}</> : <Button variant="ghost" size="sm" className="-mt-2 min-h-8 justify-self-start" onClick={() => setCopies(true)}>{t("write.addCopy")}</Button>}
        {line("subject", t("write.subject"))}
        <Field label={t("write.text")} htmlFor={`${field}-text`}>
          <TextArea id={`${field}-text`} className="min-h-64" autoFocus={!!draft.to} value={text} onChange={event => change({ text: event.target.value })}
            onFocus={event => { if (event.target.value === draft.text) event.target.setSelectionRange(0, 0); }} />
        </Field>
        {draft.original && <Checkbox checked={files} onChange={on => change({ files: on })}>{t("write.takeFiles", { count: draft.original.files })}</Checkbox>}
        {draft.filesStay && <p className="text-sm text-ink-2">{t("write.noFiles")}</p>}
      </div>
    </Modal>
  );
}
