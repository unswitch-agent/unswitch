import { cn } from "./ui";

export function CategoryPill({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn("inline-flex min-h-8 items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors", active ? "bg-tile-accent text-white" : "bg-surface text-ink-2 hover:bg-hover hover:text-ink")}
    >
      <span>{label}</span>
      <span className="text-[0.75rem]">{count}</span>
    </button>
  );
}
