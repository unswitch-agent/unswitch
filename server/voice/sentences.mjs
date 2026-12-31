// Splits text for the local voices, which only read a limited length at once.

/** Splits long prose into sentences of at most 260 characters. That stays well within Kokoro's 510-token window and Supertonic's 300 characters. */
export function splitSentences(text) {
  const cleaned = String(text ?? "")
    .replace(/\s+/g, " ")
    // Keep spaced time markers like "7 A. M." together until phonemization.
    .replace(/(?<![a-z])([ap])\. (?=m\b)/gi, "$1.")
    .trim();
  if (!cleaned) return [];
  const raw = cleaned.split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý0-9"“'(«¿¡])|\n+/);
  const out = [];
  for (const part of raw) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.length <= 260) {
      out.push(trimmed);
      continue;
    }
    // Further split very long sentences on clause boundaries, then whitespace / hard slices if unpunctuated.
    const clauses = trimmed.split(/(?<=[,;:])\s+/);
    const pushBounded = (chunk) => {
      let rest = [...chunk.trim()];
      while (rest.length > 260) {
        const window = rest.slice(0, 260);
        const space = window.lastIndexOf(" ");
        const cut = space > 60 ? space : 260;
        const piece = rest.slice(0, cut).join("").trim();
        if (piece) out.push(piece);
        rest = [...rest.slice(cut).join("").trim()];
      }
      const tail = rest.join("").trim();
      if (tail) out.push(tail);
    };
    let buf = "";
    for (const clause of clauses) {
      if (buf && buf.length + clause.length + 1 > 260) {
        pushBounded(buf);
        buf = clause;
      } else {
        buf = buf ? `${buf} ${clause}` : clause;
      }
    }
    if (buf) pushBounded(buf);
  }
  return out;
}
