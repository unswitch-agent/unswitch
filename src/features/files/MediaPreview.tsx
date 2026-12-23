import type { Artifact } from "@shared/types";
import { useRef } from "react";
import { Button, Spinner } from "@/design/ui";
import { AudioPlayer } from "@/features/chat/AudioPlayer";
import { pauseOthers, useQuietBehindVoice } from "@/features/chat/media";
import { fileSize } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { useFileUrl, type mediaType } from "./media-file";

/** A saved picture, recording or video. */
export function MediaPreview({ artifact, type }: { artifact: Artifact; type: NonNullable<ReturnType<typeof mediaType>> }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const { url, wanted, failed, load, fail } = useFileUrl(artifact, type);
  useQuietBehindVoice(video);
  const { title, file } = artifact;
  if (failed) return <p role="status" className="p-4 text-sm text-ink-2">{t("files.previewUnavailable")} {t("files.previewDownload")}</p>;
  if (!wanted) return <div className="grid h-full min-h-40 place-items-center p-4"><Button className="min-h-11" onClick={load}>{t("files.loadMedia", { size: fileSize(file?.bytes ?? 0) })}</Button></div>;
  if (!url) return <p role="status" className="flex items-center justify-center gap-2 p-8 text-sm text-ink-2"><Spinner className="size-4" />{t("files.previewLoading")}</p>;
  if (type.startsWith("audio/")) return <div className="p-4 sm:p-6"><AudioPlayer src={url} onExpired={fail} preload="metadata" className="w-full" aria-label={t("artifact.playAudio", { title })} /></div>;
  return (
    <div className="grid h-full min-h-0 place-items-center overflow-auto bg-sunken/40 p-3">
      {type.startsWith("video/")
        ? <video ref={video} controls playsInline preload="metadata" src={url} onPlay={e => pauseOthers(e.currentTarget)} onError={fail} className="max-h-full max-w-full rounded-lg bg-black" aria-label={t("files.playVideo", { title })} />
        : <img src={url} alt={title} onError={fail} className="max-h-full max-w-full rounded-lg object-contain" />}
    </div>
  );
}
