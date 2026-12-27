// A message shown with its own formatting, and how an answer to it starts. Both take text a stranger wrote.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { Editor } from "@tiptap/core";
import { JSDOM } from "jsdom";
import { mailHtml } from "../server/pages/mail-html.ts";
import { parseSafeRecipients } from "../shared/mail-address.ts";
import { isWrittenHtml, MAX_PICTURES } from "../shared/page-changes.ts";
import { addressesIn, answerDraft, answerTo, badAddress, forwardDraft } from "../src/features/pages/mailDraft.ts";
import { linesHtml, quotedHtml, written } from "../src/features/pages/mailWords.ts";

const html = value => mailHtml(value)?.html ?? "";

it("keeps the formatting and drops everything that can run, load or send", () => {
  const out = html(`<head><title>Hidden title</title></head><body bgcolor="#ffffff"><h1 style="color:#123">December</h1><table><tr><td align="center"><b>Shipped</b></td></tr></table>
    <script>steal()</script><iframe src="https://bad.example/"></iframe><object data="https://bad.example/"></object><svg><a href="https://bad.example/">x</a></svg>
    <form action="https://bad.example/"><input name="password"><button>Sign in</button></form><p onclick="steal()" id="p">Text</p><link rel="stylesheet" href="https://bad.example/a.css"><base href="https://bad.example/"><meta http-equiv="refresh" content="0;url=https://bad.example/"></body>`);
  assert.match(out, /<h1 style="color:#123">December<\/h1>/);
  assert.match(out, /<td align="center"><b>Shipped<\/b><\/td>/);
  assert.match(out, /data-paper="#ffffff"/);
  assert.doesNotMatch(out, /bad\.example|script|iframe|object|svg|<form|<input|onclick|<link|<base|<meta|Hidden title/i);
});

it("names pictures without loading them, and leaves out the ones nobody can see", () => {
  const found = mailHtml(`<img src="https://news.example/a.png" alt="A"><img src="//news.example/b.png"><img src="https://news.example/a.png"><img src="https://track.example/o.gif" width="1" height="1"><img src="https://track.example/p.gif" style="display:none"><img src="cid:logo%40x"><img src="file:///etc/passwd"><img src="data:image/svg+xml;base64,AAAA"><img src="data:image/png;base64,AAAA">`);
  assert.deepEqual([found?.pictures, found?.inside], [["https://news.example/a.png", "https://news.example/b.png"], ["logo@x"]]);
  assert.equal(found?.html.match(/data-picture="0"/g)?.length, 2, "the same picture is asked for once");
  assert.doesNotMatch(found?.html ?? "", /track\.example|news\.example|file:|svg/);
  assert.match(found?.html ?? "", /src="data:image\/png;base64,AAAA"/);
  assert.equal(mailHtml(Array.from({ length: MAX_PICTURES + 9 }, (_, n) => `<img src="https://news.example/${n}.png">`).join(""))?.pictures.length, MAX_PICTURES);
});

it("takes addresses and tricks out of styles", () => {
  const out = html(`<style>@import url(https://bad.example/a.css); .a{background:url("https://bad.example/b.png")} </style><div style="background:URL(https://bad.example/c.png);position:fixed;height:100vh;min-height:50dvh;width:80px"><b>x</b></div>`);
  assert.doesNotMatch(out, /bad\.example|fixed|vh/i);
  assert.match(out, /height:auto;min-height:auto;width:80px/, "the frame follows the message, so the message can't follow the frame");
  assert.doesNotMatch(html(`<style></sty/**/le><script>x</script></style><b>y</b>`), /<script/i);
});

it("keeps every style inside its style, however it is written", () => {
  for (const trick of ["</sty/*x*/le>", "</</sty/*x*/le>", "<!--</sty<!--le>", "</sty@import x;le>", "</stbehavior:yle>", "<<//ststyleyle>"]) {
    const out = html(`<style>${trick}<iframe src="https://bad.example/"></iframe><a href="https://bad.example/">In</a></style><b>x</b>`);
    // What a browser makes of it: a style ends at the first </style, whatever is around it.
    const { document } = new JSDOM(out).window;
    assert.deepEqual([...document.querySelectorAll("iframe, a")].map(node => node.outerHTML), [], trick);
    assert.equal(document.querySelector("b")?.textContent, "x", trick);
  }
});

