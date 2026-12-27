// What is read when an event is opened: who takes part, and where to join. It is gone again when the window closes.
import { Check, CircleHelp, Clock, ExternalLink, Video, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { EventDetails, PageAccount, PageEvent, Person } from "@shared/pages";
import { Button, buttonClass, Notice, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { inCalendar } from "./moveEvent";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

/** `state`: nothing for an event whose account has no more to say. */
export interface Rest { state?: "reading" | "failed" | "read"; details?: EventDetails; again: () => void }

export function useEventRest(event: PageEvent | undefined, account: PageAccount | undefined): Rest {
  const asked = event && account && (event.ref ?? event.kept) ? event : undefined;
  const [rest, setRest] = useState<Omit<Rest, "again">>(asked ? { state: "reading" } : {});
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!asked || !account) return;
    let open = true;
    // It has another ID after a move that was still being saved when it was opened.
    pageApi.eventDetails(account, inCalendar(asked, account)?.id ?? asked.id).then(details => { if (open) setRest({ state: "read", details }); }, () => { if (open) setRest({ state: "failed" }); });
    return () => { open = false; };
  }, [asked, account, turn]);
  return { ...rest, again: () => { setRest({ state: "reading" }); setTurn(turn + 1); } };
}

const FOLDED = 6;
const ANSWERS = { yes: [Check, "text-ok"], no: [X, "text-bad"], maybe: [CircleHelp, "text-warn"], none: [Clock, "text-ink-3"] } as const;

function People({ people, others = 0 }: { people: readonly Person[]; others?: number }) {
  const t = usePageT(), [all, setAll] = useState(false);
  // One more line would be as long as the button.
  const shown = all || people.length <= FOLDED + 1 ? people : people.slice(0, FOLDED), count = people.length + others;
  return (
    <section aria-label={t("event.people")}>
      <p className="text-sm font-medium text-ink">{t("event.people")} <span className="font-normal text-ink-3">{count}</span></p>
      <ul className="mt-1.5 divide-y divide-line">
        {shown.map(({ name, address, answer, organizer, you }, index) => {
          const [Icon, tone] = ANSWERS[answer ?? "none"], role = [you && t("event.people.you"), organizer && t("event.people.organizer")].filter(Boolean).join(" · ");
          return (
            <li key={index} className="flex items-start justify-between gap-4 py-2 text-sm">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="text-ink"><bdi>{name ?? address ?? t("event.people.you")}</bdi></span>{role && (name ?? address) && <span className="text-ink-3"> · {role}</span>}
                {name && address && <span className="block text-ink-3"><bdi>{address}</bdi></span>}
              </span>
              {answer && <span className="inline-flex shrink-0 items-center gap-1.5 text-ink-2"><Icon className={`size-4 ${tone}`} aria-hidden />{t(`event.answer.${answer}`)}</span>}
            </li>
          );
        })}
      </ul>
      {shown.length < people.length ? <Button size="sm" variant="ghost" className="-ml-3" onClick={() => setAll(true)}>{t("event.people.all", { count: people.length })}</Button>
        : others > 0 && <p className="pt-2 text-sm text-ink-3">{t("event.people.more", { count: others })}</p>}
    </section>
  );
}

/** Where to join, and the web page an event names. */
export function EventLinks({ rest: { details } }: { rest: Rest }) {
  const t = usePageT(), join = safeExternalUrl(details?.join), url = safeExternalUrl(details?.url);
  return <>
    {join && <a href={join} target="_blank" rel="noopener noreferrer" className={buttonClass({ className: "justify-self-start" })}><Video className="size-4" aria-hidden />{t("event.join")}</a>}
    {url && <a href={url} target="_blank" rel="noopener noreferrer" className="flex items-start gap-3 text-sm text-accent underline underline-offset-2"><ExternalLink className="mt-0.5 size-4 shrink-0" aria-hidden /><span className="line-clamp-2 [overflow-wrap:anywhere]">{url}</span></a>}
  </>;
}

/** Who takes part, or why that isn't here. */
export function EventRest({ rest: { state, details, again } }: { rest: Rest }) {
  const app = useT(), t = usePageT();
  if (state === "reading") return <p role="status" className="flex items-center gap-2 text-sm text-ink-3"><Spinner />{t("event.rest.reading")}</p>;
  if (state === "failed") return <Notice action={<Button size="sm" onClick={again}>{app("common.tryAgain")}</Button>}>{t("event.rest.failed")}</Notice>;
  if (!details) return null;
  if (details.outdated) return <p className="ui-hint text-ink-3">{t("event.rest.outdated")}</p>;
  return details.people?.length || details.others ? <People people={details.people ?? []} others={details.others} /> : null;
}
