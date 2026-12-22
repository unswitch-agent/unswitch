/**
 * Cuts long text after a line, or else after a word, when one ends near the limit. Never inside a character.
 * `next` is the position that continues exactly where this part stopped.
 * @param {string} text
 * @param {number} start
 * @param {number} max
 * @returns {{ text: string; next?: number }}
 */
export function textWindow(text, start, max) {
  if (text.length - start <= max) return { text: text.slice(start) };
  let end = start + max;
  const line = text.lastIndexOf("\n", end - 1) + 1;
  const word = text.lastIndexOf(" ", end - 1) + 1;
  if (line > start + max * 0.55) end = line;
  else if (word > start && word > end - 200) end = word;
  else if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return { text: text.slice(start, end), next: end };
}
