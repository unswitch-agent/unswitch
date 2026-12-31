import type { AutostartStatus } from "@shared/types";
import { useEffect, useState } from "react";
import { Button, Card, SettingRow, StatusPill, Switch } from "@/design/ui";
import { api } from "@/lib/api";
import { deviceOf } from "@/features/pin/device";
import { useT } from "@/lib/i18n";
import { isOnHost } from "@/lib/onHost";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { Section } from "./SectionFrame";

/** What Unswitch does outside its own window: starting with the computer, and its menu for files. */
export function ComputerSection() {
  const t = useT();
  const [status, setStatus] = useState<AutostartStatus | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [changingTo, setChangingTo] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void api.autostart().then(
      (s) => {
        if (!alive) return;
        setCheckFailed(false);
        setStatus(s);
      },
      () => {
        if (alive) setCheckFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const change = async (enabled: boolean) => {
    setChangingTo(enabled);
    const next = await attempt(() => api.setAutostart(enabled));
    if (next) setStatus(next);
    setChangingTo(null);
  };

  const description = status?.available ? t(changingTo ? "settings.startup.confirming" : "settings.startup.hint") : status?.code
    ? t(`settings.startup.reason.${status.code}`)
    : (status?.reason ?? (checkFailed ? t("settings.startup.checkError") : t("settings.startup.checking")));

  return (
    <Section title={t("settings.nav.computer")} description={t("settings.computer.desc")} voice="ask">
      <Card className="divide-y divide-line">
        <SettingRow stack={!status?.available} title={t("settings.startup.title")} description={description}>
          {status?.available && <Switch checked={status.enabled} disabled={changingTo !== null} onChange={next => void change(next)} label={t("settings.startup.title")} />}
        </SettingRow>
      </Card>
      {status && !status.available && (!status.code || status.code === "not-installed") && (
        <p className="text-[0.875rem] text-ink-3">{t("settings.startup.cliNote")}</p>
      )}
      <FinderMenu />
      <FileMenuSkills />
      <Shortcuts />
    </Section>
  );
}

/** The menu in Finder waits for the person to turn it on in System Settings. Coming back from there looks again. */
function FinderMenu() {
  const t = useT();
  const [menu, setMenu] = useState<"on" | "off" | null>(null);
  // Without an answer the row stays as it is. Files can be sent without this menu.
  useFocusReload(active => api.finderMenu().then(found => { if (active()) setMenu(found.menu); }, () => undefined), []);
  if (!menu) return null;
  const change = () => void attempt(() => api.openFinderMenu());
  return (
    <Card>
      <SettingRow title={t("settings.fileMenu.finder")} description={t(`settings.fileMenu.finder.${menu}`)}>
        {menu === "off" ? <Button size="sm" onClick={change}>{t("common.turnOn")}</Button>
          : <div className="flex items-center gap-2"><StatusPill tone="ok">{t("common.on")}</StatusPill><Button size="sm" variant="ghost" onClick={change}>{t("common.change")}</Button></div>}
      </SettingRow>
    </Card>
  );
}

/** Reads what is selected in other apps, so only the person at the computer turns it on, outside of any page. */
function Shortcuts() {
  const t = useT();
  const { system } = deviceOf(navigator);
  if (!isOnHost() || system !== "mac" && system !== "windows" && system !== "linux") return null;
  return <Card><SettingRow stack title={t("settings.shortcuts.title")} description={t(`settings.shortcuts.${system}`)} /></Card>;
}

/** Windows and Linux have the menu without being asked. The person decides whether it names the skills, because the names are kept on the disk for it. */
function FileMenuSkills() {
  const t = useT();
  const system = useApp(state => state.runtime?.fileMenus);
  const on = useApp(state => state.settings?.skillsInFileMenus !== false);
  if (!system) return null;
  const title = t(`settings.fileMenu.${system}`);
  return (
    <Card>
      <SettingRow title={title} description={t(`settings.fileMenu.${system}.desc`)}>
        <Switch checked={on} onChange={next => void useApp.getState().patchSettings({ skillsInFileMenus: next })} label={title} />
      </SettingRow>
    </Card>
  );
}