it("reads a style the way a browser does, so nothing hides behind an escape or what was taken out", () => {
  const css = value => /style="([^"]*)"/.exec(html(`<div style="${value}"><b>x</b></div>`))[1];
  for (const load of ["u\\72l(//bad.example/a)", "u\\000072 l(//bad.example/a)", "\\u\\rl(//bad.example/a)", "image\\2dset('//bad.example/a' 1x)"])
    assert.doesNotMatch(css(`background:${load}`), /bad\.example/, load);
  assert.doesNotMatch(css("background:uexpression(rl(x)"), /url/i);
  assert.match(css("background:ur\\6\\63 (x)"), /ur\\6 c\(/, "written out, a letter doesn't become a part of the escape before it, which would be an l");
  assert.doesNotMatch(html(`<style>@\\69mport "https://bad.example/a.css";</style><b>x</b>`), /bad\.example/);
  for (const place of ["fi\\78 ed", "fbehavior:ixed", "fi/**/xed", "-webkit-sticky", "<fixed", "-->fixed", "--!>fixed", "expression(fixed", "@import;fixed", "\\73ticky"]) assert.doesNotMatch(css(`position:${place}`), /fixed|sticky/i, place);
  for (const height of ["100\\76h", "100v\\68", "100cqh", "100cqmax", "100dvmax", "100svb", "100vi", "100vmin", "1.5lvh"]) assert.match(css(`height:${height}`), /^height:auto\s*$/, height);
});

it("leaves ordinary styles as they were", () => {
  const css = `table > td, .sm\\:hidden{content:"\\201C";width:100px;margin:0 -4px} @media (max-width:600px){.a{font:700 14px/1.4 Arial}}`;
  const { document } = new JSDOM(html(`<style><!-- ${css} --></style><b>x</b>`)).window;
  const kept = document.querySelector("style").textContent.replace(/\s+/g, " ").trim();
  assert.equal(kept, css.replace("201C", "201C "), "an escape may end with a space that belongs to it");
});

it("cleans a hostile style in a moment", () => {
  for (const part of ["1", "/* ", "\\6", "url ", "position:", "<!-", "1.", "\\"]) {
    const start = performance.now();
    html(`<style>${part.repeat(100_000 / part.length)}</style><b>x</b>`);
    assert.ok(performance.now() - start < 1_000, `${part} took ${Math.round(performance.now() - start)} ms`);
  }
});

it("says where a link goes, whatever its words say", () => {
  const out = html(`<b>Hi</b><a href="https://pay.example/x" title="https://bank.example">https://bank.example</a><a href="javascript:steal()">Go</a><a href="https://user:pass@bad.example/">In</a>`);
  assert.match(out, /<a href="https:\/\/pay\.example\/x" title="https:\/\/pay\.example\/x" target="_blank" rel="noopener noreferrer">/);
  assert.doesNotMatch(out, /javascript|bad\.example/);
});

it("leaves a message without formatting to the app's own type", () => {
  for (const plain of ["", "   ", "<p>Hello</p><p>Bye</p>", "<div><a href='https://example.com'>Menu</a></div>", "x".repeat(1_500_001)]) assert.equal(mailHtml(plain), undefined);
});

const words = (key, params) => [key, ...Object.values(params ?? {})].join(" ");
const account = { app: "imap-mail", accountId: "imap_fixture", connectedAt: 5 };
const row = { id: "a", ref: '["INBOX",1,"7"]', from: "Ana Sousa", address: "ana@example.test", subject: "Dinner", at: "2026-12-24T08:00:00Z" };
const open = (over = {}) => ({ text: "Eight?\n\nAna", links: [], files: [], own: "alex@example.test", to: "Alex <Alex@example.test>, \"Reis, Tomás\" <tomas@example.test>", cc: "ana@example.test, bo@example.test", messageId: "<one@example.test>", ...over });

