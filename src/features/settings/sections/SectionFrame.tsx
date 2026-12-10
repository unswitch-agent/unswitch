import type { ReactNode } from "react";

export function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="animate-fade">
      <header className="mb-5">
        <h2 className="text-[1.0625rem] font-semibold text-ink">{title}</h2>
        {description && <p className="mt-1 max-w-xl text-sm leading-relaxed text-ink-3">{description}</p>}
      </header>
      <div className="space-y-8">{children}</div>
    </section>
  );
}
