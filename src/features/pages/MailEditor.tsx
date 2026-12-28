// Writes one message: an answer, a forwarded one or a new one. Pressing Send is the permission for exactly this message.
import { Paperclip, Trash2 } from "lucide-react";
import { Suspense, useId, useRef, useState } from "react";
import { canKeepDraft, canRetry, type SendFailure, sendReasonKey, sendStatusKey, surelyUnsent } from "@shared/mail-send";
import { keepsDrafts, MAX_MAIL_TEXT, type OutgoingMail } from "@shared/page-changes";
import { type PageAccount, samePageAccount } from "@shared/pages";
import type { DraftWords } from "@shared/screen";
import { lazyImport } from "@/design/ErrorBoundary";
import { Button, Checkbox, Field, Modal, Notice, Select, TextInput } from "@/design/ui";
import { askPerson, dropQuestion, useFormQuestion } from "@/features/screen/confirm";
import { ApiError } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { type Outcome, useScreenPart } from "@/lib/screenParts";
import { registerLogoutCleanup, sameSession, useApp } from "@/lib/store";
import { addressesIn, badAddress, type MailDraft, type MailFields } from "./mailDraft";
import { filesProblem, handOver, MailFiles, withFiles } from "./MailFiles";
import { type Words, written } from "./mailWords";
import type { Pen } from "./pen";
import { pageApi } from "./pageApi";
import { addressesOf } from "./people";
import type { ShownAccount } from "./pageAccounts";
import { type PageT, usePageT } from "./usePageT";

const MailWriter = lazyImport(() => import("./MailWriter"), m => m.MailWriter);

/** `from`: the account a new message is written from. `original`: whether the files of a forwarded message go along. */
interface Fields extends MailFields { words?: Words; files: readonly File[]; from?: PageAccount; original: boolean }
/** Text left behind, until it is sent, discarded, or the window closes or locks. */
const unsent = new Map<string, Fields>();
registerLogoutCleanup(() => unsent.clear());

/** What kind of message a draft is, by its key. See mailDraft.ts. */
const KINDS = { new: "mail", one: "reply", all: "reply_all", forward: "forward" } as const;
const kindOf = (key: string) => Object.entries(KINDS).find(([start]) => key.split(" ")[0] === start)?.[1];

/** What a refusal means, for the person. */
const PROBLEMS = { 403: "change.notAllowed", 404: "change.gone", 409: "write.unsure", 413: "write.tooLarge", 422: "write.secret" } as const;
function problemOf(err: unknown, t: PageT, draft = false): string {
  const status = err instanceof ApiError ? err.status : undefined;
  if (status === 0 && err instanceof Error) return err.message;
  if (draft && (status === 400 || status === 409)) return t("write.draftUnsure");
  const known = Object.entries(PROBLEMS).find(([code]) => Number(code) === status);
  return t(known?.[1] ?? "write.refused");
}

/** What went wrong is said at the top, and the buttons are at the bottom. */
const reveal = (notice: Element | null) => notice?.scrollIntoView?.({ block: "nearest" });

