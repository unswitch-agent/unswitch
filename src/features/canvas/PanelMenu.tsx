import { DOCK_SIDES, groupsOf } from "@shared/dock-layout";
import type { DockPanel } from "@shared/docks";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bot, Ellipsis, FileText, Layers, Move, X } from "lucide-react";
import { useState } from "react";
import { IconButton, Menu, MenuItem, MenuLabel, MenuSeparator } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { changeDock, movePanel, useDock } from "./dock-store";
import { FilePicker, NotePicker } from "./pickers";
import { usePanelTitle } from "./titles";

const SIDE_ICON = { left: ArrowLeft, right: ArrowRight, above: ArrowUp, below: ArrowDown, tabs: Layers };

/** Moving a panel redraws its header, so the button that opened the menu is gone. Focus goes to the new one. */
function refocus(panelId: string) {
  const wait = () => {
    if (document.querySelector('[role="menu"]')) requestAnimationFrame(wait);
    else setTimeout(() => document.querySelector<HTMLElement>(`[data-move="${CSS.escape(panelId)}"]`)?.focus());
  };
  requestAnimationFrame(wait);
}

/** Every arrangement can be reached from here, so dragging is never needed. */
export function MoveMenu({ panelId }: { panelId: string }) {
  const t = useT();
  const title = usePanelTitle();
  const layout = useDock(s => s.dock?.layout);
  if (!layout) return null;
  const targets = groupsOf(layout).map(group => group.active === panelId ? group.panels.find(id => id !== panelId) : group.active).filter((id): id is string => !!id);
  if (!targets.length) return null;
  return (
    <Menu align="end" trigger={<IconButton data-move={panelId} label={t("canvas.move", { title: title(panelId) })} tip={false} size="sm"><Move className="size-4" /></IconButton>}>
      {targets.map((target, index) => (
        <div key={target} role="group" aria-label={title(target)}>
          {index > 0 && <MenuSeparator />}
          <MenuLabel>{title(target)}</MenuLabel>
          {DOCK_SIDES.map(side => {
            const Icon = SIDE_ICON[side];
            return <MenuItem key={side} icon={<Icon className="size-4" />} onSelect={() => { movePanel(panelId, side, target); refocus(panelId); }}>{t(`canvas.side.${side}`)}</MenuItem>;
          })}
        </div>
      ))}
    </Menu>
  );
}

/** What a person can do to one panel. The chat can be collapsed, but never closed or hidden. */
export function PanelMenu({ panel }: { panel: DockPanel }) {
  const t = useT();
  const title = usePanelTitle();
  const [choosing, setChoosing] = useState(false);
  if (panel.type === "chat") return null;
  const point = (reference: { path: string } | { artifactId: string }) => { setChoosing(false); void changeDock([{ op: "point", panelId: panel.id, ...reference }]); };
  return (
    <>
      <Menu align="end" trigger={<IconButton label={t("canvas.options", { title: title(panel) })} tip={false} size="sm"><Ellipsis className="size-4" /></IconButton>}>
        <MenuItem icon={<Bot className="size-4" />} checked={!panel.hidden} hint={t(panel.type === "calculator" ? "canvas.assistant.hint" : "canvas.assistant.hintAccess")}
          onSelect={() => void changeDock([{ op: "hide", panelId: panel.id, hidden: !panel.hidden }])}>{t(panel.hidden ? "canvas.assistant.off" : "canvas.assistant.on")}</MenuItem>
        {panel.type !== "calculator" && <MenuItem icon={<FileText className="size-4" />} onSelect={() => setChoosing(true)}>{t(panel.type === "note" ? "canvas.note.choose" : "canvas.file.choose")}</MenuItem>}
        <MenuSeparator />
        <MenuItem icon={<X className="size-4" />} onSelect={() => void changeDock([{ op: "close", panelId: panel.id }])}>{t("canvas.close")}</MenuItem>
      </Menu>
      {choosing && (panel.type === "note" ? <NotePicker onPick={path => point({ path })} onClose={() => setChoosing(false)} /> : <FilePicker onPick={artifactId => point({ artifactId })} onClose={() => setChoosing(false)} />)}
    </>
  );
}
