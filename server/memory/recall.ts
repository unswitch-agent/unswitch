// Picking the notes for a request: by meaning when the search index is on and answering, and by
// matching words, names and recency either way.

import type { Memory } from "../../shared/types.ts";
import { meaningHits } from "./search.ts";
import { relevantMemories } from "./store.ts";

export async function recallMemories(userId: string, query: string, projectId: string | null, limit = 8, options: { withoutAlways?: boolean } = {}): Promise<Memory[]> {
  const meaning = await meaningHits(userId, query);
  return relevantMemories(userId, query, projectId, limit, meaning, options);
}