export function MailEditor({ draft, title, say, accounts: offered, onClose }: { draft: MailDraft; title: string; /** What the person asked for aloud. It goes over what was left behind. */ say?: DraftWords; accounts: readonly ShownAccount[]; onClose: () => void }) {
  const app = useT(), t = usePageT();
  const field = useId();
  // Settled when it opens, so an account with a hiccup never changes who a message half written is from.
  const [accounts] = useState(offered);
  const [fields, setFields] = useState<Fields>(() => ({ ...unsent.get(draft.key) ?? { to: draft.to, cc: draft.cc, bcc: draft.bcc, subject: draft.subject, files: [], from: accounts[0]?.known, original: true }, ...(say?.to ? { to: say.to } : {}), ...(say?.subject ? { subject: say.subject } : {}) }));
  const [opened] = useState(() => fields.words ?? draft.start);
  const [copies, setCopies] = useState(!!(fields.cc || fields.bcc));
  const [problem, setProblem] = useState<string>();
  /** Why the last try did not go out. It goes away once the message is changed. */
  const [failed, setFailed] = useState<SendFailure>();
  const [busy, setBusy] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const { to, cc, bcc, subject, words, from, files, original } = fields;
  // Another account never takes the place of the one a draft was written from. The person chooses again.
  const sender = from && accounts.findIndex(({ known }) => samePageAccount(known, from));
  const account = draft.account ?? (sender === undefined ? undefined : accounts[sender]?.known);
  /** The editor can report twice before the page is drawn again. */
  const newest = useRef(fields);
  const put = (part: Partial<Fields>) => { newest.current = { ...newest.current, ...part }; setFields(newest.current); };
  /** From Send until the answer. What was sent is then all that was written. */
  const locked = useRef(false);
  const lock = (on: boolean) => { locked.current = on; setBusy(on); };
  const change = (part: Partial<Fields>) => {
    if (locked.current) return;
    // A question that is open was about the message as it was before.
    dropQuestion();
    put(part);
    unsent.set(draft.key, newest.current);
    setProblem(undefined);
    setFailed(undefined);
  };
  const attach = (more: Iterable<File>) => { const chosen = [...more]; if (chosen.length) change({ files: withFiles(files, chosen) }); };
  const tooMuch = filesProblem(files, account?.app, t);
  const { text, html } = words ? written(words) : { text: "" };
  const ready = !!account && !!words && addressesIn(to).length > 0 && !tooMuch && !!(text.trim() || subject.trim() || files.length);
  const discard = () => { unsent.delete(draft.key); onClose(); };

  /** Why it can't go yet. */
  const notYet = () => {
    for (const [label, line] of [["write.to", to], ["write.cc", cc], ["write.bcc", bcc]] as const) {
      const wrong = badAddress(line);
      if (wrong !== undefined) return t("write.badAddress", { field: t(label), address: wrong.length > 80 ? `${wrong.slice(0, 80)}…` : wrong });
    }
    return text.length > MAX_MAIL_TEXT ? t("write.tooLarge") : undefined;
  };
  /** Hands this message with its files to `work`, and says what became of it. */
  const handIn = async (work: (mail: OutgoingMail, here: () => boolean) => Promise<string | undefined>, asDraft = false): Promise<string | undefined> => {
    if (!account || !ready || locked.current) return;
    const why = notYet();
    if (why) { setProblem(why); return why; }
    lock(true);
    setProblem(undefined);
    const here = sameSession();
    const stop = (words: string) => { setProblem(words); lock(false); return words; };
    let sending: OutgoingMail["files"];
    // A file that was moved or deleted since it was chosen can't be read any more. That is not the account's doing.
    try { sending = await handOver(files); } catch (err) { return stop(err instanceof ApiError ? problemOf(err, t) : t("write.filesGone")); }
    if (!here()) return;
    try {
      return await work({ account, to: to.trim(), cc: cc.trim(), bcc: bcc.trim(), subject: subject.trim(), text, ...(html ? { html } : {}), ...(sending.length ? { files: sending } : {}),
        ...(draft.answers ? { answers: draft.answers } : {}), ...(draft.original && original ? { forwards: draft.original.ref } : {}) }, here);
    } catch (err) { return stop(problemOf(err, t, asDraft)); }
  };
  const finish = (words: string, tone: "ok" | "bad" = "ok") => { unsent.delete(draft.key); useApp.getState().toast(words, tone); onClose(); };
  const send = () => handIn(async (mail, here) => {
    setFailed(undefined);
    const answer = await pageApi.sendMail(mail);
    if (!here()) return;
    if (!answer.ok) {
      setFailed(answer);
      lock(false);
      return `${app(sendStatusKey(answer.failure))}. ${app(sendReasonKey(mail.account.app, answer.failure))}`;
    }
    const { missed, missedBlind } = answer, addresses = missed?.join(", ") ?? "", short = !!missed || !!missedBlind;
    const done = missedBlind ? t(missed ? "write.missedBoth" : "write.missedBlind", { addresses, count: missedBlind }) : missed ? t("write.missed", { addresses }) : t("write.sent");
    finish(done, short ? "bad" : "ok");
    // Voice says a problem that is shown like this one by itself.
    return short ? undefined : done;
  });
  const keep = () => handIn(async (mail, here) => {
    await pageApi.keepDraft(mail);
    if (here()) finish(app("mail.send.draftKept"));
    return undefined;
  }, true);
  const again = !!failed && canRetry(failed.failure), canKeep = !!failed && !!account && keepsDrafts(account.app) && canKeepDraft(failed.failure);

  const box = useRef<HTMLDivElement>(null), pen = useRef<Pen>(null);
  /** Sending by voice takes a Yes to exactly this message, with every address and all of its words in view. */
  const ask = (): Outcome => {
    if (busy) return "failed";
    // What was just written has to be on screen before anyone says Yes to it.
    if (!pen.current || newest.current !== fields) return "not_here";
    if (!account) return accounts.length ? "missing" : "not_allowed";
    if (!ready) return "missing";
    const why = notYet();
    if (why) { setProblem(why); return "missing"; }
    const passed = draft.original && original ? [t("write.takeFiles", { count: draft.original.files })] : [];
    return askPerson({
      kind: "send", app: account.app, account: accounts.find(({ known }) => samePageAccount(known, account))?.name, title: subject.trim() || title, body: text, run: send,
      fields: [
        { label: t("write.to"), value: to.trim() }, { label: t("write.cc"), value: cc.trim() }, { label: t("write.bcc"), value: bcc.trim() }, { label: t("write.subject"), value: subject.trim() },
        { label: t("write.files"), value: [...files.map(({ name }) => name), ...passed].join(", ") },
      ],
    });
  };
  useScreenPart({
    root: () => box.current,
    acts: {
      send: ask,
      discard: by => {
        if (busy) return "failed";
        if (by === "person") { discard(); return "done"; }
        return askPerson({ kind: "delete", app: account?.app ?? "tiles", title: t("write.discard"), fields: [{ label: t("write.subject"), value: subject.trim() }], body: text, run: () => { discard(); return Promise.resolve(undefined); } });
      },
      undo: () => { if (busy) return "failed"; pen.current?.takeBack(); return pen.current ? "done" : "not_here"; },
    },
    write: (kind, words) => {
      if (kind !== kindOf(draft.key) || busy) return "not_here";
      const found = words.to ? addressesOf(words.to) : undefined;
      if (found?.to || words.subject) change({ ...(found?.to ? { to: found.to } : {}), ...(words.subject ? { subject: words.subject } : {}) });
      if (words.text) pen.current?.write(words.text);
      return found?.unknown ? "missing" : "done";
    },
    dictate: () => busy || !pen.current ? undefined : { ...pen.current, subject: words => { if (subject.trim()) return false; change({ subject: words }); return true; } },
  });
  useFormQuestion(ask);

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
        {canKeep ? <Button disabled={busy || !ready} onClick={() => void keep()}>{app("mail.send.keepDraft")}</Button> : <Button disabled={busy} onClick={onClose}>{app("common.close")}</Button>}
        <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void send()}>{again ? app("mail.send.retry") : t("write.send")}</Button>
      </>}>
      <div ref={box} className="mail-write grid grid-cols-[minmax(0,1fr)] gap-4" data-dropping={dropping || undefined}
        onDragOver={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); setDropping(true); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
        onDrop={event => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); setDropping(false); attach(event.dataTransfer.files); }}>
        {problem && <div ref={reveal}><Notice tone="warn"><span role="alert" className="[overflow-wrap:anywhere]">{problem}</span></Notice></div>}
        {failed && account && (
          <div ref={reveal}>
            <Notice tone="warn" title={app(sendStatusKey(failed.failure))}>
              <span role="alert" className="block [overflow-wrap:anywhere]">{app(sendReasonKey(account.app, failed.failure))}{again && !surelyUnsent(failed.failure) && ` ${app("mail.send.twice")}`}</span>
              {failed.code && <span className="mt-1 block text-xs text-ink-3">{app("mail.send.code", { code: failed.code })}</span>}
            </Notice>
          </div>
        )}
        <fieldset disabled={busy} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
          {!draft.account && (accounts.length > 1 || !account) && (
            <Field label={t("write.from")} htmlFor={`${field}-from`} error={!account && t("write.fromGone")}>
              <Select id={`${field}-from`} value={account ? String(sender) : ""} onChange={value => change({ from: accounts[Number(value)]?.known })}>
                {!account && <option value="" disabled>{t("write.chooseFrom")}</option>}
                {accounts.map((item, index) => <option key={index} value={index}>{item.name}</option>)}
              </Select>
            </Field>
          )}
          {line("to", t("write.to"), t("write.addresses"))}
          {copies ? <>{line("cc", t("write.cc"))}{line("bcc", t("write.bcc"))}</> : <Button variant="ghost" size="sm" className="-mt-2 min-h-8 justify-self-start" onClick={() => setCopies(true)}>{t("write.addCopy")}</Button>}
          {line("subject", t("write.subject"))}
          <div>
            <span className="mb-1.5 block text-sm font-medium" aria-hidden>{t("write.text")}</span>
            <Suspense fallback={<div className="mail-words" />}>
              <MailWriter id={`${field}-text`} label={t("write.text")} start={opened} autoFocus={!!draft.to} locked={busy} onFiles={attach} onSend={() => void send()} penRef={pen} say={say?.text}
                onChange={(next, opening) => { if (opening) put({ words: next }); else change({ words: next }); }} />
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
        </fieldset>
      </div>
    </Modal>
  );
}
