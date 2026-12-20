import { CircleHelp, Cpu, Globe, NotebookPen, Palette, Power, ShieldCheck, SlidersHorizontal, Sparkles, Sun, Volume2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link, useSearchParams } from "react-router";
import { cn, Page, Select } from "@/design/ui";
import { type MessageKey, useT } from "@/lib/i18n";
import { TodaySettingsSection } from "@/features/today/TodaySettings";
import { AdvancedSection } from "./sections/AdvancedSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { BrowserSection } from "./sections/BrowserSection";
import { HelpSection } from "./sections/HelpSection";
import { ModelSection } from "./sections/ModelSection";
import { NotesSection } from "./sections/NotesSection";
import { PersonalitySection } from "./sections/PersonalitySection";
import { PrivacySection } from "./sections/PrivacySection";
import { StartupSection } from "./sections/StartupSection";
import { VoiceSection } from "./sections/VoiceSection";

type SectionId = "model" | "personality" | "today" | "notes" | "voice" | "appearance" | "startup" | "privacy" | "browser" | "help" | "advanced";

const SECTIONS: { id: SectionId; labelKey: MessageKey; icon: typeof Cpu }[] = [
  { id: "model", labelKey: "settings.nav.model", icon: Cpu },
  { id: "personality", labelKey: "settings.nav.personality", icon: Sparkles },
  { id: "today", labelKey: "nav.today", icon: Sun },
  { id: "notes", labelKey: "settings.nav.notes", icon: NotebookPen },
  { id: "voice", labelKey: "settings.nav.voice", icon: Volume2 },
  { id: "appearance", labelKey: "settings.nav.appearance", icon: Palette },
  { id: "startup", labelKey: "settings.nav.startup", icon: Power },
  { id: "browser", labelKey: "browser.site.title", icon: Globe },
  { id: "privacy", labelKey: "settings.nav.privacy", icon: ShieldCheck },
  { id: "help", labelKey: "settings.nav.help", icon: CircleHelp },
  { id: "advanced", labelKey: "settings.nav.advanced", icon: SlidersHorizontal },
];

export function SettingsPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const raw = params.get("section");
  const section: SectionId = SECTIONS.some((s) => s.id === raw) ? (raw as SectionId) : "model";
  const top = useRef<HTMLDivElement>(null);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    top.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
  }, [section]);

  return (
    <Page title={t("settings.title")} width="max-w-4xl">
      <div ref={top} className="lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-10">
        <Select
          aria-label={t("settings.sectionsAria")}
          className="mb-6 lg:hidden"
          value={section}
          onChange={(value) => setParams(value === "model" ? {} : { section: value }, { replace: true })}
        >
          {SECTIONS.map((s) => <option key={s.id} value={s.id}>{t(s.labelKey)}</option>)}
        </Select>
        <nav aria-label={t("settings.sectionsAria")} className="hidden lg:sticky lg:top-6 lg:flex lg:flex-col lg:gap-0.5 lg:self-start">
          {SECTIONS.map((s) => {
            const active = s.id === section;
            const Icon = s.icon;
            return (
              <Link
                key={s.id}
                to={{ pathname: "/settings", search: s.id === "model" ? "" : `?section=${s.id}` }}
                replace
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-10 w-full items-center gap-2.5 rounded-lg px-3 py-1 text-sm font-medium transition-colors",
                  active ? "bg-hover text-ink" : "text-ink-2 hover:bg-hover hover:text-ink",
                )}
              >
                <Icon className={cn("size-4 shrink-0", active ? "text-ink" : "text-ink-3")} aria-hidden />
                {t(s.labelKey)}
              </Link>
            );
          })}
        </nav>

        <div className="min-w-0">
          {section === "model" && <ModelSection />}
          {section === "personality" && <PersonalitySection />}
          {section === "today" && <TodaySettingsSection />}
          {section === "notes" && <NotesSection />}
          {section === "voice" && <VoiceSection />}
          {section === "appearance" && <AppearanceSection />}
          {section === "startup" && <StartupSection />}
          {section === "browser" && <BrowserSection />}
          {section === "privacy" && <PrivacySection />}
          {section === "help" && <HelpSection />}
          {section === "advanced" && <AdvancedSection />}
        </div>
      </div>
    </Page>
  );
}
