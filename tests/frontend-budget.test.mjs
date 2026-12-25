import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createElement, Suspense } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { earlyTexts, initialJavaScriptGzip } from "../scripts/frontend-budget.ts";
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

test("startup code can't use a text that loads after it, by name or by its beginning", () => {
  const chunk = (code, id = "/app/src/app/Shell.tsx") => ({ type: "chunk", code: "", imports: [], moduleIds: [], isEntry: false, modules: { [id]: { code } } });
  const later = ["settings.title", "errors.offline", "errors.expired", "notes.empty"];
  const bundle = {
    index: { ...chunk('t("nav.today"); t("settings.title")'), isEntry: true, imports: ["shared", "words"] },
    shared: chunk("t(`errors.${code}`)", String.raw`C:\app\src\lib\api.ts`),
    words: chunk('({ "notes.empty": "Nothing yet" })', "/app/src/locales/en/startup.ts"),
    page: chunk('t("notes.empty")'),
  };
  assert.deepEqual(earlyTexts(bundle, later), ["settings.title", "errors.offline", "errors.expired"]);
});

test("a page that loads later waits for its texts", async () => {
  const { lazyImport } = await import("../src/design/ErrorBoundary.tsx");
  const { t } = await import("../src/lib/i18n.ts");
  const Page = lazyImport(async () => ({ Page: () => createElement("p", null, t("settings.title")) }), module => module.Page);
  const stream = await renderToReadableStream(createElement(Suspense, { fallback: null }, createElement(Page)));
  await stream.allReady;
  assert.match(await new Response(stream).text(), /<p>[^<]+<\/p>/);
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
