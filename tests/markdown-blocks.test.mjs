import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement as el } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownBlocks } from "../src/features/chat/markdownBlocks.ts";

const html = text => renderToStaticMarkup(el(ReactMarkdown, { remarkPlugins: [remarkGfm] }, text)).trim();
/** React Markdown puts a line break between two blocks, which browsers don't show. */
const drawn = blocks => blocks.map(html).filter(Boolean).join("\n");

const REPLIES = {
  prose: "# Trip plan\nLeave at 9.\n\nTake the **train** to [Lisbon](https://example.com), then\nwalk.\n\n---\n\nHave fun!\n",
  lists: "Pack:\n\n- shoes\n\n  and socks\n- [ ] a coat\n\n- a hat\n\n* another list\n\n1. first\n\n2. second\n   - inner\n\n     text\n\n3) third\n\nDone.",
  numbers: "1. one\n\n2\n\n1. two\n\n2024 was fine.\n\n- a\n\n-\n\n-- b",
  code: "Run this:\n\n```ts\nconst a = 1;\n\n# not a title\n\n- not a list\n```\n\n    indented\n\n    code\n\nand `inline`.\n\n~~~\nopen\n\nstill open",
  tables: "Costs\n\n| Item | Cost |\n| --- | ---: |\n| Train | 20 |\n| Hotel | 80 |\n\nparagraph\n| not | yet |\n| - | -x\n\n| a |\n| - |",
  quotes: "> one\n>\n> - two\n\n> three\nlazy\n\nText\n#almost\n\nTitle\n===\n\nOther\n-\n",
  html: "<div>\n\nkept as text\n\n</div>\n\n<!-- a\n\nb -->\n\nend",
  definitions: "See [the docs][d] and this[^1].\n\nMore text.\n\n[d]: https://example.com/docs\n\nLast.\n\n[^1]: A note.\n",
  windows: "One\r\n\r\nTwo\r\n\r\n- a\r\n\r\n- b\r\n\r\nThree",
};

for (const [name, reply] of Object.entries(REPLIES)) {
  it(`draws the same page in blocks as in one piece, after every character: ${name}`, () => {
    const split = markdownBlocks();
    for (let end = 1; end <= reply.length; end++) {
      const text = reply.slice(0, end);
      assert.equal(drawn(split(text)), html(text), JSON.stringify(text));
    }
  });
}

it("parses only the end of a long reply, and starts over when the text is replaced", () => {
  const paragraph = i => `Paragraph ${i} with **bold** text.\n\n`;
  const split = markdownBlocks();
  let text = "";
  let blocks = [];
  for (let i = 0; i < 50; i++) blocks = split(text += paragraph(i));
  assert.equal(blocks.length, 50);
  const before = blocks.slice(0, 49);
  blocks = split(text += "The end");
  assert.deepEqual(blocks.slice(0, 49), before, "final blocks keep their text, so React skips them");
  assert.deepEqual(split("Something else"), ["Something else"]);
});
