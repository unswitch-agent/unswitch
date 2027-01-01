import { Bell, CircleHelp, Cpu, FlaskConical, Globe, List, type LucideIcon, Monitor, NotebookPen, Palette, ShieldCheck, SlidersHorizontal, Sparkles, Sun, Volume2 } from "lucide-react";
import type { ComponentType } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { Pivot } from "@/design/Pivot";
import { IconButton, Menu, MenuItem, Page } from "@/design/ui";
import { type MessageKey, useT } from "@/lib/i18n";
import { TodaySettingsSection } from "@/features/today/TodaySettings";
import { AdvancedSection } from "./sections/AdvancedSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { BrowserSection } from "./sections/BrowserSection";
import { ComputerSection } from "./sections/ComputerSection";
import { ExperimentalSection } from "./sections/ExperimentalSection";
import { HelpSection } from "./sections/HelpSection";
import { ModelSection } from "./sections/ModelSection";
import { NotesSection } from "./sections/NotesSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { PersonalitySection } from "./sections/PersonalitySection";
import { PrivacySection } from "./sections/PrivacySection";
import { VoiceSection } from "./sections/VoiceSection";

type SectionId = "model" | "personality" | "today" | "notifications" | "notes" | "voice" | "appearance" | "computer" | "privacy" | "browser" | "help" | "experimental" | "advanced";

const SECTIONS: { id: SectionId; labelKey: MessageKey; icon: LucideIcon; page: ComponentType }[] = [
  { id: "model", labelKey: "settings.nav.model", icon: Cpu, page: ModelSection },
  { id: "personality", labelKey: "settings.nav.personality", icon: Sparkles, page: PersonalitySection },
  { id: "today", labelKey: "nav.today", icon: Sun, page: TodaySettingsSection },
  { id: "notifications", labelKey: "settings.nav.notifications", icon: Bell, page: NotificationsSection },
  { id: "notes", labelKey: "settings.nav.notes", icon: NotebookPen, page: NotesSection },
  { id: "voice", labelKey: "settings.nav.voice", icon: Volume2, page: VoiceSection },
  { id: "appearance", labelKey: "settings.nav.appearance", icon: Palette, page: AppearanceSection },
  { id: "computer", labelKey: "settings.nav.computer", icon: Monitor, page: ComputerSection },
  { id: "browser", labelKey: "browser.site.title", icon: Globe, page: BrowserSection },
  { id: "privacy", labelKey: "settings.nav.privacy", icon: ShieldCheck, page: PrivacySection },
  { id: "help", labelKey: "settings.nav.help", icon: CircleHelp, page: HelpSection },
  { id: "experimental", labelKey: "settings.nav.experimental", icon: FlaskConical, page: ExperimentalSection },
  { id: "advanced", labelKey: "settings.nav.advanced", icon: SlidersHorizontal, page: AdvancedSection },
];

const toSection = (id: SectionId) => ({ pathname: "/settings", search: id === "model" ? "" : `?section=${id}` });

/** Every section is a page of its own, side by side. The menu at the end goes straight to one that is off to the side. */
export function SettingsPage() {
  const t = useT();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const section = SECTIONS.find(({ id }) => id === params.get("section"))?.id ?? "model";
  const go = (id: string) => { const next = SECTIONS.find(item => item.id === id); if (next) void navigate(toSection(next.id), { replace: true }); };
  return (
    <Pivot title={t("settings.title")} label={t("settings.sectionsAria")} current={section} replace onSettle={({ id }) => go(id)}
      tabs={SECTIONS.map(({ id, labelKey, page: Body }) => ({ id, label: t(labelKey), to: toSection(id), page: () => <Page title={t(labelKey)}><div className="settings-body"><Body /></div></Page> }))}
      actions={(
        <Menu align="end" trigger={<IconButton label={t("settings.all")}><List className="size-5" /></IconButton>}>
          {SECTIONS.map(({ id, labelKey, icon: Icon }) => <MenuItem key={id} icon={<Icon className="size-4" aria-hidden />} checked={id === section} onSelect={() => go(id)}>{t(labelKey)}</MenuItem>)}
        </Menu>
      )} />
  );
}
