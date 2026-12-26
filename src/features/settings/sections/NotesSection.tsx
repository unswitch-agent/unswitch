import { NotesPreference } from "@/features/notes/NotesPreference";
import { useT } from "@/lib/i18n";
import { Section } from "./SectionFrame";

export function NotesSection() {
  const t = useT();
  return (
    <Section title={t("settings.nav.notes")} description={t("settings.notes.desc")} voice="ask">
      <NotesPreference />
    </Section>
  );
}
