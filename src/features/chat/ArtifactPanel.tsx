import { ArtifactIcon, artifactLabel } from "@/design/icons";
import { ErrorBoundary, OverlayErrorBoundary } from "@/design/ErrorBoundary";
import { IconButton } from "@/design/ui";
import { api, downloadFromApi } from "@/lib/api";
import { canHaveDock } from "@/lib/dock-link";
import { safeFilename } from "@/lib/download";
import { fileSize, relativeTimeMidSentence } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import { hasArtifactRenderer, PluginArtifactHeaderActions, PluginArtifactPanel } from "@/lib/pluginUi";
import { attempt, useApp } from "@/lib/store";
import type { Artifact } from "@shared/types";
import { Download, PanelsTopLeft, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router";
import { AudioPlayer } from "./AudioPlayer";
import { ChatWaitsBar } from "./ChatWaits";
import { useAudioUrl } from "./useAudioUrl";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds) % 60).padStart(2, "0")}`;

/** A recording: the player, then everything that is said in it. */
function Recording({ artifact }: { artifact: Artifact }) {
  const t = useT();
  const audio = artifact.audio;
  const { src, refresh } = useAudioUrl(artifact.id, true);
  return (
    <div className="relative h-full overflow-y-auto">
      <div className="mx-auto max-w-[40rem] px-6 py-8 sm:px-10 sm:py-10">
        <AudioPlayer preload="metadata" src={src} onExpired={refresh} className="w-full" aria-label={t("artifact.playAudio", { title: artifact.title })} />
        {audio && (
          <p className="mt-2.5 text-[0.875rem] text-ink-3">
            {clock(audio.seconds)} · {fileSize(audio.bytes)} · {audio.voice === "elevenlabs" ? t("artifact.recordedElevenLabs") : t("artifact.recordedLocal")}
          </p>
        )}
        <h3 className="mt-8 mb-3 text-sm font-semibold text-ink">{t("artifact.transcriptHeading")}</h3>
        <ol className="space-y-3.5">
          {(audio?.transcript ?? []).map((turn, i) =>
            !turn.speaker ? (
              <li key={i} className="whitespace-pre-line text-[0.9375rem] leading-relaxed text-ink">
                {turn.text}
              </li>
            ) : turn.speaker.length > 6 ? (
              <li key={i} className="space-y-1 text-[0.9375rem] leading-relaxed">
                <span className="block text-[0.875rem] font-semibold text-ink-3">{turn.speaker}</span>
                <span className="block whitespace-pre-line text-ink">{turn.text}</span>
              </li>
            ) : (
              <li key={i} className="grid grid-cols-[minmax(3.25rem,auto)_minmax(0,1fr)] gap-x-3 text-[0.9375rem] leading-relaxed">
                <span className="pt-px text-[0.875rem] font-semibold text-ink-3">{turn.speaker}</span>
                <span className="whitespace-pre-line text-ink">{turn.text}</span>
              </li>
            ),
          )}
        </ol>
      </div>
    </div>
  );
}

/** A saved file without the panel around it. */
export function ArtifactBody({ artifact }: { artifact: Artifact }) {
  if (hasArtifactRenderer(artifact.kind, "Panel")) return <PluginArtifactPanel artifact={artifact} />;
  return artifact.kind === "audio" ? <Recording artifact={artifact} /> : null;
}

/** Ways to save a copy, which depend on what it is. */
export function ArtifactSave({ artifact }: { artifact: Artifact }) {
  const t = useT();
  if (hasArtifactRenderer(artifact.kind, "HeaderActions")) return (
    <OverlayErrorBoundary resetKey={artifact.id}>
      <PluginArtifactHeaderActions key={artifact.id} artifact={artifact} />
    </OverlayErrorBoundary>
  );
  return artifact.kind === "audio" ? (
    <IconButton
      label={t("artifact.saveCopy")}
      onClick={() => {
        const ext = artifact.audio?.format === "mp3" ? "mp3" : "wav";
        const safeName = safeFilename(artifact.title, "recording");
        void attempt(() => downloadFromApi(`/artifacts/${encodeURIComponent(artifact.id)}/audio?download`, `${safeName}.${ext}`, "GET"));
      }}
    >
      <Download className="size-4.5" />
    </IconButton>
  ) : null;
}

/** Takes a result to its conversation's dock, or to a new one, where it stays open beside the chat. */
function OpenInCanvas({ artifact }: { artifact: Artifact }) {
  const t = useT();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [busy, setBusy] = useState(false);
  if (pathname.startsWith("/canvas/")) return null;
  const open = async () => {
    setBusy(true);
    const projectId = artifact.projectId ?? null;
    const chat = useApp.getState().chats.find((c) => c.id === artifact.chatId && c.projectId === projectId && canHaveDock(c));
    const dock = await attempt(async () => (chat && (await api.listDocks()).docks.find((d) => d.chatId === chat.id)) ??
      await api.createDock({ name: (chat?.title ?? artifact.title).trim().slice(0, 80) || t("canvas.untitled"), projectId, ...(chat ? { chatId: chat.id } : {}) }));
    setBusy(false);
    if (!dock) return;
    useApp.getState().set({ artifactId: null });
    navigate(`/canvas/${dock.id}`, { state: { artifactId: artifact.id } });
  };
  return <IconButton label={t("chatMenu.openInCanvas")} className="max-sm:hidden" disabled={busy} onClick={() => void open()}><PanelsTopLeft className="size-4.5" /></IconButton>;
}

/** The chat under this sheet, where the window has no room for both. */
function ChatUnder({ onChat }: { onChat: () => void }) {
  const { pathname } = useLocation();
  return <ChatWaitsBar chatId={/^\/chat\/([^/]+)/.exec(pathname)?.[1]} onChat={onChat} className="xl:hidden" />;
}

/** Preview of a file the assistant created. A side panel on wide screens, a full-screen sheet otherwise. */
export function ArtifactPanel({ overlay = false }: { overlay?: boolean } = {}) {
  const t = useT();
  const locale = useLocale();
  const artifactId = useApp((s) => s.artifactId);
  const artifact = useApp((s) => s.artifacts.find((a) => a.id === artifactId));
  const canvas = useApp((s) => s.settings.canvas === true);
  const routed = useInRouterContext();
  const close = () => useApp.getState().set({ artifactId: null });

  useEffect(() => {
    if (!artifactId || overlay) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"]')) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [artifactId, overlay]);

  if (!artifactId || !artifact) return null;

  const kindLabel = artifactLabel(artifact.kind, locale);

  return (
    <aside
      aria-label={t("artifact.previewLabel", { kind: kindLabel, title: artifact.title })}
      className={
        overlay
          ? "safe-t safe-b absolute inset-0 z-20 flex animate-fade flex-col overflow-hidden bg-surface"
          : "side-panel safe-t fixed inset-0 z-30 flex animate-fade flex-col bg-surface xl:static xl:z-auto xl:w-[46%] xl:max-w-[46rem] xl:min-w-[26rem] xl:shrink-0 xl:border-l xl:border-line xl:pt-0"
      }
    >
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line pr-2 pl-4">
        <ArtifactIcon kind={artifact.kind} size="sm" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate row-title">{artifact.title}</h2>
          <p className="truncate text-xs text-ink-3">{t("artifact.createdTime", { kind: kindLabel, when: relativeTimeMidSentence(artifact.createdAt, locale) })}</p>
        </div>
        {canvas && routed && !overlay && <OpenInCanvas artifact={artifact} />}
        <ArtifactSave artifact={artifact} />
        <IconButton label={t("artifact.closePreview")} onClick={close}>
          <X className="size-5" />
        </IconButton>
      </header>
      {routed && !overlay && <ChatUnder onChat={close} />}
      <div className="min-h-0 flex-1 [container-type:inline-size]">
        <ErrorBoundary compact resetKey={artifact.id}>
          <ArtifactBody artifact={artifact} />
        </ErrorBoundary>
      </div>
    </aside>
  );
}