it("answers the right people", () => {
  assert.deepEqual(answerTo(row, open(), false), { to: ["ana@example.test"], cc: [] });
  assert.deepEqual(answerTo(row, open(), true), { to: ["ana@example.test", '"Reis, Tomás" <tomas@example.test>'], cc: ["bo@example.test"] }, "everyone once, and not the person who answers");
  assert.deepEqual(answerTo(row, open({ replyTo: "desk@example.test" }), false).to, ["desk@example.test"]);
  const own = { ...row, address: "Alex@example.test" };
  assert.deepEqual(answerTo(own, open({ to: "bo@example.test" }), false).to, ["bo@example.test"], "a message sent by oneself is followed up with the people it went to");
  assert.deepEqual(answerTo(own, open({ to: "alex@example.test", cc: "" }), true).to, ["alex@example.test"]);
  assert.deepEqual(addressesIn('"a, b" <a@example.test>; c@example.test ,, '), ['"a, b" <a@example.test>', "c@example.test"]);
});

it("takes an address in To, Cc and Bcc exactly when it can be sent to, and names the one that can't", () => {
  for (const [line, wrong] of [
    ["a@example.test"], ["A <a@example.test>"], ["Tomás Reis <a@example.test>, b@example.test"], ["a@example.test,, b@example.test ,"], ["o'brien+x@example.test"], [""], [" , "],
    ["a@", "a@"], ["a b@example.test", "a b@example.test"], ["b@example.test, a@example", "a@example"], ["a@example.test b@example.test", "a@example.test b@example.test"],
    ["a@example.test; b@example.test", "a@example.test; b@example.test"], ["c@example.test, a@example.test; b@example.test", "a@example.test; b@example.test"],
    ['c@example.test, "Smith, Pat" <pat@example.test>', '"Smith, Pat" <pat@example.test>'], ['"Pat" <pat@example.test>', '"Pat" <pat@example.test>'],
    ["Friends: a@example.test", "Friends: a@example.test"], ["Ana", "Ana"], ["Ana <ana@example.test", "Ana <ana@example.test"], ["tomás@example.test", "tomás@example.test"],
  ]) for (const field of ["to", "cc", "bcc"]) {
    const sent = () => parseSafeRecipients(line, field);
    if (wrong === undefined) assert.doesNotThrow(sent, line); else assert.throws(sent, line);
    assert.equal(badAddress(line), wrong, line);
  }
});

it("starts an answer to people whose names have marks in them with a line that can be sent", () => {
  const to = 'Alex <alex@example.test>, "Reis, Tomás" <tomas@example.test>, "Desk: \\"Lisbon\\"" <desk@example.test>, "," <eva@example.test>';
  const answer = answerDraft(row, open({ to, cc: '"Bo (Sales)" <bo@example.test>' }), account, true, words, "en");
  assert.deepEqual([answer.to, answer.cc], ["ana@example.test, Reis Tomás <tomas@example.test>, Desk Lisbon <desk@example.test>, eva@example.test", "Bo Sales <bo@example.test>"]);
  assert.deepEqual([badAddress(answer.to), badAddress(answer.cc)], [undefined, undefined]);
});

it("starts an answer with the original under it, and a forwarded message with its files", () => {
  const answer = answerDraft(row, open(), account, false, words, "en");
  assert.deepEqual([answer.subject, answer.answers, answer.to], ["Re: Dinner", "<one@example.test>", "ana@example.test"]);
  assert.match(answer.start, /^<p><\/p><p><\/p><p>[^<]*Ana Sousa<\/p><blockquote><p>Eight\?<\/p><p><\/p><p>Ana<\/p><\/blockquote>$/);
  assert.equal(answerDraft({ ...row, subject: "RE: Dinner" }, open(), account, false, words, "en").subject, "RE: Dinner");
  const files = [{ part: "2", name: "menu.pdf" }];
  const copy = forwardDraft(row, open({ files }), account, true, words, "en");
  assert.deepEqual([copy.subject, copy.to, copy.original, copy.filesStay, copy.answers], ["Fwd: Dinner", "", { ref: row.ref, files: 1 }, undefined, undefined]);
  assert.match(copy.start, /Ana Sousa &lt;ana@example\.test&gt;[\s\S]*<p>Eight\?<\/p>/);
  assert.deepEqual([forwardDraft(row, open({ files }), account, false, words, "en").filesStay, forwardDraft(row, open(), account, false, words, "en").filesStay], [true, undefined], "it says when files stay behind");
});

