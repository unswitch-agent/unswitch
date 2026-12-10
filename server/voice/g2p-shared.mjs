// Shared punctuation segmentation for Kokoro G2P modules (`en-g2p.mjs` and `pt-br.mjs`).

export const PUNCTUATION = /(\s*[;:,.!?—…"“”()]+\s*)+/g;

export function splitPunctuation(text) {
  const sections = [];
  let prev = 0;
  for (const match of text.matchAll(PUNCTUATION)) {
    const token = match[0];
    if (prev < match.index) sections.push({ punct: false, text: text.slice(prev, match.index) });
    if (token.length > 0) sections.push({ punct: true, text: token });
    prev = match.index + token.length;
  }
  if (prev < text.length) sections.push({ punct: false, text: text.slice(prev) });
  return sections;
}
