import { BRAND, brandCopy, type Locale } from "@shared/brand";
import { isOwnServer } from "@shared/own-server-ids";
import type { ArtifactKind, SourceId } from "@shared/types";
import { Activity, AudioLines, BarChart3, Box, Brain, Calendar, CalendarClock, Cloud, FileText, FolderOpen, Globe, HardDrive, Hash, HeartPulse, Inbox, Landmark, LayoutDashboard, LayoutGrid, Mail, Mic, Monitor, Music, NotebookPen, NotebookText, Phone, Plug, Presentation, Send, Server, Shield, ShoppingBag, Sun, Table, UsersRound, Video } from "lucide-react";
import type { CSSProperties } from "react";
import { type MessageKey, t, useLocale } from "@/lib/i18n";
import { cn } from "./ui";

/** Soft tinted tile. The hue is mixed with the sheet's surface and ink so it works in both themes, also straight on the ground. */
function tint(hue: string): CSSProperties {
  return {
    background: `color-mix(in oklab, ${hue} 13%, var(--surface))`,
    color: `color-mix(in oklab, ${hue} 58%, var(--own-ink))`,
  };
}

const APP: Record<SourceId, { icon: typeof Mail; hue: string }> = {
  gmail: { icon: Mail, hue: "#c0492f" },
  "google-calendar": { icon: Calendar, hue: "#2f66b3" },
  "google-docs": { icon: FileText, hue: "#2f66b3" },
  "google-sheets": { icon: Table, hue: "#2a7a4c" },
  "google-slides": { icon: Presentation, hue: "#b06a12" },
  "google-drive": { icon: HardDrive, hue: "#2a7a4c" },
  "google-meet": { icon: Video, hue: "#18885b" },
  "microsoft-teams": { icon: UsersRound, hue: "#5956bc" },
  zoom: { icon: Video, hue: "#2868ec" },
  telegram: { icon: Send, hue: "#168cc9" },
  "slack-channel": { icon: Hash, hue: "#4a154b" },
  telebee: { icon: Phone, hue: "#0f766e" },
  shop: { icon: ShoppingBag, hue: "#5a31f4" },
  slack: { icon: Hash, hue: "#7b3f86" },
  notion: { icon: NotebookText, hue: "#5d574e" },
  outlook: { icon: Inbox, hue: "#1c7396" },
  onedrive: { icon: Cloud, hue: "#1a66c9" },
  "icloud-mail": { icon: Mail, hue: "#2383d6" },
  "icloud-calendar": { icon: Calendar, hue: "#d1433b" },
  "icloud-drive": { icon: Cloud, hue: "#2383d6" },
  dropbox: { icon: Box, hue: "#0061fe" },
  "proton-mail": { icon: Shield, hue: "#6d4aff" },
  "yahoo-mail": { icon: Mail, hue: "#6001d2" },
  "imap-mail": { icon: Mail, hue: "#2366b8" },
  "caldav-calendar": { icon: Calendar, hue: "#148274" },
  "mac-calendar": { icon: CalendarClock, hue: "#d1433b" },
  "local-files": { icon: FolderOpen, hue: "#8a6a1f" },
  notes: { icon: NotebookPen, hue: "#2a7a4c" },
  canvas: { icon: LayoutDashboard, hue: "#3b6ea5" },
  tiles: { icon: LayoutGrid, hue: "#185ccc" },
  schedules: { icon: CalendarClock, hue: "#7c3aed" },
  today: { icon: Sun, hue: "#b06a12" },
  desktop: { icon: Monitor, hue: "#3b6ea5" },
  browser: { icon: Globe, hue: "#0f766e" },
  composio: { icon: Plug, hue: "#4a55a8" },
  mcp: { icon: Server, hue: "#3d7f8f" },
  memory: { icon: Brain, hue: "#6b5aa6" },
  garmin: { icon: Activity, hue: "#007cc3" },
  openbudget: { icon: Landmark, hue: "#087f72" },
  oura: { icon: HeartPulse, hue: "#5d574e" },
  "model-provider": { icon: Cloud, hue: "#4a55a8" },
  web: { icon: Globe, hue: "#1f6feb" },
  podcast: { icon: AudioLines, hue: "#7b3f86" },
  standup: { icon: Mic, hue: "#c25e1a" },
  music: { icon: Music, hue: "#1a7f64" },
};

