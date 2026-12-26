// A task's day, chosen by dragging it or in the picker, and new tasks. Both go to the person's note. A task that waits on
// the page itself, or belongs to another tile, changes there.
import type { TaskItem } from "@unswitch/cards/tiles";
import type { SavedTile } from "@shared/tiles";
import { changeTile } from "@/features/tiles/savedTiles";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { changeTasks, dayInNote } from "./livePages";
import { pageApi } from "./pageApi";
import { usePageT } from "./usePageT";

const withDay = ({ due: _was, ...item }: TaskItem, due: string | null): TaskItem => due ? { ...item, due } : item;

type Change = (items: readonly TaskItem[]) => TaskItem[];
/**
 * A change on the tile shows at once. Saving waits for the one before, because each names the version it changes, and is done
 * on the rows as they are by then: `change` gives the same when it was made already, and `back` takes only that one away.
 */
let turn: Promise<unknown> = Promise.resolve();
function onTile(id: string, change: Change, back: Change): Promise<boolean> {
  const show = (work: Change) => useApp.setState(s => ({ tiles: s.tiles.map(tile => tile.id === id && tile.content.type === "tasks" ? { ...tile, content: { ...tile.content, items: work(tile.content.items) } } : tile) }));
  show(change);
  const saved = turn.then(async () => {
    show(change);
    const tile = useApp.getState().tiles.find(item => item.id === id);
    const done = tile?.content.type === "tasks" && await changeTile(() => api.updateTile(id, { content: tile.content, revision: tile.revision }));
    if (!done) show(back);
    return !!done;
  });
  turn = saved;
  return saved;
}

const today = (add = 0) => { const day = new Date(); day.setDate(day.getDate() + add); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`; };

export function useTaskDays(tile: SavedTile) {
  const app = useT(), t = usePageT(), locale = useLocale();
  const own = useApp(s => !!s.tasksPage && !s.tasksPage.unavailable) && tile.id === "tile_tasks";
  const named = (due: string) => due === today() ? app("tile.words.today").toLocaleLowerCase(locale)
    : due === today(1) ? app("tile.words.tomorrow").toLocaleLowerCase(locale)
      : new Date(`${due}T12:00`).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
  const give = (id: string, due: string | null, was: string | null) => {
    const to = (day: string | null): Change => items => items.map(item => item.id === id ? withDay(item, day) : item);
    return dayInNote(id, due) ?? onTile(tile.id, to(due), to(was)).then(done => done ? id : undefined);
  };
  /** The task is there at once, and what it was before is one press away. */
  const onDue = async (task: TaskItem, due: string | null): Promise<string | undefined> => {
    const was = task.due ?? null, id = await give(task.id, due, was);
    if (id) useApp.getState().toast(due ? t("task.dated", { day: named(due), title: task.title }) : t("task.undated", { title: task.title }), "ok", { run: () => void give(id, was, due) });
    return id;
  };
  const onAdd = async (title: string, due?: string): Promise<boolean> => {
    if (own) return !!await changeTasks(() => pageApi.addTask({ title, ...(due ? { due } : {}) }));
    const task: TaskItem = { id: `mine-${crypto.randomUUID()}`, title, status: "todo", ...(due ? { due } : {}) };
    const others: Change = items => items.filter(item => item.id !== task.id);
    return onTile(tile.id, items => [task, ...others(items)], others);
  };
  return { onDue, onAdd };
}
