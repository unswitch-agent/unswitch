const URL_IN_PROMPT_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;

/** Extracts normalized http(s) URLs that appeared verbatim in the user's own text. */
export function extractUrlsFromText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(URL_IN_PROMPT_RE)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    try {
      const normalized = new URL(cleaned).href;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // Ignore malformed URL fragments.
    }
  }
  return out;
}
