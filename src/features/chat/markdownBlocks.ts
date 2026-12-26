import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);
/** `[name]: address` and `[^1]: note` change links and notes anywhere in the text, also above them. */
const DEFINITION = /^[\s>*+\d.)-]*\[[^\]]+\]:/m;
const EMPTY_LINE = /\n[ \t\r]*\n/;

/** The spaces before a block belong to it: four of them make it code. */
function lineStart(text: string, at: number): number {
  while (at > 0 && (text[at - 1] === " " || text[at - 1] === "\t")) at--;
  return at;
}

/**
 * Splits text that keeps growing into Markdown blocks, so a new piece is only parsed and drawn with the
 * end of the text. Everything but the last entry is final and keeps its exact text.
 * Text with a definition stays whole, because its blocks depend on each other.
 */
export function markdownBlocks(): (text: string) => string[] {
  let closed: string[] = [];
  let done = "";
  let whole = false;
  return (text) => {
    if (!text.startsWith(done)) {
      closed = [];
      done = "";
      whole = false;
    }
    const open = text.slice(done.length);
    whole ||= DEFINITION.test(open);
    if (whole) return [text];
    const { children } = parser.parse(open);
    let from = 0;
    for (const [i, block] of children.entries()) {
      const end = children[i - 1]?.position?.end.offset;
      const start = block.position?.start.offset;
      if (end === undefined || start === undefined) continue;
      // The line that is being written can still turn out to belong to the block above it. So can a
      // block that follows without an empty line, such as a table below its first row.
      if (!EMPTY_LINE.test(open.slice(end, start)) || !open.includes("\n", start)) continue;
      closed = [...closed, open.slice(from, end)];
      from = lineStart(open, start);
    }
    done += open.slice(0, from);
    return [...closed, open.slice(from)];
  };
}
