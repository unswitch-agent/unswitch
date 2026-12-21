// Independent specification. Registries supply the domains, never the expected
// answers. Every new kind must be explicitly classified before it can ship.
import { TODAY_ITEM_KINDS, TODAY_ITEM_STATUSES, type TodayItem, type TodayItemKind } from "../shared/types/today.ts";

const completion = {
  brief: true, decision: true, meeting: true, "follow-up": true, attention: true, completed: false,
} satisfies Record<TodayItemKind, boolean>;

export function* todayCases(now: number) {
  for (const kind of TODAY_ITEM_KINDS) {
    for (const status of TODAY_ITEM_STATUSES) {
      for (const snoozedUntil of [undefined, now - 1, now, now + 86_400_000]) {
        for (const read of [true, false]) {
          for (const draft of [undefined, "Draft for review"]) {
            for (const age of [0, 2]) {
              const id = [kind, status, snoozedUntil ?? "none", Number(read), Number(!!draft), age].join("-");
              const item: TodayItem = { id, kind, status, title: id, projectId: null, detail: "Fixture", draft, snoozedUntil,
                sources: [], createdAt: now - age * 86_400_000, updatedAt: now, chatId: "fixture", read };
              const visibleOpen = status === "open" && (snoozedUntil === undefined || snoozedUntil <= now);
              const done = visibleOpen && completion[kind];
              const restore = !visibleOpen;
              const completed = status === "done" || (visibleOpen && !completion[kind]);
              yield { item, done, restore, completed, listen: visibleOpen && kind === "brief" };
            }
          }
        }
      }
    }
  }
}
