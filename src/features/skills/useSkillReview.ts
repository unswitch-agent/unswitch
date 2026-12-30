import { useCallback, useEffect, useState } from "react";
import type { SavedSkill, SkillDraft } from "@shared/saved-skills";
import { api } from "@/lib/api";

/** The first text of a new skill, written from what was said in the chat. `onDraft` stays the same between renders. */
export function useSkillDraft(chatId: string | undefined, onDraft: (draft: SkillDraft) => void) {
  const [draft, setDraft] = useState<SkillDraft>();
  const [failure, setFailure] = useState<{ reason: unknown }>();
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!chatId) return;
    const asking = new AbortController();
    setDraft(undefined);
    setFailure(undefined);
    api.draftSkill(chatId, asking.signal).then(made => {
      if (asking.signal.aborted) return;
      onDraft(made);
      setDraft(made);
    }, (reason: unknown) => { if (!asking.signal.aborted) setFailure({ reason }); });
    return () => asking.abort();
  }, [chatId, tries, onDraft]);
  return { draft, failure, again: useCallback(() => setTries(count => count + 1), []) };
}

/** What a skill said before its changes. The review works without them, so nothing is shown when they can't be read. */
export function useEarlierSkills(id: string): NonNullable<SavedSkill["earlier"]> {
  const [items, setItems] = useState<NonNullable<SavedSkill["earlier"]>>([]);
  useEffect(() => {
    let here = true;
    api.earlierSkills(id).then(found => { if (here) setItems(found.earlier); }, () => { if (here) setItems([]); });
    return () => { here = false; };
  }, [id]);
  return items;
}
