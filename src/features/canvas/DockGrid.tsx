// The desktop view. This is the only file that loads Dockview, so phones and other pages never download it.
import "dockview-react/dist/styles/dockview.css";
import "./dock.css";
import { groupsOf } from "@shared/dock-layout";
import type { Dock } from "@shared/docks";
import { DockviewReact, type IDockviewHeaderActionsProps, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from "dockview-react";
import { ChevronDown, EyeOff, Maximize2, Minimize2 } from "lucide-react";
import { IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { markUsed, useDock } from "./dock-store";
import { MoveMenu, PanelMenu } from "./PanelMenu";
import { PanelSlot } from "./panel-layer";
import { usePanelTitle } from "./titles";
import { useDockview, useMaximized, visibleLayout } from "./use-dockview";

function Tab({ api }: IDockviewPanelHeaderProps) {
  const t = useT();
  const title = usePanelTitle();
  const hidden = useDock(s => s.dock?.panels.some(panel => panel.id === api.id && panel.hidden));
  return (
    <div className="flex h-full max-w-56 items-center gap-1.5 px-3" onPointerDown={() => markUsed(api.id)}>
      <bdi className="truncate">{title(api.id)}</bdi>
      {hidden && <EyeOff className="size-3.5 shrink-0" role="img" aria-label={t("canvas.assistant.off")} />}
    </div>
  );
}

function HeaderActions({ activePanel, api, containerApi }: IDockviewHeaderActionsProps) {
  const t = useT();
  const panel = useDock(s => s.dock?.panels.find(({ id }) => id === activePanel?.id));
  // Groups that were joined to fit this window can't be moved, because what is drawn is not what is saved.
  const joined = useDock(s => s.dock && containerApi.groups.length < groupsOf(visibleLayout(s.dock, s.chatCollapsed)).length);
  const maximized = useMaximized(api, containerApi);
  const alone = useDock(s => s.dock?.panels.length === 1);
  if (!panel || alone) return null;
  return (
    <div className="flex h-full items-center gap-0.5 pr-1">
      {!maximized && !joined && <MoveMenu panelId={panel.id} />}
      <IconButton label={t(maximized ? "canvas.restore" : "canvas.maximize")} tip={false} size="sm" onClick={() => maximized ? api.exitMaximized() : api.maximize()}>
        {maximized ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
      </IconButton>
      {panel.type === "chat" && !maximized && (
        <IconButton label={t("canvas.collapseChat")} tip={false} size="sm" onClick={() => useDock.setState({ chatCollapsed: true })}><ChevronDown className="size-4" /></IconButton>
      )}
      <PanelMenu panel={panel} />
    </div>
  );
}

const COMPONENTS = { panel: ({ api }: IDockviewPanelProps) => <PanelSlot id={api.id} /> };
const THEME = { name: "unswitch", className: "canvas-dock" };

export function DockGrid({ dock, narrow }: { dock: Dock; narrow: boolean }) {
  const ready = useDockview(dock, narrow);
  return (
    <DockviewReact className="h-full" theme={THEME} components={COMPONENTS} defaultTabComponent={Tab} rightHeaderActionsComponent={HeaderActions}
      defaultRenderer="onlyWhenVisible" disableFloatingGroups onReady={({ api }) => ready(api)} />
  );
}
