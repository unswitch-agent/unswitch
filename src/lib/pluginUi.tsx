import { lazyImport } from "@/design/ErrorBoundary";
import { Button, IconButton, Notice, Spinner } from "@/design/ui";
import { disclosureTrustControlId } from "@/features/connections/consentControls";
import { DISCLOSURE_TRUST_OWNERS, isLookupDisclosurePlugin, type LookupDisclosurePlugin } from "@shared/consent-registry";
import { downloadName } from "@shared/connector-files";
import { Download } from "lucide-react";
import { apiRequest, downloadFromApi } from "./api";
import { attempt, useApp } from "./store";
import { useT } from "./i18n";
// Frontend plugin UI slot registry.
// Code-backed plugins (under `plugins/<id>/client.tsx`) register optional settings panels,
// custom artifact renderers, composer actions/banners, and SSE event handlers without core
// UI components importing any plugin directly.

import type { Artifact, ArtifactKind, ArtifactPart, Attachment, Plugin } from "@shared/types";
import type { SavedTile } from "@shared/tiles";
import { type ComponentType, Suspense, useState } from "react";

const panels = new Map<string, ComponentType>();
const laterPanels = new Map<string, ComponentType>();
const onInstallHandlers = new Map<string, () => void>();

export function registerPluginSettings(pluginId: string, Component: ComponentType): void {
  panels.set(pluginId, Component);
}

/** For a plugin whose only screen is its settings: its `client.tsx` loads when that screen is opened. */
export function loadPluginSettings(pluginId: string, load: () => Promise<unknown>): void {
  const Panel = lazyImport(load, () => panels.get(pluginId)!);
  laterPanels.set(pluginId, () => <Suspense fallback={<Spinner className="mx-auto my-6 size-5" />}><Panel /></Suspense>);
}

export function registerPluginOnInstall(pluginId: string, handler: () => void): void {
  onInstallHandlers.set(pluginId, handler);
}

export function notifyPluginInstalled(pluginId: string): void {
  onInstallHandlers.get(pluginId)?.();
}

/** The server publishes an updated catalog after revocation. Keep showing trust until confirmed. */
function LookupTrust({ id, name }: { id: LookupDisclosurePlugin; name: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const revoke = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const [method, path] = DISCLOSURE_TRUST_OWNERS.plugin.revokeEndpoints[id];
      await apiRequest(method, path);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section data-consent-control={disclosureTrustControlId("plugin")}
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-surface px-4 py-3.5">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="text-sm font-semibold text-ink">{t("disclosure.sensitiveCheck")}</h3>
        <p className="mt-1 text-[0.875rem] leading-relaxed text-ink-2">{t("disclosure.lookupSaved", { name })}</p>
      </div>
      <Button size="sm" disabled={busy} loading={busy} onClick={() => void revoke()}>{t("sensitive.revoke")}</Button>
      {failed && <Notice tone="bad">{t("common.actionFailed")}</Notice>}
    </section>
  );
}

export function PluginSettingsSlot({ pluginId }: { pluginId: string }) {
  const t = useT();
  const Panel = laterPanels.get(pluginId) ?? panels.get(pluginId);
  const plugin = useApp(s => s.plugins.find(p => p.id === pluginId));
  if (Panel) return (
    <div data-hands="" className="min-w-0 [overflow-wrap:anywhere]">
      {/* OpenBudget has a full Ask/Trust control alongside its two read policies. */}
      {plugin?.lookupDisclosureTrusted && pluginId !== "openbudget" && isLookupDisclosurePlugin(pluginId) &&
        <LookupTrust id={pluginId} name={plugin.name} />}
      <Panel />
    </div>
  );

  // Reconnecting after an update can deliver new plugin metadata to an older tab.
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-sunken px-4 py-3">
      <p role="alert" className="min-w-0 flex-1 basis-56 text-sm text-ink-2">{t("skills.details.missingPanel")}</p>
      <Button size="sm" onClick={() => window.location.reload()}>{t("common.reload")}</Button>
    </div>
  );
}

