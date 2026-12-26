// Ranking for a search in texts that are cut into chunks: folded keywords and local embeddings, fused by rank.
// Notes and files only differ in what they index and in who may see it.
import { foldSearchText } from "../../shared/skill-categories.ts";
import type { ArtifactSearchMatchType } from "../../shared/types.ts";
import type { CatalogItem } from "./search.ts";

export const MAX_TEXT_CHARS = 24_000;
export const SEMANTIC_THRESHOLD = 0.15;
const CHUNK_TARGET_CHARS = 900;
const CHUNK_OVERLAP_CHARS = 120;
const MAX_CHUNKS_PER_TEXT = 8;
const MAX_TOTAL_CHUNKS = 512;
const RRF_K = 15;

interface TextChunk {
  id: string;
  body: string;
  text: string;
}

export interface SearchableText {
  id: string;
  nameFold: string;
  /** Other words about the text, such as its project. They count less than its name. */
  metaFold?: string;
  body: string;
  bodyFold: string;
  /** The newer of two equal matches comes first. */
  date: number;
  chunks: TextChunk[];
}

export interface HybridMatch {
  id: string;
  score: number;
  matchType: ArtifactSearchMatchType;
  snippet?: string;
}

export function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Keeps the texts that were read last. */
export function rememberText<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
  cache.delete(key);
  while (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Cuts at the end of a paragraph, sentence, line or word. A changed cut makes every saved vector of a text useless. */
function splitText(body: string, markdown: boolean): string[] {
  if (!body) return [];
  if (body.length <= CHUNK_TARGET_CHARS) return [body];
  const minCut = Math.floor(CHUNK_TARGET_CHARS * (markdown ? 0.5 : 0.55));
  const chunks: string[] = [];
  let start = 0;
  while (start < body.length && chunks.length < MAX_CHUNKS_PER_TEXT) {
    let end = Math.min(body.length, start + CHUNK_TARGET_CHARS);
    if (end < body.length) {
      const window = body.slice(start, end);
      const after = (mark: string) => window.lastIndexOf(mark) + mark.length;
      const cuts: [cut: number, length: number][] = [
        ...(markdown ? [[window.lastIndexOf("\n#") + 1, 1] as [number, number]] : []),
        [after("\n\n"), 2],
        [Math.max(after(". "), after("? "), after("! ")), 2],
        [after("\n"), 1],
        [after(" "), 1],
      ];
      end = start + (cuts.find(([cut, length]) => cut - length >= minCut)?.[0] ?? CHUNK_TARGET_CHARS);
    }
    const piece = body.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= body.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
  }
  return chunks;
}

/** `heading` is embedded together with each chunk. A text without a body is found by its heading alone. */
export function chunkText(id: string, body: string, heading: (index: number) => string, { markdown = false } = {}): TextChunk[] {
  const pieces = splitText(body, markdown);
  if (!pieces.length) return [{ id: `${id}#0`, body: "", text: heading(0) }];
  return pieces.map((piece, index) => ({ id: `${id}#${index}`, body: piece, text: `${heading(index)}\n${piece}` }));
}

/** The first chunk of every text, then every second one, so that long texts can't push others out. */
export function catalogOf(texts: readonly { chunks: readonly TextChunk[] }[]): CatalogItem[] {
  const items: CatalogItem[] = [];
  const depth = Math.max(0, ...texts.map(({ chunks }) => chunks.length));
  for (let index = 0; index < depth; index++) {
    for (const { chunks } of texts) {
      const chunk = chunks[index];
      if (!chunk) continue;
      if (items.length >= MAX_TOTAL_CHUNKS) return items;
      items.push({ id: chunk.id, text: chunk.text });
    }
  }
  return items;
}

export interface SearchQuery {
  raw: string;
  fold: string;
  tokens: string[];
}

export function searchQuery(query: string): SearchQuery {
  const raw = query.replace(/\s+/g, " ").trim().slice(0, 500);
  const fold = foldSearchText(raw);
  return { raw, fold, tokens: fold.split(/\s+/).filter(Boolean) };
}

interface LexicalHit {
  score: number;
  bestChunkBody?: string;
}

function scoreLexical(text: SearchableText, { fold, tokens }: SearchQuery): LexicalHit | null {
  const every = (where: string) => tokens.length > 0 && tokens.every((tok) => where.includes(tok));
  let score = 0;
  if (text.nameFold.includes(fold)) score += 120;
  if (every(text.nameFold)) score += 60;
  for (const tok of tokens) {
    if (text.nameFold.includes(tok)) score += 18;
    if (text.metaFold?.includes(tok)) score += 8;
  }

  let bestChunkBody: string | undefined;
  let bestChunkScore = 0;
  if (text.bodyFold) {
    if (text.bodyFold.includes(fold)) score += 45;
    if (every(text.bodyFold)) score += 25;
    for (const tok of tokens) {
      if (text.bodyFold.includes(tok)) score += 10;
    }
    for (const chunk of text.chunks) {
      if (!chunk.body) continue;
      const chunkFold = foldSearchText(chunk.body);
      let chunkScore = chunkFold.includes(fold) ? 50 : 0;
      for (const tok of tokens) {
        if (chunkFold.includes(tok)) chunkScore += 10;
      }
      if (chunkScore > bestChunkScore) {
        bestChunkScore = chunkScore;
        bestChunkBody = chunk.body;
      }
    }
  }
  return score > 0 ? { score, bestChunkBody } : null;
}

function excerpt(text: string, max: number): string {
  const flat = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  const sliced = flat.slice(0, max - 1);
  const boundary = sliced.lastIndexOf(" ");
  const cut = boundary > max * 0.6 ? sliced.slice(0, boundary) : sliced;
  return `${cut.trimEnd()}…`;
}

const firstOf = (text: string, tokens: readonly string[]) =>
  Math.min(...tokens.map((tok) => text.indexOf(tok)).filter((at) => at !== -1));

function snippetOf({ body }: SearchableText, tokens: readonly string[], max: number, lexical?: LexicalHit | null, semanticBody?: string) {
  if (!body) return undefined;
  if (lexical && tokens.length > 0) {
    let at = firstOf(body.toLowerCase(), tokens);
    if (!Number.isFinite(at)) at = firstOf(foldSearchText(body), tokens);
    if (Number.isFinite(at)) {
      const start = Math.max(0, at - 48);
      let slice = body.slice(start, start + max + 24);
      if (start > 0) {
        const firstSpace = slice.indexOf(" ");
        if (firstSpace !== -1 && firstSpace < 20) slice = slice.slice(firstSpace + 1);
        slice = `…${slice}`;
      }
      const found = excerpt(slice, max);
      if (found) return found;
    }
  }
  return (lexical && tokens.length > 0 && excerpt(lexical.bestChunkBody ?? "", max)) || excerpt(semanticBody ?? "", max) || excerpt(body, max) || undefined;
}

/**
 * Orders the texts that match by keyword, by meaning or by both. `semantic` holds the similarity of each chunk,
 * and is null when there is no local embedding model.
 */
export function rankHybrid(
  texts: readonly SearchableText[],
  query: SearchQuery,
  semantic: Iterable<readonly [chunkId: string, score: number]> | null,
  { limit, snippetChars }: { limit: number; snippetChars: number },
): HybridMatch[] {
  const similarity = new Map(semantic ?? []);
  const found = texts.map((text) => {
    let meaning: { score: number; body: string } | null = null;
    for (const chunk of text.chunks) {
      const score = similarity.get(chunk.id);
      if (score === undefined || !Number.isFinite(score) || score < SEMANTIC_THRESHOLD) continue;
      if (!meaning || score > meaning.score) meaning = { score, body: chunk.body };
    }
    return { text, lexical: scoreLexical(text, query), meaning };
  });
  type Found = (typeof found)[number];
  const newerFirst = (a: Found, b: Found) => b.text.date - a.text.date || a.text.id.localeCompare(b.text.id);
  const rankBy = (score: (item: Found) => number | undefined) => {
    const ranked = found.filter((item) => score(item) !== undefined).sort((a, b) => score(b)! - score(a)! || newerFirst(a, b));
    return new Map(ranked.map((item, index) => [item, index + 1]));
  };
  const lexicalRank = rankBy((item) => item.lexical?.score);
  const meaningRank = rankBy((item) => item.meaning?.score);

  const fused = found.flatMap((item) => {
    const byWord = lexicalRank.get(item), byMeaning = meaningRank.get(item);
    if (!byWord && !byMeaning) return [];
    const words = item.lexical?.score ?? 0, meaning = item.meaning?.score ?? 0;
    const weight = words >= 100 ? 1.5 : words >= 25 ? 1 : 0.7;
    const rrf = (byWord ? weight / (RRF_K + byWord) : 0) + (byMeaning ? (1.15 + 0.5 * meaning) / (RRF_K + byMeaning) : 0);
    const matchType: ArtifactSearchMatchType = byWord && byMeaning ? "both" : byMeaning ? "semantic" : "keyword";
    return [{ item, rrf, words, meaning, matchType }];
  });
  fused.sort((a, b) => b.rrf - a.rrf || b.meaning - a.meaning || b.words - a.words || newerFirst(a.item, b.item));

  const best = fused[0]?.rrf ?? 1;
  return fused.slice(0, limit).map(({ item, rrf, matchType }) => {
    const snippet = snippetOf(item.text, query.tokens, snippetChars, item.lexical, item.meaning?.body);
    const score = Math.max(0.01, Math.min(1, Number((rrf / best).toFixed(4))));
    return { id: item.text.id, score, matchType, ...(snippet ? { snippet } : {}) };
  });
}
