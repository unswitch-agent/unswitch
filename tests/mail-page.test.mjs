// A message shown with its own formatting, and how an answer to it starts. Both take text a stranger wrote.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { mailHtml } from "../server/pages/mail-html.ts";
import { MAX_PICTURES } from "../shared/page-changes.ts";
import { addressesIn, answerDraft, answerTo, forwardDraft, looksLikeAddress } from "../src/features/pages/mailDraft.ts";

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
  assert.deepEqual(["a@example.test", "A <a@example.test>", "a@", "a b@example.test", "a@example.test, b@example.test"].map(looksLikeAddress), [true, true, false, false, false]);
});

it("starts an answer with the original under it, and a forwarded message with its files", () => {
  const answer = answerDraft(row, open(), account, false, words, "en");
  assert.deepEqual([answer.subject, answer.answers, answer.to], ["Re: Dinner", "<one@example.test>", "ana@example.test"]);
  assert.match(answer.text, /^\n\n[^\n]*Ana Sousa\n> Eight\?\n>\n> Ana$/);
  assert.equal(answerDraft({ ...row, subject: "RE: Dinner" }, open(), account, false, words, "en").subject, "RE: Dinner");
  const files = [{ part: "2", name: "menu.pdf" }];
  const copy = forwardDraft(row, open({ files }), account, true, words, "en");
  assert.deepEqual([copy.subject, copy.to, copy.original, copy.filesStay, copy.answers], ["Fwd: Dinner", "", { ref: row.ref, files: 1 }, undefined, undefined]);
  assert.match(copy.text, /Ana Sousa <ana@example\.test>[\s\S]*Eight\?/);
  assert.deepEqual([forwardDraft(row, open({ files }), account, false, words, "en").filesStay, forwardDraft(row, open(), account, false, words, "en").filesStay], [true, undefined], "it says when files stay behind");
});

it("leaves the page where it is while someone types", () => {
  // The message box sits over the end of the page. Room for it kept on the scroller made the browser move the page at every key.
  for (const file of ["tile.css", "tokens.css"]) assert.doesNotMatch(readFileSync(new URL(`../src/design/${file}`, import.meta.url), "utf8"), /scroll-padding/);
});