export interface ComposerSlotProps {
  draftKey: string;
  onSend?: (text: string, attachments: Attachment[]) => Promise<boolean> | boolean;
}

const composerActions = new Map<string, ComponentType<ComposerSlotProps>>();
const composerBanners = new Map<string, ComponentType<ComposerSlotProps>>();
const globalOverlays = new Map<string, ComponentType>();
export interface SidePanelSlotProps {
  overlay?: boolean;
}
const sidePanels = new Map<string, ComponentType<SidePanelSlotProps>>();


export function registerComposerAction(pluginId: string, Component: ComponentType<ComposerSlotProps>): void {
  composerActions.set(pluginId, Component);
}

export function registerComposerBanner(pluginId: string, Component: ComponentType<ComposerSlotProps>): void {
  composerBanners.set(pluginId, Component);
}

export function registerGlobalOverlay(pluginId: string, Component: ComponentType): void {
  globalOverlays.set(pluginId, Component);
}

export function registerSidePanel(pluginId: string, Component: ComponentType<SidePanelSlotProps>): void {
  sidePanels.set(pluginId, Component);
}

export interface PluginPages {
  /** The address of its own page, which is in the menu under the plugin's name, such as `apps`. */
  path: string;
  Icon: ComponentType<{ className?: string }>;
  Page: ComponentType;
  /** Draws the page of a tile that names this plugin. */
  Tile: ComponentType<{ tile: SavedTile }>;
}
const pages = new Map<string, PluginPages>();

/** Gives a plugin a page in the menu, and the pages of its tiles. Load both with `lazyImport`. */
export function registerPluginPages(pluginId: string, own: PluginPages): void {
  pages.set(pluginId, own);
}

/** The pages of the plugins that are on. */
export function usePluginPages(): (PluginPages & Pick<Plugin, "id" | "name">)[] {
  const plugins = useApp(s => s.plugins);
  return plugins.flatMap(({ id, name, state }) => {
    const own = state === "ready" ? pages.get(id) : undefined;
    return own ? [{ id, name, ...own }] : [];
  });
}

export { registerPluginEventHandler } from "./pluginEvents";

export function PluginComposerActions({ enabledPluginIds, ...props }: ComposerSlotProps & { enabledPluginIds: Set<string> }) {
  const items = [...composerActions.entries()].filter(([id]) => enabledPluginIds.has(id));
  if (!items.length) return null;
  return (
    <>
      {items.map(([id, Component]) => (
        <Component key={id} {...props} />
      ))}
    </>
  );
}

export function PluginComposerBanners({ enabledPluginIds, ...props }: ComposerSlotProps & { enabledPluginIds: Set<string> }) {
  const items = [...composerBanners.entries()].filter(([id]) => enabledPluginIds.has(id));
  if (!items.length) return null;
  return (
    <>
      {items.map(([id, Component]) => (
        <Component key={id} {...props} />
      ))}
    </>
  );
}

export function PluginGlobalOverlays({ enabledPluginIds }: { enabledPluginIds: Set<string> }) {
  const items = [...globalOverlays.entries()].filter(([id]) => enabledPluginIds.has(id));
  if (!items.length) return null;
  return (
    <>
      {items.map(([id, Component]) => (
        <Component key={id} />
      ))}
    </>
  );
}

export function PluginSidePanels({ enabledPluginIds, overlay }: { enabledPluginIds: Set<string>; overlay?: boolean }) {
  const items = [...sidePanels.entries()].filter(([id]) => enabledPluginIds.has(id));
  if (!items.length) return null;
  return (
    <>
      {items.map(([id, Component]) => (
        <Component key={id} overlay={overlay} />
      ))}
    </>
  );
}

export interface ArtifactInlineProps {
  artifact: Artifact;
  part: ArtifactPart;
  open: boolean;
  /** Replaces the button's words where opening does something else, as in a Canvas dock. */
  action?: string;
  onExpand: () => void;
}

export interface ArtifactPanelProps {
  artifact: Artifact;
}

