// Saved pictures, recordings and videos the browser can show. The kind comes from this list, never from the type a
// sender claimed, and the bytes only ever reach an image, audio or video element, which can't run anything.
import type { Artifact } from "@shared/types";
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";

const TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", weba: "audio/webm",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", ogv: "video/ogg",
} as const;
type MediaType = (typeof TYPES)[keyof typeof TYPES];
const known = Object.values(TYPES);
const isKey = (value: string): value is keyof typeof TYPES => Object.hasOwn(TYPES, value);

export function typeByName(name: string): MediaType | undefined {
  const ending = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase() ?? "";
  return isKey(ending) ? TYPES[ending] : undefined;
}

export function mediaType({ title, file }: Artifact): MediaType | undefined {
  if (!file) return undefined;
  const claimed = file.mime.split(";")[0]?.trim().toLowerCase();
  return known.find(type => type === claimed) ?? typeByName(title);
}

/** Larger recordings and videos wait for a press, so opening a dock on a phone doesn't download them all. */
const LOAD_AT_ONCE = 8 * 1024 * 1024;

export function useFileUrl(artifact: Artifact, type: MediaType) {
  const { id } = artifact;
  const [wanted, setWanted] = useState(type.startsWith("image/") || (artifact.file?.bytes ?? 0) <= LOAD_AT_ONCE);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    let made: string | null = null;
    void (async () => {
      try {
        const res = await apiFetch(`/api/artifacts/${encodeURIComponent(id)}/download`, { method: "POST", signal: controller.signal });
        if (!res.ok) throw new Error();
        const bytes = await res.arrayBuffer();
        if (controller.signal.aborted) return;
        made = URL.createObjectURL(new Blob([bytes], { type }));
        setUrl(made);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => { controller.abort(); if (made) URL.revokeObjectURL(made); };
  }, [id, type, wanted]);
  return { url, wanted, failed, load: useCallback(() => setWanted(true), []), fail: useCallback(() => setFailed(true), []) };
}
