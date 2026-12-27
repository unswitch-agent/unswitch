// Reads the rest of an event when it is opened. It is gone again when the window closes.
import { useEffect, useState } from "react";
import type { EventDetails, PageAccount, PageEvent } from "@shared/pages";
import { inCalendar } from "./moveEvent";
import { pageApi } from "./pageApi";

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
