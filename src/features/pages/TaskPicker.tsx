// Several tasks at once, for a skill or a question. A box on the page itself marks a task as done, so choosing has a list of
// its own.
import { at, type TaskItem, tasksInOrder } from "@unswitch/cards/tiles";
import { X } from "lucide-react";
import { Checkbox, IconButton } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { SkillsHere } from "./SkillsHere";
import { usePageT } from "./usePageT";

export function TaskPicker({ items, chosen, onChosen, onClose }: { items: readonly TaskItem[]; chosen: readonly string[]; onChosen: (ids: string[]) => void; onClose: () => void }) {
  const app = useT(), t = usePageT(), locale = useLocale();
  const rows = tasksInOrder([...items]), ticked = rows.filter(({ id }) => chosen.includes(id));
  const tick = (id: string, on: boolean) => onChosen(rows.flatMap(row => (row.id === id ? on : chosen.includes(row.id)) ? [row.id] : []));
  const day = ({ due }: TaskItem) => due && new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" }).format(at(due));
  const all = rows.length > 0 && ticked.length === rows.length;
  return (
    <div role="group" aria-label={t("task.selecting")} className="task-picker bg-surface" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <div className="task-picker-bar">
        <Checkbox checked={all} onChange={on => onChosen(on ? rows.map(({ id }) => id) : [])}><span aria-live="polite">{ticked.length ? t("task.selected", { count: ticked.length }) : t("task.selectAll")}</span></Checkbox>
        <span className="flex-1" />
        <SkillsHere bar items={ticked} />
        <IconButton size="lg" label={app("common.cancel")} onClick={onClose}><X className="size-5" aria-hidden /></IconButton>
      </div>
      <ul>
        {rows.map(item => (
          <li key={item.id} data-status={item.status}>
            <Checkbox checked={chosen.includes(item.id)} onChange={on => tick(item.id, on)}>
              <span className="task-picker-words"><bdi>{item.title}</bdi><small>{[item.status === "done" ? app("tile.words.done") : day(item), item.group].filter(Boolean).join(" · ")}</small></span>
            </Checkbox>
          </li>
        ))}
      </ul>
    </div>
  );
}
