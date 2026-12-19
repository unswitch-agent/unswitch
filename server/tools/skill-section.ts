// Select within an already authorized read. Omitted sections keep the full
// workflow, including skills without headings. Never search other files here.
export function skillSection(text: string, selector: string, guide: boolean): string {
  const query = selector.trim().toLowerCase();
  if (!query) return text;
  const lines = text.split("\n");
  const headings: { line: number; label: string; level: number }[] = [];
  let fence = "";
  for (const [line, value] of lines.entries()) {
    const marker = /^\s*(```|~~~)/.exec(value)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = "";
      continue;
    }
    if (fence) continue;
    const heading = /^(#{2,6})\s+(.+)/.exec(value);
    const symptom = guide && /^- \*\*(.+?)\*\*\s*$/.exec(value);
    if (heading?.[1] && heading[2]) headings.push({ line, label: heading[2], level: heading[1].length });
    else if (symptom && symptom[1]) headings.push({ line, label: symptom[1], level: 3 });
  }
  if (!headings.length) return text;
  // Keep the guide's introductory advice and security requirements on every read.
  const security = headings.find(h => h.label === "Security boundaries you must never bypass");
  const start = guide && security ? headings.find(h => h.line > security.line && h.level === 2)?.line : undefined;
  if (guide && start === undefined) return text;
  const prefix = start ? lines.slice(0, start).join("\n") : "";
  const candidates = headings.filter(h => h.line >= (start ?? 0));
  const exact = candidates.filter(h => h.label.toLowerCase() === query);
  const matches = exact.length ? exact : candidates.filter(h => h.label.toLowerCase().includes(query));
  const selected = matches[0];
  if (!selected || query === "index" || matches.length !== 1) {
    const listing = query !== "index" && matches.length ? matches : candidates;
    return prefix + (query === "index" ? "" : "No unique section. ") +
      "Call load_skill again with the exact section title or omit section for the full text.\n" +
      listing.map(h => "- " + h.label).join("\n");
  }
  const end = headings.find(h => h.line > selected.line && h.level <= selected.level)?.line;
  return prefix + lines.slice(selected.line, end).join("\n").trimEnd();
}
