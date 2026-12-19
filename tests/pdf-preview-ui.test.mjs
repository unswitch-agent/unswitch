import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

function setupDom(width = 1280) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  });

  const keys = [
    "window",
    "document",
    "Element",
    "DocumentFragment",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLDivElement",
    "HTMLImageElement",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "CustomEvent",
    "Event",
    "MouseEvent",
    "KeyboardEvent",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ];
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { configurable: true, value: window[k] });
  }
  const savedCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const savedRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const savedFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const created = [];
  const revoked = [];
  let seq = 0;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: () => {
      const url = `blob:http://localhost/pdf-${++seq}`;
      created.push(url);
      return url;
    },
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: (url) => {
      revoked.push(url);
    },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const cleanup = () => {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete globalThis[k];
    }
    if (savedCreateObjectURL) Object.defineProperty(URL, "createObjectURL", savedCreateObjectURL);
    else delete URL.createObjectURL;
    if (savedRevokeObjectURL) Object.defineProperty(URL, "revokeObjectURL", savedRevokeObjectURL);
    else delete URL.revokeObjectURL;
    if (savedFetch) Object.defineProperty(globalThis, "fetch", savedFetch);
    else delete globalThis.fetch;
    window.close();
  };

  return { window, created, revoked, cleanup };
}

async function flushUi(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function pdfArtifact(overrides = {}) {
  return {
    id: "art_1111111111111111",
    kind: "file",
    chatId: "chat-1",
    projectId: null,
    title: "form-filled.pdf",
    createdAt: Date.now(),
    file: { source: "generated", bytes: 42_000, mime: "application/pdf", pdfForm: true },
    ...overrides,
  };
}

for (const width of [1280, 360]) {
  test(`SavedFilePreview renders paginated PDF PNG previews and revokes object URLs at ${width}px`, async () => {
    const { window, created, revoked, cleanup } = setupDom(width);
    const { createRoot } = await import("react-dom/client");
    const { Tooltip } = await import("radix-ui");
    const { SavedFilePreview } = await import("../src/features/files/SavedFilePreview.tsx");
    const requestedUrls = [];

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async (input) => {
        requestedUrls.push(String(input));
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { "Content-Type": "image/png", "X-Pdf-Page-Count": "2" },
        });
      },
    });

    const container = window.document.getElementById("root");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(el(Tooltip.Provider, null, el(SavedFilePreview, { artifact: pdfArtifact() })));
      });
      await flushUi();

      const img = container.querySelector("img");
      assert.ok(img, "expected rasterized PDF img element");
      assert.equal(img.getAttribute("src"), created[0]);
      assert.match(img.getAttribute("alt") ?? "", /page 1 of 2/i);
      assert.match(container.textContent ?? "", /Page 1 of 2/);
      assert.ok(requestedUrls[0]?.endsWith("/api/artifacts/art_1111111111111111/pdf-preview?page=1"));

      const prevBtn = container.querySelector('button[aria-label="Previous page"]');
      const nextBtn = container.querySelector('button[aria-label="Next page"]');
      assert.ok(prevBtn?.disabled);
      assert.ok(nextBtn && !nextBtn.disabled);

      await act(async () => {
        nextBtn.click();
      });
      await flushUi();

      assert.match(container.textContent ?? "", /Page 2 of 2/);
      assert.equal(container.querySelector("img")?.getAttribute("src"), created[1]);
      assert.ok(requestedUrls[1]?.endsWith("/api/artifacts/art_1111111111111111/pdf-preview?page=2"));
      assert.deepEqual(revoked, [created[0]]);

      const prevBtn2 = container.querySelector('button[aria-label="Previous page"]');
      await act(async () => {
        prevBtn2.click();
      });
      await flushUi();

      assert.match(container.textContent ?? "", /Page 1 of 2/);
      assert.ok(revoked.includes(created[1]));

      await act(async () => {
        root.unmount();
      });
      assert.ok(revoked.includes(created[2]));
    } finally {
      cleanup();
    }
  });
}

test("SavedFilePreview handles password-protected PDFs, retry recovery, oversized PDFs, binary files, and text files", async () => {
  const { window, cleanup } = setupDom(360);
  const { createRoot } = await import("react-dom/client");
  const { Tooltip } = await import("radix-ui");
  const { SavedFilePreview } = await import("../src/features/files/SavedFilePreview.tsx");

  const container = window.document.getElementById("root");
  const root = createRoot(container);
  try {
    // 1. Password-protected PDF
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => new Response(JSON.stringify({ code: "password-protected", error: "Locked" }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      }),
    });
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(SavedFilePreview, { artifact: pdfArtifact({ id: "art_2222222222222222" }) })));
    });
    await flushUi();
    assert.match(container.textContent ?? "", /password-protected/i);
    assert.equal(container.querySelector("button"), null);

    // 2. Transient server failure followed by successful retry
    let attempts = 0;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response("error", { status: 500 });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 200,
          headers: { "Content-Type": "image/png", "X-Pdf-Page-Count": "1" },
        });
      },
    });
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(SavedFilePreview, { artifact: pdfArtifact({ id: "art_3333333333333333" }) })));
    });
    await flushUi();
    assert.match(container.textContent ?? "", /preview could not be loaded/i);
    const retryBtn = [...container.querySelectorAll("button")].find((b) => /try again/i.test(b.textContent ?? ""));
    assert.ok(retryBtn, "expected Try again button");
    await act(async () => {
      retryBtn.click();
    });
    await flushUi();
    assert.ok(container.querySelector("img"), "expected PDF preview image after retry");
    assert.equal(container.querySelector('button[aria-label="Next page"]'), null, "single-page PDF hides pager");

    // 3. Oversized PDF (> 20 MiB) falls back to download hint without fetching
    let fetchedOversized = false;
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => {
        fetchedOversized = true;
        return new Response("", { status: 500 });
      },
    });
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(SavedFilePreview, {
        artifact: pdfArtifact({
          id: "art_4444444444444444",
          file: { source: "upload", bytes: 21 * 1024 * 1024, mime: "application/pdf" },
        }),
      })));
    });
    await flushUi();
    assert.equal(fetchedOversized, false);
    assert.match(container.textContent ?? "", /Save a copy to open this file in another app/i);

    // 4. Non-PDF binary attachment falls back to download hint
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(SavedFilePreview, {
        artifact: pdfArtifact({
          id: "art_5555555555555555",
          title: "archive.bin",
          file: { source: "upload", bytes: 512, mime: "application/octet-stream" },
        }),
      })));
    });
    await flushUi();
    assert.match(container.textContent ?? "", /Save a copy to open this file in another app/i);

    // 5. Plain text file still previews inline
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => new Response("Hello notes", { status: 200, headers: { "Content-Type": "text/plain" } }),
    });
    await act(async () => {
      root.render(el(Tooltip.Provider, null, el(SavedFilePreview, {
        artifact: pdfArtifact({
          id: "art_6666666666666666",
          title: "notes.txt",
          file: { source: "upload", bytes: 11, mime: "text/plain" },
        }),
      })));
    });
    await flushUi();
    assert.equal(container.querySelector("pre")?.textContent, "Hello notes");

    await act(async () => {
      root.unmount();
    });
  } finally {
    cleanup();
  }
});