export interface ArtifactVoiceProps {
  artifact: Artifact;
  expanded?: boolean;
}

export interface ArtifactRenderer {
  Inline?: ComponentType<ArtifactInlineProps>;
  Panel?: ComponentType<ArtifactPanelProps>;
  Voice?: ComponentType<ArtifactVoiceProps>;
  HeaderActions?: ComponentType<ArtifactPanelProps>;
}

const artifactRenderers = new Map<ArtifactKind, ArtifactRenderer>();

export function registerArtifactRenderer(kind: ArtifactKind, renderer: ArtifactRenderer): void {
  artifactRenderers.set(kind, renderer);
}

export function hasArtifactRenderer(kind: ArtifactKind, slot: keyof ArtifactRenderer): boolean {
  return Boolean(artifactRenderers.get(kind)?.[slot]);
}

export function PluginArtifactInline(props: ArtifactInlineProps) {
  const Component = artifactRenderers.get(props.artifact.kind)?.Inline;
  return Component ? <Component {...props} /> : null;
}

export function PluginArtifactPanel(props: ArtifactPanelProps) {
  const Component = artifactRenderers.get(props.artifact.kind)?.Panel;
  return Component ? <Component {...props} /> : null;
}

export function PluginArtifactVoice(props: ArtifactVoiceProps) {
  const Component = artifactRenderers.get(props.artifact.kind)?.Voice;
  return Component ? <Component {...props} /> : null;
}

export function PluginArtifactHeaderActions(props: ArtifactPanelProps) {
  const Component = artifactRenderers.get(props.artifact.kind)?.HeaderActions;
  return Component ? <Component {...props} /> : null;
}


// Binary attachments never render as active web content; PDFs preview only as server-rendered passive PNG images.
function FileDownload({ artifact }: ArtifactPanelProps) {
  const t = useT();
  return (
    <IconButton
      label={t("artifact.saveCopy")}
      onClick={() => void attempt(() => downloadFromApi(`/artifacts/${encodeURIComponent(artifact.id)}/download`, downloadName(artifact.title)))}
    >
      <Download className="size-4.5" />
    </IconButton>
  );
}

const FilePreview = lazyImport(() => import("@/features/files/SavedFilePreview"), (m) => m.SavedFilePreview);
/** Loads the viewers when a file is first opened. */
function SavedFile({ artifact }: ArtifactPanelProps) {
  const t = useT();
  return (
    <Suspense fallback={<p role="status" className="flex items-center justify-center gap-2 p-8 text-sm text-ink-2"><Spinner className="size-4" />{t("files.previewLoading")}</p>}>
      <FilePreview artifact={artifact} />
    </Suspense>
  );
}
registerArtifactRenderer("file", {
  Voice: ({ artifact, expanded }) => (
    <div className={expanded ? "flex h-full flex-col" : "flex max-h-[50dvh] flex-col"}>
      <div className="flex justify-end border-b border-line px-2 py-1">
        <FileDownload artifact={artifact} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SavedFile artifact={artifact} />
      </div>
    </div>
  ),
  Panel: SavedFile,
  HeaderActions: FileDownload,
});

// Office previews also load when the first one is opened.
const loadOffice = () => import("@/features/chat/OfficeArtifact");
const OfficePanel = lazyImport(loadOffice, (m) => m.OfficePreview);
const OfficeVoice = lazyImport(loadOffice, (m) => m.VoiceOffice);
const OfficeActions = lazyImport(loadOffice, (m) => m.OfficeDownloads);
const loadingOffice = <div className="grid h-full min-h-24 place-items-center"><Spinner /></div>;
for (const kind of ["document", "spreadsheet", "presentation"] as const) {
  registerArtifactRenderer(kind, {
    Voice: (props) => <Suspense fallback={loadingOffice}><OfficeVoice {...props} /></Suspense>,
    HeaderActions: (props) => <Suspense fallback={null}><OfficeActions {...props} /></Suspense>,
    Panel: (props) => <Suspense fallback={loadingOffice}><OfficePanel {...props} /></Suspense>,
  });
}
