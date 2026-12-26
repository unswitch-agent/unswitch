// Writes one message: an answer, a forwarded one or a new one. Pressing Send is the permission for exactly this message.
import { Paperclip, Trash2 } from "lucide-react";
import { Suspense, useId, useRef, useState } from "react";
import { MAX_MAIL_TEXT, type OutgoingFile } from "@shared/page-changes";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, Checkbox, Field, Modal, Notice, Select, TextInput } from "@/design/ui";
import { ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { addressesIn, looksLikeAddress, type MailDraft, type MailFields } from "./mailDraft";
import { filesProblem, handOver, MailFiles, withFiles } from "./MailFiles";
import { type Words, written } from "./mailWords";
import { pageApi } from "./pageApi";
import type { ShownAccount } from "./pageAccounts";
import { type PageT, usePageT } from "./usePageT";

const MailWriter = lazyImport(() => import("./MailWriter"), m => m.MailWriter);

/** `original`: whether the files of a forwarded message go along. */
interface Fields extends MailFields { words?: Words; files: readonly File[]; from: number; original: boolean }
/** Text left behind, until it is sent, discarded or the window closes. */
const unsent = new Map<string, Fields>();

/** What a refusal means, for the person. */
const PROBLEMS = { 403: "change.notAllowed", 404: "change.gone", 409: "write.unsure", 413: "write.tooLarge", 422: "write.secret" } as const;
function problemOf(err: unknown, t: PageT): string {
  const status = err instanceof ApiError ? err.status : undefined;
  if (status === 0 && err instanceof Error) return err.message;
  const known = Object.entries(PROBLEMS).find(([code]) => Number(code) === status);
  return t(known?.[1] ?? "write.refused");
}

export function MailEditor({ draft, title, accounts: offered, onClose }: { draft: MailDraft; title: string; accounts: readonly ShownAccount[]; onClose: () => void }) {
  const app = useT(), t = usePageT();
  const field = useId();
  // Settled when it opens, so an account with a hiccup never changes who a message half written is from.
  const [accounts] = useState(offered);
  const [fields, setFields] = useState<Fields>(() => unsent.get(draft.key) ?? { to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, files: [], from: 0, original: true });
  const [opened] = useState(() => fields.words ?? draft.start);
  const [copies, setCopies] = useState(!!(fields.cc || fields.bcc));
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const { to, cc, bcc, subject, words, from, files, original } = fields;
  const account = draft.account ?? accounts[from]?.known;
  const change = (part: Partial<Fields>) => {
    // The editor can report twice before the page is drawn again.
    setFields(now => { const next = { ...now, ...part }; unsent.set(draft.key, next); return next; });
    setProblem(undefined);
  };
  const attach = (more: Iterable<File>) => { const chosen = [...more]; if (chosen.length && !busy) change({ files: withFiles(files, chosen) }); };
  const tooMuch = filesProblem(files, account?.app, t);
  const { text, html } = words ? written(words) : { text: "" };
  const ready = !!account && !!words && !!to.trim() && !tooMuch && !!(text.trim() || subject.trim() || files.length);
  const discard = () => { unsent.delete(draft.key); onClose(); };

  const send = async () => {
    if (!account || !ready || busy) return;
    const wrong = [to, cc, bcc].flatMap(addressesIn).find(address => !looksLikeAddress(address));
    if (wrong) return setProblem(t("write.badAddress", { address: wrong }));
    if (text.length > MAX_MAIL_TEXT) return setProblem(t("write.tooLarge"));
    setBusy(true);
    setProblem(undefined);
    let sending: OutgoingFile[];
    try { sending = await handOver(files); }
    catch (err) {
      // A file that was moved or deleted since it was chosen can't be read any more. That is not the account's doing.
      setProblem(err instanceof ApiError ? problemOf(err, t) : t("write.filesGone"));
      return setBusy(false);
    }
    try {
      const { missed } = await pageApi.sendMail({ account, to: to.trim(), cc: cc.trim(), bcc: bcc.trim(), subject: subject.trim(), text, ...(html ? { html } : {}), ...(sending.length ? { files: sending } : {}),
        ...(draft.answers ? { answers: draft.answers } : {}), ...(draft.original && original ? { forwards: draft.original.ref } : {}) });
      unsent.delete(draft.key);
      useApp.getState().toast(missed ? t("write.missed", { addresses: missed.join(", ") }) : t("write.sent"), missed ? "bad" : "ok");
      onClose();
    } catch (err) {
      setProblem(problemOf(err, t));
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
        <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void send()}>{t("write.send")}</Button>
      </>}>
      <div className="mail-write grid grid-cols-[minmax(0,1fr)] gap-4" data-dropping={dropping || undefined}
        onDragOver={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); setDropping(true); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
        onDrop={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); setDropping(false); attach(event.dataTransfer.files); }}>
        {problem && <Notice tone="warn"><span role="alert">{problem}</span></Notice>}
        {!draft.account && accounts.length > 1 && (
          <Field label={t("write.from")} htmlFor={`${field}-from`}>
            <Select id={`${field}-from`} value={String(from)} onChange={value => change({ from: Number(value) })}>{accounts.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</Select>
          </Field>
        )}
        {line("to", t("write.to"), t("write.addresses"))}
        {copies ? <>{line("cc", t("write.cc"))}{line("bcc", t("write.bcc"))}</> : <Button variant="ghost" size="sm" className="-mt-2 min-h-8 justify-self-start" onClick={() => setCopies(true)}>{t("write.addCopy")}</Button>}
        {line("subject", t("write.subject"))}
        <div>
          <span className="mb-1.5 block text-sm font-medium" aria-hidden>{t("write.text")}</span>
          <Suspense fallback={<div className="mail-words" />}>
            <MailWriter id={`${field}-text`} label={t("write.text")} start={opened} autoFocus={!!draft.to} onFiles={attach} onSend={() => void send()}
              onChange={(next, opening) => { if (opening) setFields(now => ({ ...now, words: next })); else change({ words: next }); }} />
          </Suspense>
        </div>
        <div className="flex min-w-0 flex-col items-start gap-2">
          {files.length > 0 && <MailFiles files={files} disabled={busy} onRemove={file => change({ files: files.filter(item => item !== file) })} />}
          {tooMuch && <p role="alert" className="text-sm text-bad">{tooMuch}</p>}
          <input ref={picker} type="file" multiple hidden onChange={event => { attach(event.target.files ?? []); event.target.value = ""; }} />
          <Button size="sm" disabled={busy} icon={<Paperclip className="size-4" aria-hidden />} onClick={() => picker.current?.click()}>{app("chat.attachFiles")}</Button>
        </div>
        {draft.original && <Checkbox checked={original} onChange={on => change({ original: on })}>{t("write.takeFiles", { count: draft.original.files })}</Checkbox>}
        {draft.filesStay && <p className="text-sm text-ink-2">{t("write.noFiles")}</p>}
      </div>
    </Modal>
  );
}