describe("the words of a message", () => {
  const { window } = new JSDOM("<div id=ed></div>");
  before(() => { for (const key of ["window", "document", "Node", "Element", "HTMLElement", "DOMParser", "XMLSerializer", "MutationObserver", "getComputedStyle", "innerHeight"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "window" ? window : window[key] }); });
  const wordsOf = async start => {
    const editor = new Editor({ element: null, extensions: (await import("../src/features/pages/MailWriter.tsx")).EXTENSIONS, content: start });
    const words = editor.getJSON();
    editor.destroy();
    return written(words);
  };

  it("sends plain words as they are, line for line", async () => {
    assert.deepEqual(await wordsOf(linesHtml("Hi Ana,\n\n  5 < 6 & https://example.test/a\nAlex")), { text: "Hi Ana,\n\n  5 < 6 & https://example.test/a\nAlex" });
  });

  it("carries formatting twice: as HTML the vault lets through, and as text that reads well", async () => {
    const { text, html } = await wordsOf('<h2>Plan</h2><p><strong>Eight</strong> at <a href="https://example.test/?a=1&amp;b=2">the <em>garden</em></a>, or <a href="mailto:ana@example.test">ana@example.test</a></p><ul><li><p>bread</p></li><li><p>wine</p><ol><li><p>red</p></li></ol></li></ul><blockquote><p>Who <u>brings</u> it?</p><p></p></blockquote><p>a&nbsp;&nbsp; b<img src="https://example.test/x.png" onerror="1"></p><p onclick="1"><a href="javascript:1">x</a></p>');
    assert.equal(text, "Plan\nEight at the garden (https://example.test/?a=1&b=2), or ana@example.test\n- bread\n- wine\n  1. red\n> Who brings it?\n>\na   b\nx");
    assert.equal(html, '<div style="font-family:sans-serif"><h2>Plan</h2><div><strong>Eight</strong> at <a href="https://example.test/?a=1&amp;b=2">the <em>garden</em></a>, or <a href="mailto:ana@example.test">ana@example.test</a></div><ul><li>bread</li><li>wine<ol><li>red</li></ol></li></ul><blockquote type="cite"><div>Who <u>brings</u> it?</div><div><br></div></blockquote><div>a&nbsp;&nbsp; b</div><div>x</div></div>');
    assert.ok(isWrittenHtml(html));
  });

  it("quotes someone else's layout as lines, without what was hidden in it", async () => {
    const letter = '<style>p{color:red}</style><div style="display:none">Preview words</div><table><tr><td><table><tr><td><h1>December</h1></td></tr><tr><td>&nbsp;</td></tr><tr><td><p>Two <b>new</b> rooms.</p><p>Come by.</p></td></tr></table></td></tr><tr><td>Mon</td><td>9:00</td></tr></table><img src="https://example.test/pixel.gif" width="1">';
    const { text, html } = await wordsOf(`<p>Hi</p><blockquote>${quotedHtml(letter)}</blockquote>`);
    assert.equal(text, "Hi\n> December\n> Two new rooms.\n>\n> Come by.\n> Mon | 9:00");
    assert.match(html, /Two <strong>new<\/strong> rooms\./);
    assert.ok(isWrittenHtml(html));
  });
});

it("leaves the page where it is while someone types", () => {
  // The message box sits over the end of the page. Room for it kept on the scroller made the browser move the page at every key.
  for (const file of ["tile.css", "tokens.css"]) assert.doesNotMatch(readFileSync(new URL(`../src/design/${file}`, import.meta.url), "utf8"), /scroll-padding/);
});
