// A deleted event leaves the page at once and the calendar a few seconds later. Nothing about it can be lost by taking the
// deletion back, because nothing has happened yet. Closing or locking the window in between keeps the event.
import { create } from "zustand";
import type { EventChange } from "@shared/page-changes";
import { registerLogoutCleanup, sameSession, useApp } from "@/lib/store";
import { setPage } from "./pageAccounts";
import { changeProblem, pageApi } from "./pageApi";
import type { PageT } from "./usePageT";

/** Events that are on their way out, by ID. */
export const useHeldEvents = create<ReadonlySet<string>>(() => new Set<string>());
registerLogoutCleanup(() => useHeldEvents.setState(new Set(), true));

/** `ids`: the event, or everyone of its series that is on the page. */
export function deleteEvents(ids: readonly string[], change: EventChange, t: PageT) {
  const { toast, dismissToast } = useApp.getState();
  const stop = new AbortController();
  const back = () => { stop.abort(); useHeldEvents.setState(new Set([...useHeldEvents.getState()].filter(other => !ids.includes(other))), true); };
  useHeldEvents.setState(new Set([...useHeldEvents.getState(), ...ids]), true);
  const shown = toast(t(change.do === "delete" && change.which === "all" ? "event.deletedAll" : "event.deleted"), "ok", {
    run: back,
    otherwise: () => {
      stop.abort();
      const here = sameSession();
      void pageApi.changeEvent(change).then(page => { if (here()) setPage("calendar", page); }, (err: unknown) => { if (here()) toast(changeProblem(err, t), "bad"); }).finally(back);
    },
  });
  // A hidden window may be stopped by the system, so there is no waiting in it.
  document.addEventListener("visibilitychange", () => { if (document.hidden) dismissToast(shown); }, { signal: stop.signal });
}
