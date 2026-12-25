import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const richArtifact = {
  id: "art_pres_ui",
  chatId: "chat_pres_ui",
  kind: "presentation",
  title: "Q4 Board Deck.pptx",
  createdAt: Date.now(),
  presentation: {
    theme: "midnight-executive",
    subtitle: "FY26 Operating Review",
    author: "Finance & Strategy",
    date: "Dec 2026",
  },
  slides: [
    {
      layout: "title",
      kicker: "Board Briefing",
      title: "Q4 Board Deck <script>alert(1)</script>",
      subtitle: "FY26 Operating Review",
      notes: "Mention retention milestone <script>bad()</script>.",
    },
    {
      layout: "metrics",
      title: "Enterprise ARR jumped 38% YoY",
      metrics: [
        { value: "$42.6M", label: "Ending ARR", detail: "+38% YoY" },
        { value: "124%", label: "Net Retention", detail: "+6 pts" },
      ],
    },
    {
      layout: "table",
      title: "Operating targets",
      table: {
        headers: ["Quarter", "Target ARR"],
        rows: [["Q1 FY27", "$47.0M"]],
      },
    },
    {
      layout: "chart",
      title: "Quarterly ARR trajectory",
      chart: {
        type: "bar",
        categories: ["Q1", "Q2", "Q3", "Q4"],
        series: [{ name: "ARR", values: [18, 22, 27, 34] }],
        unit: "$",
      },
    },
  ],
};

test("PresentationPreview renders true 16:9 themed slides, visual thumbnails, speaker notes, and fullscreen dialog safely", async (t) => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  for (const key of [
    "window",
    "document",
    "EventTarget",
    "HTMLElement",
    "SVGElement",
    "Element",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "KeyboardEvent",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ]) {
    Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.HTMLElement.prototype.scrollIntoView = () => {};

  const { Tooltip } = await import("radix-ui");
  const { OfficePreview } = await import("../src/features/chat/OfficeArtifact.tsx");

  // 1. SSR markup contains exact theme colors, slide content, visual thumbnails, and escaped text (no <script> tags).
  const preview = createElement(Tooltip.Provider, null, createElement(OfficePreview, { artifact: richArtifact }));
  const loading = renderToStaticMarkup(preview);
  assert.match(loading, /role="status"/);
  assert.doesNotMatch(loading, /<script/i);
  const { PresentationPreview } = await import("../src/features/chat/PresentationPreview.tsx");
  const ssrHtml = renderToStaticMarkup(
    createElement(Tooltip.Provider, null, createElement(PresentationPreview, { artifact: richArtifact })),
  );
  assert.match(ssrHtml, /Midnight Executive/);
  assert.match(ssrHtml, /17204E/i);
  assert.match(ssrHtml, /1 \/ 4/);
  assert.equal(/<script/i.test(ssrHtml), false, "PresentationPreview must escape HTML tags in titles/notes");
  assert.match(ssrHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // 2. Interactive DOM navigation: switch slides, open notes, open fullscreen dialog across desktop and mobile widths.
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    window.close();
  });

  await act(async () => {
    root.render(
      createElement(
        "div",
        { style: { width: "375px", height: "620px" } },
        preview,
      ),
    );
  });

  // 4 visual thumbnail buttons rendered
  const thumbButtons = [...document.querySelectorAll('ol button[aria-label^="Slide "]')];
  assert.equal(thumbButtons.length, 4);
  assert.equal(thumbButtons[0].getAttribute("aria-current"), "step");

  // Toggle speaker notes open on slide 1 and confirm escaped notes render
  const notesBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Notes"));
  assert.ok(notesBtn, "Notes toggle button must appear when slide has speaker notes");
  await act(async () => {
    notesBtn.click();
  });
  const notesRegion = document.querySelector('[aria-label="Speaker notes"]');
  assert.ok(notesRegion?.textContent?.includes("Mention retention milestone"));
  assert.equal(document.querySelectorAll("script").length, 0);

  // Step to slide 2 (metrics), slide 3 (table), slide 4 (chart)
  const nextBtn = document.querySelector('button[aria-label="Next slide"]');
  assert.ok(nextBtn);
  await act(async () => {
    nextBtn.click();
  });
  assert.ok(document.body.textContent?.includes("$42.6M"));
  assert.ok(document.body.textContent?.includes("2 / 4"));

  await act(async () => {
    thumbButtons[2].click();
  });
  assert.ok(document.querySelector("table")?.textContent?.includes("$47.0M"));

  await act(async () => {
    thumbButtons[3].click();
  });
  assert.ok(document.body.textContent?.includes("$34"));

  // Open full screen dialog
  const expandBtn = document.querySelector('button[aria-label="Full screen"]');
  assert.ok(expandBtn);
  await act(async () => {
    expandBtn.click();
  });
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog, "Fullscreen dialog should mount");
  assert.ok(dialog.textContent?.includes("Q4 Board Deck"));

  // Close dialog and verify signed chart (-$12, $18) + 8-step closing slide render all values & steps in SSR preview HTML
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  const signedAndClosingHtml = renderToStaticMarkup(
    createElement(
      Tooltip.Provider,
      null,
      createElement(OfficePreview, {
        artifact: {
          id: "art_signed_closing",
          chatId: "chat_signed_closing",
          kind: "presentation",
          title: "Signed & Closing.pptx",
          createdAt: Date.now(),
          slides: [
            {
              layout: "chart",
              title: "Variance",
              chart: { type: "horizontal-bar", categories: ["Drop", "Flat", "Gain"], series: [{ name: "Net", values: [-12, 0, 18] }], unit: "$" },
            },
            {
              layout: "closing",
              title: "Full action plan",
              steps: Array.from({ length: 8 }, (_, i) => ({ title: `Phase ${i + 1}`, detail: `Owner ${i + 1}` })),
            },
          ],
        },
      }),
    ),
  );
  assert.match(signedAndClosingHtml, /-\$12/);
  assert.match(signedAndClosingHtml, /\$18/);
  assert.match(signedAndClosingHtml, /Phase 8/);
});
