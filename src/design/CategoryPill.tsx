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
      className={
        active
          ? "inline-flex min-h-8 items-center gap-1.5 rounded-full border border-accent/35 bg-accent-soft px-3 py-1 text-xs font-medium text-accent transition-colors"
          : "inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-xs font-medium text-ink-2 transition-colors hover:border-line-strong hover:bg-hover hover:text-ink"
      }
    >
      <span>{label}</span>
      <span className={active ? "text-[0.6875rem] text-accent/80" : "text-[0.6875rem] text-ink-3"}>{count}</span>
    </button>
  );
}
