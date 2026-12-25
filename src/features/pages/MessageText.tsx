// One open message: who got it, its files, and its words. It is read from its account when the person opens it.
import { Paperclip } from "lucide-react";
import { type ReactNode, Suspense, use, useState } from "react";
import type { MailFile, PageMessage } from "@shared/pages";
import { Button, Notice, Spinner } from "@/design/ui";
import { downloadBlob } from "@/lib/download";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { useApp } from "@/lib/store";
import { bare } from "./mailDraft";
import { MailFrame } from "./MailFrame";
import { forgetMessage, readMessage } from "./openMessages";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

/** A link always says where it really goes. */
function Out({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2 [overflow-wrap:anywhere]">{children}</a>;
}

const hostOf = (href: string) => new URL(href).host;

/** Plain text with its web addresses made clickable. Nothing in it is run, loaded or styled. */
function withLinks(text: string): ReactNode[] {
  return text.split(/(https:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])/).map((part, index) => {
    const href = index % 2 ? safeExternalUrl(part) : null;
    return href ? <Out key={index} href={href}>{part.length > 80 ? `${hostOf(href)}/…` : part}</Out> : part;
  });
}

function Files({ id, files, more }: { id: string; files: readonly MailFile[]; more?: boolean }) {
  const t = usePageT();
  const [busy, setBusy] = useState<string>();
  const save = async (part: string, name: string) => {
    setBusy(part);
    await pageApi.file(id, part).then(blob => downloadBlob(blob, name), () => useApp.getState().toast(t("mail.fileFailed"), "bad"));
    setBusy(undefined);
  };
  if (!files.length && !more) return null;
  return <>
    {files.length > 0 && (
      <ul className="mt-4 flex flex-wrap gap-2">
        {files.map(({ name, size, part }, index) => {
          const about = <><span className="min-w-0 truncate"><bdi>{name}</bdi></span>{size !== undefined && <span className="shrink-0 text-ink-3">{fileSize(size)}</span>}</>;
          return (
            <li key={part ?? index} className="max-w-full">
              {part ? <Button size="sm" className="max-w-full" loading={busy === part} aria-label={t("mail.file", { name })} icon={<Paperclip className="size-4 shrink-0" aria-hidden />} onClick={() => void save(part, name)}>{about}</Button>
                : <span className="inline-flex min-h-8 max-w-full items-center gap-2 text-sm text-ink-2"><Paperclip className="size-4 shrink-0" aria-hidden />{about}</span>}
            </li>
          );
        })}
      </ul>
    )}
    {(more || files.some(file => !file.part)) && <p className="mt-2 text-sm text-ink-3">{t("mail.hasFiles")}</p>}
  </>;
}

function Text({ row }: { row: PageMessage }) {
  const app = useT(), t = usePageT();
  const { id, preview, subject } = row;
  const [, setTurn] = useState(0);
  const message = use(readMessage(id));
  if (!message) return <>
    <Notice tone="warn" className="mt-4 flex-wrap [&>div]:basis-48" action={<Button size="sm" onClick={() => { forgetMessage(id); setTurn(turn => turn + 1); }}>{app("common.tryAgain")}</Button>}>{t("mail.unread")}</Notice>
    {preview && <p className="uc-prose">{preview}</p>}
  </>;
  const links = message.links.flatMap(({ label, href }) => { const safe = safeExternalUrl(href); return safe ? [{ label, href: safe }] : []; });
  const { to, cc, replyTo } = message;
  const about = [...(to ? [t("mail.to", { to })] : []), ...(cc ? [t("mail.cc", { cc })] : []), ...(replyTo && bare(replyTo) !== row.address?.toLowerCase() ? [t("mail.replyTo", { address: replyTo })] : [])];
  return <>
    {about.map(line => <p key={line} className="mail-people">{line}</p>)}
    <Files id={id} files={message.files} more={message.hasFiles} />
    {message.html ? <MailFrame id={id} subject={subject} message={message} html={message.html} />
      : <p className="uc-prose">{message.text ? withLinks(message.text) : t("mail.noText")}</p>}
    {message.cut && !message.html && <p className="mt-3 text-sm text-ink-3">{t("mail.cut")}</p>}
    {links.length > 0 && (
      <details className="mt-5 text-sm">
        <summary className="inline-flex min-h-8 cursor-pointer items-center font-semibold text-ink-2">{t("mail.links", { count: links.length })}</summary>
        <ul className="mt-1 grid gap-2">{links.map(({ label, href }) => <li key={href}><Out href={href}>{label}</Out> <span className="text-ink-3 [overflow-wrap:anywhere]">{hostOf(href)}</span></li>)}</ul>
      </details>
    )}
  </>;
}

export function MessageText({ row }: { row: PageMessage }) {
  const t = usePageT();
  return <>
    <Suspense fallback={<>{row.preview && <p className="uc-prose">{row.preview}</p>}<p className="mt-4 flex items-center gap-2 text-sm text-ink-3" role="status"><Spinner className="size-4" />{t("mail.opening")}</p></>}>
      <Text key={row.id} row={row} />
    </Suspense>
  </>;
}
