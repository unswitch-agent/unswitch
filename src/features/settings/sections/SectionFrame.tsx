import { type ReactNode, useContext } from "react";
import { TabContext, type VoiceUse, voiceUse } from "@/design/ui";

/** One page of Settings. In the tabs its name is above it already, so only the description is left here. Voice can only use one that says so. */
export function Section({ title, description, voice = "hands", children }: { title: string; description?: ReactNode; voice?: VoiceUse; children: ReactNode }) {
  const inTab = useContext(TabContext);
  return (
    <section aria-label={title} {...voiceUse(voice)} className="animate-fade">
      <header className="mb-5">
        {!inTab && <h2 className="font-display text-[2.125rem] leading-tight text-ink">{title}</h2>}
        {description && <p className="mt-1 max-w-xl text-sm leading-relaxed text-ink-2">{description}</p>}
      </header>
      <div className="space-y-8">{children}</div>
    </section>
  );
}
