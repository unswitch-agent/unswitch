// How an answer or a forwarded message starts. Plain functions, so they can be checked without a page.
import { refusedRecipient, writtenRecipient } from "@shared/mail-address";
import type { OutgoingMail } from "@shared/page-changes";
import type { OpenMessage, PageAccount, PageMessage } from "@shared/pages";
import { linesHtml, quotedHtml } from "./mailWords";
import type { PageT } from "./usePageT";

export type MailFields = Pick<OutgoingMail, "to" | "cc" | "bcc" | "subject">;
export interface MailDraft extends MailFields {
  /** What it is about, so that text left behind is found again. */
  key: string;
  /** What is there before anything is written, as HTML for the editor. */
  start: string;
  /** Fixed for an answer. Without it, the person chooses. */
  account?: PageAccount;
  answers?: string;
  /** The message whose files can go along, and how many there are. */
  original?: { ref: string; files: number };
  /** The original has files this account can't send along. */
  filesStay?: true;
}

const MAX_QUOTE = 100_000;
/** The other person's words with their formatting, or as plain lines where there is none. */
function quote({ text, html }: OpenMessage): string {
  const kept = html && quotedHtml(html);
  return kept && kept.length <= 2 * MAX_QUOTE ? kept : linesHtml(text.slice(0, MAX_QUOTE));
}

/** Splits a line of addresses at the commas between them, not the ones inside a name. */
export function addressesIn(line: string): string[] {
  const found: string[] = [];
  let from = 0, quoted = false, angle = false;
  for (let index = 0; index <= line.length; index++) {
    const char = line[index];
    if (char === "\"" && line[index - 1] !== "\\") quoted = !quoted;
    else if (!quoted && char === "<") angle = true;
    else if (!quoted && char === ">") angle = false;
    if (char === undefined || !quoted && !angle && (char === "," || char === ";")) {
      const one = line.slice(from, index).trim();
      if (one) found.push(one);
      from = index + 1;
    }
  }
  return found;
}
/** The bare address, in small letters. */
export const bare = (address: string) => (/<([^<>]+)>\s*$/.exec(address)?.[1] ?? address).trim().toLowerCase();
/** The first entry in a line that a message can't be sent to, by the same rules as sending. A name with a comma in it is shown whole. */
export const badAddress = (line: string) => {
  const refused = refusedRecipient(line);
  return refused === undefined ? undefined : addressesIn(line).find(one => refusedRecipient(one) !== undefined) ?? refused;
};
/** Someone a message came from or went to, as an answer can be sent to them. */
const sendable = (one: string) => {
  const [, name, address] = /^(.*)<([^<>]+)>$/s.exec(one) ?? [];
  return address === undefined ? one : writtenRecipient(name ?? "", address);
};

const titled = (subject: string, mark: string, known: RegExp) => known.test(subject) ? subject : `${mark} ${subject}`;

function without(lines: readonly string[], left: readonly string[]) {
  const seen = new Set(left);
  return lines.filter(line => { const address = bare(line); if (seen.has(address)) return false; seen.add(address); return true; });
}

/** Who gets an answer. An answer to one's own message goes to the people it went to. */
export function answerTo(row: PageMessage, message: OpenMessage, all: boolean): { to: string[]; cc: string[] } {
  const own = message.own?.toLowerCase(), to = addressesIn(message.to ?? ""), cc = addressesIn(message.cc ?? "");
  const mine = own !== undefined && row.address?.toLowerCase() === own;
  const back = mine ? to : message.replyTo ? addressesIn(message.replyTo) : row.address ? [row.address] : [];
  if (!all) return { to: back, cc: [] };
  const first = without([...back, ...(mine ? [] : to)], mine || !own ? [] : [own]);
  // Someone who writes to themselves still gets their own answer.
  const people = first.length ? first : back;
  return { to: people, cc: without(cc, [...people.map(bare), ...(own ? [own] : [])]) };
}

const when = (at: string | undefined, locale: string) => at ? new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "";
const who = ({ from, address }: PageMessage) => address && address !== from ? `${from} <${address}>` : from;

export function answerDraft(row: PageMessage, message: OpenMessage, account: PageAccount, all: boolean, t: PageT, locale: string): MailDraft {
  const { to, cc } = answerTo(row, message, all);
  return {
    key: `${all ? "all" : "one"} ${row.id}`, account, to: to.map(sendable).join(", "), cc: cc.map(sendable).join(", "), bcc: "", subject: titled(row.subject, "Re:", /^(?:re|res|aw|rif|réf|отг)\s*(?:\[\d+\])?:/i),
    start: `${linesHtml(`\n\n${t("write.quote", { date: when(row.at, locale), name: row.from })}`)}<blockquote>${quote(message)}</blockquote>`, ...(message.messageId ? { answers: message.messageId } : {}),
  };
}

export function forwardDraft(row: PageMessage, message: OpenMessage, account: PageAccount, filesGo: boolean, t: PageT, locale: string): MailDraft {
  const files = message.files.length || (message.hasFiles ? 1 : 0);
  const head = [t("write.fromLine", { value: who(row) }), row.at && t("write.dateLine", { value: when(row.at, locale) }), t("write.subjectLine", { value: row.subject }), message.to && t("write.toLine", { value: message.to })].filter(Boolean);
  return {
    key: `forward ${row.id}`, account, to: "", cc: "", bcc: "", subject: titled(row.subject, "Fwd:", /^(?:fwd?|enc)\s*:/i),
    start: linesHtml(`\n\n---------- ${t("write.forwarded")} ----------\n${head.join("\n")}\n`) + quote(message),
    ...(!files ? {} : filesGo ? { original: { ref: row.ref, files } } : { filesStay: true }),
  };
}
