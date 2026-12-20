/** Gmail source actions accept only opaque identifiers obtained from a confirmed message read. */
export function validGmailId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

/** Conservative subset suitable for an exact Message-ID search. Excludes brackets and query operators. */
export function validRfc822MessageId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 &&
    /^[a-zA-Z0-9_][a-zA-Z0-9._+-]*@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/.test(value);
}

export function gmailSubject(value: unknown) {
  if (typeof value !== "string") return;
  const clean = value.slice(0, 1024).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return clean.length > 180 ? clean.slice(0, 179).replace(/[\uD800-\uDBFF]$/, "") + "…" : clean || undefined;
}

/** Validates a relative POSIX Markdown note path safe for drawer preview and citation storage. */
export function validNotePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.length || value.length > 512) return false;
  if (!/\.md$/i.test(value)) return false;
  if (value.startsWith("/") || /[\\:\x00-\x1f]/.test(value)) return false;
  const segments = value.split("/");
  if (segments.length < 1 || segments.length > 12) return false;
  return segments.every(seg => {
    const trimmed = seg.trim();
    return Boolean(trimmed) && trimmed === seg && trimmed.length <= 120 && trimmed !== "." && trimmed !== ".." && !trimmed.startsWith(".");
  });
}