const SIZES = {
  xs: { box: "size-6 rounded-md", icon: "size-3.5" },
  sm: { box: "size-8 rounded-lg", icon: "size-4" },
  md: { box: "size-10 rounded-xl", icon: "size-5" },
  lg: { box: "size-12 rounded-2xl", icon: "size-6" },
};

export function AppIcon({ app, size = "md", className }: { app: SourceId; size?: keyof typeof SIZES; className?: string }) {
  const { icon: Icon, hue } = APP[app] ?? APP.composio;
  return (
    <span className={cn("grid shrink-0 place-items-center", SIZES[size].box, className)} style={tint(hue)} aria-hidden>
      <Icon className={SIZES[size].icon} strokeWidth={1.9} />
    </span>
  );
}

const PROVIDER: Record<string, { mark: string; hue: string }> = {
  claude: { mark: "C", hue: "#b9562f" },
  "claude-code": { mark: "C", hue: "#b9562f" },
  anthropic: { mark: "A", hue: "#b9562f" },
  openai: { mark: "O", hue: "#2a7a66" },
  google: { mark: "G", hue: "#1a73e8" },
  mistral: { mark: "M", hue: "#c04d0c" },
  azure: { mark: "Az", hue: "#0f6cbd" },
  openrouter: { mark: "R", hue: "#4a55a8" },
  trustedrouter: { mark: "TR", hue: "#2f6f8f" },
  local: { mark: "L", hue: "#2a7a4c" },
  "openai-compatible": { mark: "S", hue: "#5b6472" },
};

export function ProviderMark({ id, size = "md", className }: { id: string; size?: keyof typeof SIZES; className?: string }) {
  const s = SIZES[size];
  const p = PROVIDER[isOwnServer(id) ? "openai-compatible" : id] ?? { mark: id.slice(0, 1).toUpperCase(), hue: "#5d574e" };
  return (
    <span
      className={cn("grid shrink-0 place-items-center font-bold", s.box, size === "xs" ? "text-[0.75rem]" : size === "sm" ? "text-sm" : "text-base", className)}
      style={tint(p.hue)}
      aria-hidden
    >
      {p.mark}
    </span>
  );
}

const ARTIFACT: Record<ArtifactKind, { icon: typeof FileText; hue: string; labelKey: MessageKey }> = {
  file: { icon: FileText, hue: "#2f66b3", labelKey: "artifact.file" },
  document: { icon: FileText, hue: "#2f66b3", labelKey: "artifact.document" },
  spreadsheet: { icon: Table, hue: "#2a7a4c", labelKey: "artifact.spreadsheet" },
  presentation: { icon: Presentation, hue: "#b06a12", labelKey: "artifact.presentation" },
  audio: { icon: AudioLines, hue: "#7b3f86", labelKey: "artifact.audio" },
  visual: { icon: BarChart3, hue: "#1f6feb", labelKey: "artifact.visual" },
};

export function ArtifactIcon({ kind, size = "md" }: { kind: ArtifactKind; size?: keyof typeof SIZES }) {
  const { icon: Icon, hue } = ARTIFACT[kind];
  return (
    <span className={cn("grid shrink-0 place-items-center", SIZES[size].box)} style={tint(hue)} aria-hidden>
      <Icon className={SIZES[size].icon} strokeWidth={1.9} />
    </span>
  );
}

export const artifactLabel = (kind: ArtifactKind, locale?: Locale) => t(ARTIFACT[kind].labelKey, undefined, locale);

export function Logo({ className }: { className?: string }) {
  return <img src={BRAND.logoPath} alt="" width={256} height={256} draggable={false} className={cn("logo size-8 select-none", className)} />;
}

export function Wordmark({ className, showExperimental = true }: { className?: string; showExperimental?: boolean }) {
  const locale = useLocale();
  return (
    <span className={cn("inline-flex items-baseline gap-1.5 leading-none", className)}>
      <span className="text-[1.0625rem] leading-none font-bold tracking-[0.02em] text-ink">{brandCopy(locale).name}</span>
      {showExperimental && (
        <span className="text-[0.625rem] leading-none font-medium tracking-[0.04em] text-ink-3 lowercase">
          {t("common.experimental", undefined, locale)}
        </span>
      )}
    </span>
  );
}
