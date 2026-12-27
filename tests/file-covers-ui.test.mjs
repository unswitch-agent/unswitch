// Covers of saved files: which ones show what is in the file, when they ask for it, and what stays a drawing.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

describe("covers of saved files", () => {
  let window, root, FileCover, FileCovers, requests, answer, size, seen, drawn, urls, busy, most, serial = 0;

  before(async () => {
    ({ window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true }));
    for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle",
      "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    URL.createObjectURL = blob => { const url = `blob:http://localhost/${++serial}`; urls.set(url, blob); return url; };
    URL.revokeObjectURL = url => { urls.delete(url); };
    globalThis.fetch = async (url, { signal }) => {
      requests.push(String(url));
      most = Math.max(most, ++busy);
      await new Promise(done => setTimeout(done, 5));
      busy--;
      signal.throwIfAborted();
      return answer(String(url));
    };
    // jsdom neither lays out nor decodes, so these say what is in view and how large a picture is.
    globalThis.IntersectionObserver = class {
      constructor(tell) { this.tell = tell; }
      observe(node) { this.node = node; seen.set(node, () => this.tell([{ isIntersecting: true }])); }
      disconnect() { seen.delete(this.node); }
    };
    globalThis.Image = class { get naturalWidth() { return size[0]; } get naturalHeight() { return size[1]; } set src(_url) { setTimeout(() => size[0] ? this.onload() : this.onerror(), 0); } };
    window.HTMLCanvasElement.prototype.getContext = function () { return { drawImage: (_image, ...at) => drawn.push(at.map(Math.round)) }; };
    window.HTMLCanvasElement.prototype.toBlob = function (done, type) { done(new Blob([`${this.width}x${this.height}`], { type })); };
    ({ FileCover, FileCovers } = await import("../src/features/files/FileCover.tsx"));
    const { createRoot } = await import("react-dom/client");
    root = createRoot(document.querySelector("#root"));
  });
  beforeEach(() => { requests = []; seen = new Map(); drawn = []; urls = new Map(); busy = most = 0; size = [4000, 3000]; answer = () => new Response("bytes"); });
  afterEach(() => act(async () => root.render(null)));
  after(async () => { await act(async () => root.unmount()); window.close(); });

  const file = (id, title, { mime = "application/octet-stream", bytes = 5 } = {}) => ({ id, kind: "file", chatId: "chat_1", projectId: null, title, createdAt: 1, file: { source: "upload", bytes, mime } });
  const show = (...files) => act(async () => root.render(files.map(artifact => el(FileCover, { key: artifact.id, artifact }))));
  const rest = () => act(() => new Promise(done => setTimeout(done, 60)));
  const look = async () => { for (const tell of seen.values()) tell(); await rest(); };
  const pictures = () => [...document.querySelectorAll("img")];

  it("shows the photo itself once it comes into view, as a small copy", async () => {
    await show(file("photo", "Alfama.JPG"));
    await rest();
    assert.deepEqual([requests, pictures().length], [[], 0], "nothing is loaded for a cover that is out of view");
    await look();
    assert.deepEqual(requests, ["/api/artifacts/photo/download"]);
    const [picture] = pictures();
    assert.equal(await urls.get(picture.src).text(), "640x480");
    assert.equal(document.querySelector(".uc-sketch"), null, "the drawing is gone");
    assert.equal(urls.size, 1, "the large copy is let go");
    await show();
    assert.equal(urls.size, 0);

    await show(file("photo", "Alfama.JPG"));
    await look();
    assert.deepEqual([requests.length, pictures().length], [1, 1], "it is kept for the next time");
  });

  it("shows the top of a PDF's first page", async () => {
    size = [1000, 1400];
    await show(file("paper", "Lease.pdf"));
    await look();
    assert.deepEqual(requests, ["/api/artifacts/paper/pdf-preview?page=1"]);
    assert.ok(pictures()[0].classList.contains("object-top"));
  });

  it("takes only a part of a very long picture, from its middle", async () => {
    size = [600, 9000];
    await show(file("long", "receipt.png"));
    await look();
    assert.deepEqual(drawn, [[0, 3600, 600, 1800, 0, 0, 480, 1440]]);
  });

  it("keeps the drawing for everything else, and asks for nothing", async () => {
    await show(file("a", "tram.mp4"), file("b", "drawing.svg", { mime: "image/svg+xml" }), file("c", "data.zip"), file("d", "huge.png", { bytes: 21 * 1024 * 1024 }));
    await look();
    assert.deepEqual([requests, pictures().length, document.querySelectorAll(".uc-sketch").length], [[], 0, 4]);
  });

  it("keeps the drawing for a file that can't be shown, and doesn't ask again", async t => {
    for (const [name, set] of [["damaged", () => { size = [0, 0]; }], ["far-too-large-once-open", () => { size = [30_000, 30_000]; }], ["locked", () => { answer = () => Response.json({ code: "password-protected" }, { status: 422 }); }]]) await t.test(name, async () => {
      set();
      const one = file(name, name === "locked" ? "locked.pdf" : `${name}.png`);
      requests = [];
      for (let i = 0; i < 2; i++) { await show(one); await look(); assert.equal(pictures().length, 0); assert.ok(document.querySelector(".uc-sketch")); await show(); }
      assert.deepEqual([requests.length, drawn.length, urls.size], [1, 0, 0]);
    });
    await t.test("but does after a server that was away", async () => {
      size = [40, 30];
      answer = () => new Response("", { status: 503 });
      await show(file("later", "later.png")); await look(); await show();
      answer = () => new Response("bytes");
      await show(file("later", "later.png")); await look();
      assert.equal(await urls.get(pictures()[0].src).text(), "40x30", "a small picture isn't made larger");
    });
  });

  it("loads two at a time, and none for a page that was left", async () => {
    const many = Array.from({ length: 7 }, (_, i) => file(`many-${i}`, `${i}.png`));
    await show(...many);
    await look();
    await rest();
    assert.deepEqual([requests.length, most, pictures().length], [7, 2, 7]);

    requests = [];
    await show(...many.map(one => ({ ...one, id: `${one.id}-left` })));
    for (const tell of seen.values()) tell();
    await show();
    await rest();
    assert.ok(requests.length <= 2, `${requests.length} were asked for`);
  });

  it("shows them on Start too, with the name below", async () => {
    await act(async () => root.render(el(FileCovers, { columns: 2, files: [file("start", "Alfama.png"), file("other", "data.zip")] })));
    await look();
    assert.deepEqual([...document.querySelectorAll("li")].map(node => [node.querySelector("bdi").textContent, node.querySelectorAll("img").length]), [["Alfama.png", 1], ["data.zip", 0]]);
  });
});
