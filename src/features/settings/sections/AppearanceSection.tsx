import "./appearance.css";
import { SUPPORTED_LOCALES, type Locale } from "@shared/brand";
import { START_THEMES, type StartTheme, startThemeOf, type TextSize, THEME_COLORS, type ThemeChoice, themeChoiceFor, type ThemeColor, themeColorOf } from "@shared/types";
import { Check } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useEffect, useState } from "react";
import { Card, Segmented, Select, SettingRow, Switch, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { Section } from "./SectionFrame";

/** One square per color, each in its own color (see .swatch in src/design/colors.css). The name of the chosen one is below them. */
function ColorChoice({ value, onChange }: { value: ThemeColor; onChange: (color: ThemeColor) => void }) {
  const t = useT();
  return (
    <>
      <RadioGroup.Root value={value} onValueChange={(next) => onChange(themeColorOf(next))} aria-label={t("settings.appearance.color")} className="grid w-fit grid-cols-4 gap-2 sm:grid-cols-8">
        {THEME_COLORS.map((color) => (
          <RadioGroup.Item
            key={color}
            value={color}
            data-color={color}
            aria-label={t(`settings.appearance.color.${color}`)}
            className="swatch grid size-9 place-items-center rounded-md bg-tile-accent text-white transition-[filter] forced-color-adjust-none hover:brightness-90 pointer-coarse:size-[44px]"
          >
            <RadioGroup.Indicator>
              <Check className="size-5" strokeWidth={3} aria-hidden />
            </RadioGroup.Indicator>
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
      <p className="mt-2 ui-hint text-ink-2" aria-hidden>{t(`settings.appearance.color.${value}`)}</p>
    </>
  );
}

/** A small picture of each theme, in the theme color. */
function LookChoice({ value, onChange }: { value: StartTheme; onChange: (look: StartTheme) => void }) {
  const t = useT();
  return (
    <RadioGroup.Root value={value} onValueChange={(next) => onChange(startThemeOf(next))} aria-label={t("settings.appearance.look")} className="grid w-full grid-cols-2 gap-3 sm:w-fit sm:grid-cols-4">
      {START_THEMES.map((look) => (
        <RadioGroup.Item key={look} value={look} className="look-choice">
          <span className="look-picture" data-look={look} aria-hidden><i /><i /><i /><i /><i /></span>
          <span className="flex items-center gap-1 ui-hint text-ink">
            {t(`settings.appearance.look.${look}`)}
            <RadioGroup.Indicator asChild><Check className="size-4 text-accent" strokeWidth={3} aria-hidden /></RadioGroup.Indicator>
          </span>
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function AppearanceSection() {
  const t = useT();
  const locale = useApp(state => state.settings.locale);
  const look = useApp((s) => startThemeOf(s.settings.startTheme));
  const theme = useApp((s) => themeChoiceFor(look, s.settings.theme));
  const decided = look === "daylight" || look === "after-dark";
  const color = useApp((s) => themeColorOf(s.settings.themeColor));
  const textSize = useApp((s) => s.settings.textSize);
  const canvas = useApp((s) => s.settings.canvas === true);
  const start = useApp((s) => s.settings.start !== false);
  const turns = useApp((s) => s.settings.tilesTurn !== false);
  const profileName = useApp((s) => s.settings.profileName);
  const [name, setName] = useState(profileName);

  useEffect(() => setName(profileName), [profileName]);

  const saveName = () => {
    const clean = name.trim().slice(0, 40);
    setName(clean);
    if (clean !== profileName) void useApp.getState().patchSettings({ profileName: clean });
  };

  return (
    <Section title={t("settings.nav.appearance")} description={t("settings.appearance.desc")} voice="free">
      <Card className="divide-y divide-line">
        <SettingRow title={t("settings.appearance.language")} description={t("settings.appearance.languageDesc")}>
          <Select
            aria-label={t("settings.appearance.language")}
            value={locale}
            onChange={(next) => void useApp.getState().patchSettings({ locale: next as Locale })}
            className="w-60 max-w-full"
          >
            {SUPPORTED_LOCALES.map((opt) => (
              <option key={opt.code} value={opt.code}>
                {opt.label}
              </option>
            ))}
          </Select>
        </SettingRow>
        <SettingRow title={t("settings.appearance.look")} description={t("settings.appearance.lookDesc")} stack>
          <LookChoice value={look} onChange={(next) => void useApp.getState().patchSettings({ startTheme: next })} />
        </SettingRow>
        <SettingRow title={t("settings.appearance.theme")} description={t(decided ? "settings.appearance.lookDecides" : "settings.appearance.themeDesc")}>
          <Segmented<ThemeChoice>
            disabled={decided}
            label={t("settings.appearance.theme")}
            className="[&>button]:h-10"
            value={theme}
            onChange={(next) => void useApp.getState().patchSettings({ theme: next })}
            options={[
              { value: "system", label: t("settings.appearance.themeSystem") },
              { value: "light", label: t("settings.appearance.themeLight") },
              { value: "dark", label: t("settings.appearance.themeDark") },
            ]}
          />
        </SettingRow>
        <SettingRow title={t("settings.appearance.color")} description={t("settings.appearance.colorDesc")}>
          <ColorChoice value={color} onChange={(next) => void useApp.getState().patchSettings({ themeColor: next })} />
        </SettingRow>
        <SettingRow title={t("settings.appearance.textSize")} description={t("settings.appearance.textSizeDesc")}>
          <Segmented<TextSize>
            label={t("settings.appearance.textSize")}
            className="[&>button]:h-10"
            value={textSize}
            onChange={(next) => void useApp.getState().patchSettings({ textSize: next })}
            options={[
              { value: "small", label: t("settings.appearance.sizeSmall") },
              { value: "default", label: t("settings.appearance.sizeDefault") },
              { value: "large", label: t("settings.appearance.sizeLarge") },
            ]}
          />
        </SettingRow>
        <SettingRow title={t("settings.appearance.start")} description={t("settings.appearance.startDesc")}>
          <Switch checked={start} onChange={(on) => void useApp.getState().patchSettings({ start: on })} label={t("settings.appearance.start")} />
        </SettingRow>
        <SettingRow title={t("settings.appearance.turn")} description={t("settings.appearance.turnDesc")}>
          <Switch checked={turns} onChange={(on) => void useApp.getState().patchSettings({ tilesTurn: on })} label={t("settings.appearance.turn")} />
        </SettingRow>
        <SettingRow title={t("settings.appearance.canvas")} description={t("settings.appearance.canvasDesc")}>
          <Switch checked={canvas} onChange={(on) => void useApp.getState().patchSettings({ canvas: on })} label={t("settings.appearance.canvas")} />
        </SettingRow>
        <SettingRow title={t("settings.appearance.name")} description={t("settings.appearance.nameDesc")}>
          <TextInput
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            aria-label={t("settings.appearance.name")}
            placeholder={t("settings.appearance.namePlaceholder")}
            autoComplete="given-name"
            maxLength={40}
            className="w-60 max-w-full"
          />
        </SettingRow>
      </Card>
    </Section>
  );
}
