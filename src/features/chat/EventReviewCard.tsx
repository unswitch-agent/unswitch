// The broker's card for a calendar change. The broker says what changes, and these are the words for it.
import { type ReactNode, useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import type { EventLine, EventReview, ReviewedEvent } from "@shared/event-review";
import { eventTime } from "@shared/event-time";
import { interpolate } from "@shared/i18n";
import { labelsForLocale } from "@shared/messages";

/** Longer text gets a box that scrolls, so the buttons stay close. */
const LONG_CHARS = 600;

/** The exact request, closed until someone asks for it. */
export function ShowEverything({ text, startsOpen = false }: { text: string; startsOpen?: boolean }) {
  const t = useT(), id = useId();
  const [open, setOpen] = useState(startsOpen);
  return <>
    <button
      type="button"
      aria-expanded={open}
      aria-controls={id}
      onClick={() => setOpen(v => !v)}
      className="-ml-1 inline-flex min-h-9 items-center gap-1 rounded-lg px-1 text-[0.875rem] font-medium text-ink-2 hover:text-ink"
    >
      <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} aria-hidden />
      {open ? t("parts.approval.hideFull") : t("parts.approval.showEverything")}
    </button>
    {open && (
      <pre id={id} tabIndex={0} className="mt-1.5 max-h-80 overflow-auto rounded-xl bg-sunken px-3.5 py-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-2">
        {text}
      </pre>
    )}
  </>;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="min-w-0 text-ink-3 [overflow-wrap:anywhere]">{label}</dt>
      <dd className="mb-1.5 min-w-0 whitespace-pre-wrap text-ink [overflow-wrap:anywhere] @md:mb-0">{children}</dd>
    </div>
  );
}

/** What has no line of its own, the way the calendar file or the request has it. */
const LISTED = ["removes", "adds", "also"] as const;
type Listed = typeof LISTED[number];
const isListed = (name: EventLine["name"]): name is Listed => LISTED.some(one => one === name);

function Changes({ event, clock, account }: { event: ReviewedEvent; clock: string; account: string | undefined }) {
  const t = useT(), locale = useLocale(), labels = labelsForLocale(locale);
  const words = (line: EventLine) => {
    if ("count" in line) return t("dispatch.event.people", { count: line.count });
    if ("text" in line) return line.text.trim() ? line.text : labels["connector.calendar.empty"];
    const when = eventTime(line.times, locale, undefined, clock);
    return line.first ? interpolate(labels["connector.calendar.first"], { when }) : when;
  };
  const title = () => {
    const { does, operation: name = "" } = event;
    if (does === "other") return t("dispatch.event.other", { name });
    return does === "deleteOne" || does === "editAny" ? t(`dispatch.event.${does}`) : labels[`connector.calendar.${does}`];
  };
  const value = (text: string, code = false) => text.length > LONG_CHARS || code
    ? <span tabIndex={0} className={cn("block max-h-64 overflow-y-auto rounded-xl bg-sunken px-3 py-2", code && "font-mono text-xs leading-relaxed text-ink-2")}><bdi>{text}</bdi></span>
    : <bdi>{text}</bdi>;
  return (
    <div className="@container border-line not-first:mt-3 not-first:border-t not-first:pt-3">
      <h3 className="font-medium [overflow-wrap:anywhere]">{title()}</h3>
      {event.unchecked && <p className="mt-1 text-warn">{t("dispatch.event.unchecked")}</p>}
      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 @md:grid-cols-[minmax(0,12rem)_minmax(0,1fr)] @md:gap-y-1.5">
        {event.lines.map((line, i) => isListed(line.name) ? null : <Row key={i} label={labels[`connector.calendar.${line.name}`]}>{value(words(line))}</Row>)}
        {LISTED.map(name => {
          const items = event.lines.flatMap(line => line.name === name ? [line.text] : []);
          return items.length > 0 && <Row key={name} label={t(`dispatch.event.${name}`)}>{value(items.join("\n"), true)}</Row>;
        })}
        {account && <Row label={labels["connector.review.account"]}><bdi>{account}</bdi></Row>}
      </dl>
    </div>
  );
}

export function EventReviewCard({ event, request }: { event: EventReview; request: string }) {
  return <>
    <div>{event.events.map((one, i) => <Changes key={i} event={one} clock={event.clock} account={one.account ?? (i === event.events.length - 1 ? event.account : undefined)} />)}</div>
    <ShowEverything text={request} />
  </>;
}
