/** Lossless, printable JSON for a transfer review. Escaping both UTF-16 units also preserves supplementary characters. */
export function reviewJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\uffff<>]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function jsonDetails(value: unknown) {
  return { details: reviewJson(value), detailsFormat: "json" as const };
}
