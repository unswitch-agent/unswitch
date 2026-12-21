import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createElement } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { initialJavaScriptGzip } from "../scripts/frontend-budget.ts";
import { DeferredMarkdown } from "../src/features/chat/DeferredMarkdown.tsx";

test("startup budget counts shared scripts once across cycles and excludes lazy imports and CSS", () => {
  const chunk = (code, imports = [], isEntry = false) => ({ type: "chunk", code, imports, isEntry, moduleIds: [] });
  const bundle = {
    index: { ...chunk("app()", ["router", "shared"], true), dynamicImports: ["editor"] },
    router: chunk("route()", ["shared"]),
    shared: chunk("shared()", ["router"]),
    extra: chunk("start()", ["shared"], true),
    editor: chunk("editor()"),
    css: { type: "asset" },
  };
  const expected = ["app()", "route()", "shared()", "start()"].reduce((sum, code) => sum + gzipSync(code).length, 0);
  assert.equal(initialJavaScriptGzip(bundle), expected);
  assert.throws(() => initialJavaScriptGzip({}), /No initial/);
  assert.throws(() => initialJavaScriptGzip({ index: bundle.index }), /Missing initial/);
});

test("the initial bundle rejects an eager slide renderer even below the byte limit", () => {
  for (const id of ["src/features/chat/PresentationPreview.tsx", String.raw`C:\project\shared\presentation\slides-content.mjs?commonjs`]) {
    const index = { type: "chunk", code: "start()", isEntry: true, imports: ["shared"], moduleIds: [] };
    const shared = { ...index, isEntry: false, imports: [], dynamicImports: ["preview"] };
    const preview = { ...shared, moduleIds: [id] };
    const bundle = { index, shared, preview };
    assert.doesNotThrow(() => initialJavaScriptGzip(bundle));
    shared.imports.push("preview");
    assert.throws(() => initialJavaScriptGzip(bundle), /Presentation previews must load on demand/);
  }
});

test("a reply shows escaped text immediately and safe formatting when Markdown loads", async () => {
  const text = "**Hello** <img src='invalid'> ![preview](https://example.test/image) [local](/api/reset)";
  const reply = createElement(DeferredMarkdown, { text });
  const fallback = renderToStaticMarkup(reply);
  assert.match(fallback, /\*\*Hello\*\* &lt;img/);
  assert.doesNotMatch(fallback, /<(img|a)\b/);
  const stream = await renderToReadableStream(reply);
  await stream.allReady;
  const formatted = await new Response(stream).text();
  assert.match(formatted, /<strong>Hello<\/strong>/);
  assert.doesNotMatch(formatted, /<(img|a)\b/);
});
