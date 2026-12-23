// Saved pictures, recordings and videos: which ones are shown, what they may be shown as, and playback.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as el } from "react";

describe("saved media", () => {
  let window, root, app, SavedFilePreview, AudioPlayer, mediaType, blobs, revoked, requests, status;

  before(async () => {
    ({ window } = new JSDOM('<div id="root"></div><div role="dialog"></div>', { url: "http://localhost/", pretendToBeVisual: true }));
    for (const key of ["window", "document", "Element", "DocumentFragment", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Node", "NodeFilter", "MutationObserver",
      "CustomEvent", "Event", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage"]) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    URL.createObjectURL = blob => { blobs.push(blob); return `blob:http://localhost/${blobs.length}`; };
    URL.revokeObjectURL = url => { revoked.push(url); };
    globalThis.fetch = async url => { requests.push(String(url)); return new Response("bytes", { status }); };
    // jsdom has no player. This one only keeps the state the page reads.
    const playing = new WeakSet();
    const { prototype } = window.HTMLMediaElement;
    Object.defineProperty(prototype, "paused", { get() { return !playing.has(this); } });
    prototype.play = async function () { playing.add(this); };
    prototype.pause = function () { playing.delete(this); };
    Object.defineProperty(prototype, "currentTime", { configurable: true, writable: true, value: 0 });
    ({ useApp: app } = await import("../src/lib/store.ts"));
    ({ SavedFilePreview } = await import("../src/features/files/SavedFilePreview.tsx"));
    ({ AudioPlayer } = await import("../src/features/chat/AudioPlayer.tsx"));
    ({ mediaType } = await import("../src/features/files/media-file.ts"));
    const { createRoot } = await import("react-dom/client");
    root = createRoot(document.querySelector("#root"));
  });
  beforeEach(() => { blobs = []; revoked = []; requests = []; status = 200; app.setState(s => ({ voiceFor: null, settings: { ...s.settings, locale: "en" } })); });
  afterEach(() => act(async () => root.render(null)));
  after(async () => { await act(async () => root.unmount()); window.close(); });

  const file = (title, mime, bytes = 5) => ({ id: "art_1111111111111111", kind: "file", chatId: "chat_1", projectId: null, title, createdAt: 1, file: { source: "upload", bytes, mime } });
  const until = async (check, what) => {
    for (const end = Date.now() + 5_000; Date.now() < end;) { await act(() => new Promise(done => setTimeout(done, 5))); if (check()) return; }
    assert.fail(`timed out waiting for ${what}`);
  };
  const $ = selector => document.querySelector(selector);

  it("shows only kinds on its own list, whatever the sender called them", () => {
    for (const [title, mime, expected] of [["Photo.PNG", "application/octet-stream", "image/png"], ["clip", "video/mp4; codecs=avc1", "video/mp4"], ["talk.m4a", "", "audio/mp4"],
      ["drawing.svg", "image/svg+xml", undefined], ["page.html", "text/html", undefined], ["paper.pdf", "application/pdf", undefined], ["constructor", "", undefined], ["a.constructor", "", undefined]]) {
      assert.equal(mediaType(file(title, mime)), expected, title);
    }
  });

  it("shows a picture as a picture and lets go of it afterwards", async () => {
    await act(async () => root.render(el(SavedFilePreview, { artifact: file("Alfama.jpg", "text/html") })));
    await until(() => $("img"), "the picture");
    assert.equal(blobs[0].type, "image/jpeg", "the type is ours, not the sender's");
    assert.equal($("img").alt, "Alfama.jpg");
    assert.equal(requests.length, 1);
    await act(async () => root.render(null));
    assert.deepEqual(revoked, ["blob:http://localhost/1"]);
  });

  it("waits for a press before loading a large video, and explains one it can't play", async () => {
    await act(async () => root.render(el(SavedFilePreview, { artifact: file("tram.mp4", "video/mp4", 24_000_000) })));
    await until(() => $("#root button"), "the button");
    assert.match($("#root button").textContent, /^Load 22\.9 MB$/);
    assert.equal(requests.length, 0);
    await act(async () => $("#root button").click());
    await until(() => $("video"), "the video");
    await act(async () => $("video").dispatchEvent(new window.Event("error")));
    assert.match(document.body.textContent, /Save a copy/);
  });

  it("says so when the file can't be read", async () => {
    status = 404;
    await act(async () => root.render(el(SavedFilePreview, { artifact: file("song.mp3", "audio/mpeg") })));
    await until(() => /could not be loaded/.test(document.body.textContent), "the message");
  });

  it("continues from the same place when a recording's address runs out", async () => {
    let expired = 0;
    const player = src => root.render(el(AudioPlayer, { src, onExpired: () => { expired++; } }));
    await act(async () => player("/one"));
    const audio = $("audio");
    await audio.play();
    audio.currentTime = 42;
    await act(async () => audio.dispatchEvent(new window.Event("error")));
    assert.equal(expired, 1);
    audio.pause();
    audio.currentTime = 0;
    await act(async () => player("/two"));
    assert.equal(audio.paused, false);
    await act(async () => audio.dispatchEvent(new window.Event("loadedmetadata")));
    assert.equal(audio.currentTime, 42);
  });

  it("plays one thing at a time and goes quiet behind Voice Mode", async () => {
    await act(async () => root.render(el("div", {}, el(AudioPlayer, { src: "/one" }), el(AudioPlayer, { src: "/two" }))));
    const [one, two] = document.querySelectorAll("audio");
    await one.play();
    await two.play();
    await act(async () => two.dispatchEvent(new window.Event("play")));
    assert.deepEqual([one.paused, two.paused], [true, false]);
    await act(async () => app.setState({ voiceFor: "chat_1" }));
    assert.equal(two.paused, true);
  });
});
