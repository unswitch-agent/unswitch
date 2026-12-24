import { SUPPORTED_LOCALES, type Locale } from "@shared/brand";
import type { TextSize, ThemeChoice } from "@shared/types";
import { useEffect, useState } from "react";
import { Card, Segmented, Select, SettingRow, Switch, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { Section } from "./SectionFrame";

export function AppearanceSection() {
  const t = useT();
  const locale = useApp(state => state.settings.locale);
  const theme = useApp((s) => s.settings.theme);
  const textSize = useApp((s) => s.settings.textSize);
  const canvas = useApp((s) => s.settings.canvas === true);
  const start = useApp((s) => s.settings.start !== false);
  const profileName = useApp((s) => s.settings.profileName);
  const [name, setName] = useState(profileName);

  useEffect(() => setName(profileName), [profileName]);

  const saveName = () => {
    const clean = name.trim().slice(0, 40);
    setName(clean);
    if (clean !== profileName) void useApp.getState().patchSettings({ profileName: clean });
  };

  return (
    <Section title={t("settings.nav.appearance")} description={t("settings.appearance.desc")}>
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
        <SettingRow title={t("settings.appearance.theme")} description={t("settings.appearance.themeDesc")}>
          <Segmented<ThemeChoice>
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
