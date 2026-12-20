import { ArrowUpRight } from "lucide-react";
import { formatAccountLabel } from "@shared/format";
import { normalizeRecipientEmail } from "@shared/mail-address";
import { gmailSubject, validGmailId, validNotePath, validRfc822MessageId } from "@shared/today-source";
import type { MemorySuggestion, TodayItem, TodaySource } from "@shared/types";
import { AppIcon } from "@/design/icons";
import { SaveMemoryChip } from "@/features/memory/SaveMemoryChip";
import { NoteChip } from "@/features/notes/NoteChip";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const linkClass = "inline-flex items-center gap-1 py-1 font-medium text-accent hover:underline";

function gmailUrl(hash: string, account: string | null) {
  const url = new URL("https://mail.google.com/mail/");
  if (account) url.searchParams.set("authuser", account);
  url.hash = hash;
  return url.href;
}

function GmailSource({ message }: { message: NonNullable<TodaySource["gmail"]> }) {
  const t = useT();
  const account = useApp(s => s.connections.find(c => c.app === "gmail")?.accounts?.find(a =>
    a.id === message.accountId && a.status === "active"));
  const email = normalizeRecipientEmail(account?.label);
  const subject = gmailSubject(message.subject);
  // Gmail web may not resolve an API id in a new tab. Offer a separate search using only the cited message.
  const query = validRfc822MessageId(message.rfc822MessageId) ? "rfc822msgid:" + message.rfc822MessageId :
    subject && 'subject:"' + subject.replace(/["\\\p{Cs}]/gu, " ") + '"';
  return (
    <li className="flex items-start gap-2 py-2">
      <AppIcon app="gmail" size="xs" />
      <div className="min-w-0">
        {subject && <p className="font-medium text-ink"><bdi>{subject}</bdi></p>}
        <p className="text-xs text-ink-3">Gmail{account && <> · <bdi>{formatAccountLabel(account)}</bdi></>}</p>
        <div className="flex flex-wrap gap-x-4 text-[0.8125rem]">
          <a href={gmailUrl("all/" + message.messageId, email)} target="_blank" rel="noopener noreferrer" className={linkClass}>
            {t("today.openGmail")}<ArrowUpRight className="size-3.5" aria-hidden />
          </a>
          {query && <a href={gmailUrl("search/" + encodeURIComponent(query), email)} target="_blank" rel="noopener noreferrer" className={linkClass}>
            {t("today.searchGmail")}<ArrowUpRight className="size-3.5" aria-hidden />
          </a>}
        </div>
      </div>
    </li>
  );
}

export function ItemSources({ item, suggestions }: { item: TodayItem; suggestions?: MemorySuggestion[] }) {
  const t = useT();
  const messages = item.sources.flatMap(source =>
    source.gmail && validGmailId(source.gmail.messageId) ? [{ id: source.id, message: source.gmail }] : []);
  const notePaths = [...new Set(item.sources.flatMap(source =>
    source.note && validNotePath(source.note.path) ? [source.note.path] : []))];
  const other = [...new Set(item.sources.filter(s =>
    !validGmailId(s.gmail?.messageId) && !(s.note && validNotePath(s.note.path))).map(s => s.label))];
  const pendingSuggestions = suggestions ?? [];
  return <div className="space-y-2 text-sm">
    {!!messages.length && <ul className="divide-y divide-line border-y border-line" aria-label={t("today.sources")}>
      {messages.map(({ id, message }) => <GmailSource key={id} message={message} />)}
    </ul>}
    {(notePaths.length > 0 || pendingSuggestions.length > 0) && (
      <div className="flex flex-wrap items-center gap-1.5" aria-label={t("nav.notes")}>
        {notePaths.map(path => <NoteChip key={path} path={path} />)}
        {pendingSuggestions.map(suggestion => <SaveMemoryChip key={suggestion.id} suggestion={suggestion} />)}
      </div>
    )}
    {!!other.length && <div className="text-xs text-ink-3">
      {t("today.sources")} · {other.join(" · ")}
    </div>}
  </div>;
}
