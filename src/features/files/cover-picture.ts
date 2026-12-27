// A small picture of what is in a saved file, for its cover: the photo itself, or the first page of a PDF. Everything else keeps its drawing.
// The bytes come the way they do for the open file, and only ever reach an image element, which can't run anything.
import type { Artifact } from "@shared/types";
import { type RefObject, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { mediaType } from "./media-file";

/** The shorter side in pixels, which is enough for a cover on a sharp screen. */
const SIDE = 480;
/** The longer side is at most this many times the shorter one. A cover shows no more of a very long picture. */
const LONGEST = 3;
/** A larger file keeps its drawing, so looking through files on a phone doesn't load hundreds of megabytes. */
const MOST_BYTES = 20 * 1024 * 1024;
/** A picture can be small as a file and still fill the memory once it is open. Its size is known before that. */
const MOST_PIXELS = 64_000_000;
const AT_ONCE = 2, KEPT = 200;

/** What was made, and null for a file that has no picture to show, so it isn't asked for again. */
const made = new Map<string, Blob | null>();
const waiting: (() => void)[] = [];
let running = 0;

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running < AT_ONCE) running++; else await new Promise<void>(go => { waiting.push(go); });
  try { return await work(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
}

interface Source { key: string; path: string; type: string; page: boolean }
/** Where the picture of a file comes from. Undefined when it has none. */
function sourceOf(artifact: Artifact): Source | undefined {
  const { file } = artifact;
  if (!file || file.bytes > MOST_BYTES) return undefined;
  const { id, title } = artifact, at = `/api/artifacts/${encodeURIComponent(id)}`, key = `${id} ${file.sha256 ?? ""}`, type = mediaType(artifact);
  if (type?.startsWith("image/")) return { key, path: `${at}/download`, type, page: false };
  return !type && /\.pdf$/i.test(title.trim()) ? { key, path: `${at}/pdf-preview?page=1`, type: "image/png", page: true } : undefined;
}

async function shrink(bytes: Blob, page: boolean): Promise<Blob | null> {
  const url = URL.createObjectURL(bytes), image = new Image();
  try {
    await new Promise<void>((done, fail) => { image.onload = () => done(); image.onerror = () => fail(new Error("Not a picture")); image.src = url; });
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h || w * h > MOST_PIXELS) return null;
    const wide = Math.min(w, h * LONGEST), high = Math.min(h, w * LONGEST), scale = Math.min(1, SIDE / Math.min(wide, high));
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: Math.max(1, Math.round(wide * scale)), height: Math.max(1, Math.round(high * scale)) });
    const pen = canvas.getContext("2d");
    if (!pen) return null;
    pen.imageSmoothingQuality = "high";
    // A page begins at its top. Anything else is shown from the middle.
    pen.drawImage(image, (w - wide) / 2, page ? 0 : (h - high) / 2, wide, high, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>(done => canvas.toBlob(done, "image/webp", 0.86));
  } finally { URL.revokeObjectURL(url); }
}

async function pictureOf({ key, path, type, page }: Source, signal: AbortSignal): Promise<Blob | null> {
  const known = made.get(key);
  if (known !== undefined) return known;
  return inTurn(async () => {
    // It may have left the page while it waited.
    signal.throwIfAborted();
    const res = await apiFetch(path, { method: "POST", signal });
    if (!res.ok && (res.status >= 500 || res.status === 408)) return null;
    const bytes = res.ok ? await res.arrayBuffer() : null;
    const picture = bytes && await shrink(new Blob([bytes], { type }), page).catch(() => null);
    made.set(key, picture);
    for (const old of made.keys()) { if (made.size <= KEPT) break; made.delete(old); }
    return picture;
  });
}

/** The address of a small picture of the file, once `box` has come into view and the picture is there. Until then, and for a file without one, null. */
export function useCoverPicture(artifact: Artifact, box: RefObject<Element | null>): string | null {
  const [url, setUrl] = useState<string | null>(null);
  // The same file comes as a new object with every update from the server, so this follows what is in it.
  const { key, path, type, page } = sourceOf(artifact) ?? {};
  useEffect(() => {
    const el = box.current;
    if (key === undefined || path === undefined || type === undefined || page === undefined || !el) return;
    const left = new AbortController();
    let shown: string | null = null;
    const near = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      near.disconnect();
      void pictureOf({ key, path, type, page }, left.signal).then(picture => {
        if (!picture || left.signal.aborted) return;
        shown = URL.createObjectURL(picture);
        setUrl(shown);
      }, () => { /* The file could not be read now, so the drawing stays. */ });
    }, { rootMargin: "200px" });
    near.observe(el);
    return () => { near.disconnect(); left.abort(); if (shown) URL.revokeObjectURL(shown); setUrl(null); };
  }, [key, path, type, page, box]);
  return url;
}
