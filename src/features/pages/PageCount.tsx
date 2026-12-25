import { useApp } from "@/lib/store";
import { useLiveTile } from "./livePages";

/** How many tasks are open, or messages unread, beside the page's name in the menu. It counts what the page itself shows. */
export function PageCount({ id }: { id: "tile_tasks" | "tile_inbox" }) {
  const tile = useApp(s => s.tiles.find(item => item.id === id));
  const live = useLiveTile();
  const content = tile && live(tile).content;
  const count = content?.type === "tasks" ? content.items.filter(item => item.status !== "done").length
    : content?.type === "inbox" ? content.messages.filter(item => item.unread).length : 0;
  return count > 0 && <span className="text-xs tabular-nums opacity-85">{count}</span>;
}
