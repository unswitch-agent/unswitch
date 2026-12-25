import { ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, X } from "lucide-react";
import { useRef, useState } from "react";
import { MAX_TABS, START_TABS, STARTER_LAYOUT, type StartTab } from "@shared/start-layout";
import { useFlip } from "@unswitch/cards/tiles/react";
import { usePlaces, useStartLayout } from "@/app/places";
import { Button, IconButton, Modal } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

/** Which pages are across the top, and in what order. Each change is saved at once and shows behind the dialog. */
export function TabsDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const placeOf = usePlaces();
  const saved = useApp(s => s.tiles);
  const { layout, save } = useStartLayout();
  const [said, setSaid] = useState("");
  const [dragged, setDragged] = useState<StartTab | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useFlip(list, layout.tabs.join());

  const shown = layout.tabs.filter(name => placeOf(name));
  const label = (name: StartTab) => placeOf(name)?.name ?? "";
  const change = (tabs: readonly StartTab[], message: string) => {
    void save({ ...layout, tabs });
    setSaid(message);
  };
  const move = (name: StartTab, target: StartTab | undefined) => {
    const to = layout.tabs.findIndex(tab => tab === target);
    if (to < 1 || name === target) return;
    const next = layout.tabs.filter(tab => tab !== name).toSpliced(to, 0, name);
    change(next, t("tabs.moved", { name: label(name), position: next.filter(tab => placeOf(tab)).indexOf(name) + 1, total: shown.length }));
  };
  const more = [...saved.map(tile => tile.id), ...START_TABS].filter(name => !layout.tabs.includes(name) && placeOf(name));
  const full = layout.tabs.length >= MAX_TABS;
  const original = layout.tabs.join() === STARTER_LAYOUT.tabs.join();
  return (
    <Modal open onOpenChange={open => { if (!open) onClose(); }} title={t("tabs.edit")} description={t("tabs.editBody")}
      footer={<>
        {!original && <Button variant="ghost" className="mr-auto" icon={<RotateCcw className="size-4" aria-hidden />} onClick={() => change(STARTER_LAYOUT.tabs, t("tabs.wasReset"))}>{t("tabs.reset")}</Button>}
        <Button variant="primary" onClick={onClose}>{t("common.done")}</Button>
      </>}>
      <ul ref={list} aria-label={t("tabs.label")}>
        {shown.map((name, index) => {
          const place = placeOf(name);
          if (!place) return null;
          const fixed = name === "start";
          const Icon = place.icon;
          return (
            <li key={name} data-flip={name} data-tab-row={name} draggable={!fixed} className="flex min-h-12 items-center gap-3 border-b border-line bg-raised data-dragged:opacity-50" data-dragged={dragged === name || undefined}
              onDragStart={event => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", place.name); setDragged(name); }}
              onDragEnd={() => setDragged(null)}
              onDragOver={event => { if (dragged && !fixed) event.preventDefault(); }}
              onDrop={event => { if (!dragged) return; event.preventDefault(); setDragged(null); move(dragged, name); }}>
              <GripVertical className={fixed ? "size-4 shrink-0 opacity-0" : "size-4 shrink-0 cursor-grab text-ink-3"} aria-hidden />
              <Icon className="size-4.5 shrink-0 text-ink-3" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-[0.9375rem]">{place.name}</span>
              {fixed ? <span className="pr-2 text-[0.875rem] text-ink-3">{t("tabs.first")}</span> : (
                <span className="flex shrink-0">
                  <IconButton label={t("tabs.earlier", { name: place.name })} tip={false} disabled={index < 2} onClick={() => move(name, shown[index - 1])}><ArrowUp className="size-4" /></IconButton>
                  <IconButton label={t("tabs.later", { name: place.name })} tip={false} disabled={index === shown.length - 1} onClick={() => move(name, shown[index + 1])}><ArrowDown className="size-4" /></IconButton>
                  <IconButton label={t("tabs.remove", { name: place.name })} tip={false} onClick={() => change(layout.tabs.filter(tab => tab !== name), t("tabs.removed", { name: place.name }))}><X className="size-4" /></IconButton>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {more.length > 0 && (
        <section className="mt-6">
          <h3 className="mb-2 text-sm font-medium text-ink-2">{t("tabs.add")}</h3>
          {full && <p className="mb-2 text-[0.875rem] text-ink-3">{t("tabs.full", { count: MAX_TABS })}</p>}
          <div className="flex flex-wrap gap-2">
            {more.map(name => {
              const place = placeOf(name);
              return place && <Button key={name} size="sm" className="min-h-10 max-w-full" disabled={full} icon={<Plus className="size-4 text-accent" aria-hidden />} onClick={() => change([...layout.tabs, name], t("tabs.added", { name: place.name }))}><span className="truncate">{place.name}</span></Button>;
            })}
          </div>
        </section>
      )}
      <p className="sr-only" role="status">{said}</p>
    </Modal>
  );
}
