import type { NativeAlerts } from "@shared/alerts";
import { useState } from "react";
import { Button, Card, SettingRow, StatusPill, Switch } from "@/design/ui";
import { browserAlerts } from "@/lib/alerts";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { Section } from "./SectionFrame";

/** One choice for all of Unswitch, and what this device allows. */
export function NotificationsSection() {
  const t = useT();
  const on = useApp(state => state.settings.alerts !== false);
  const replies = useApp(state => state.settings.alertReplies === true);
  const [mac, setMac] = useState<NativeAlerts>("none");
  const [browser, setBrowser] = useState(browserAlerts);
  // Coming back from the prompt or from System Settings looks again.
  useFocusReload(active => {
    setBrowser(browserAlerts());
    return api.alerts().then(found => { if (active()) setMac(found.native); }, () => undefined);
  }, []);
  const patch = useApp.getState().patchSettings;
  const askBrowser = () => void attempt(async () => {
    await Notification.requestPermission();
    setBrowser(browserAlerts());
  });
  // macOS asks in a corner of the screen, so this window keeps the focus while the person answers. It looks for a minute.
  const askMac = () => void attempt(async () => {
    await api.orderAlerts("ask");
    for (let tries = 0; tries < 30; tries++) {
      await new Promise(resolve => window.setTimeout(resolve, 2_000));
      const { native } = await api.alerts();
      if (native !== "ask") return setMac(native);
    }
  });
  const test = () => void attempt(async () => {
    await api.testAlert();
    useApp.getState().toast(t("settings.alerts.sent"), "ok");
  });
  // On the Mac itself its app comes first. The browser is what is left where there is none.
  const here = mac === "none" ? "browser" : "mac", state = mac === "none" ? browser : mac;
  const status = state === "none" ? "settings.alerts.browser.none" : `settings.alerts.${here}.${state}` as const;

  return (
    <Section title={t("settings.nav.notifications")} description={t("settings.alerts.desc")} voice="ask">
      <Card className="divide-y divide-line">
        <SettingRow title={t("settings.alerts.title")} description={t("settings.alerts.hint")}>
          <Switch checked={on} label={t("settings.alerts.title")} onChange={alerts => void patch({ alerts })} />
        </SettingRow>
        <SettingRow title={t("settings.alerts.replies")} description={t("settings.alerts.repliesHint")}>
          <Switch checked={on && replies} disabled={!on} label={t("settings.alerts.replies")} onChange={alertReplies => void patch({ alertReplies })} />
        </SettingRow>
      </Card>
      <Card className="divide-y divide-line">
        <SettingRow title={t(`settings.alerts.${here}`)} description={t(status)}>
          {state === "on" ? <StatusPill tone="ok">{t("common.on")}</StatusPill>
            : state === "ask" ? <Button size="sm" onClick={here === "mac" ? askMac : askBrowser}>{t("common.turnOn")}</Button>
              : here === "mac" ? <Button size="sm" onClick={() => void attempt(() => api.orderAlerts("settings"))}>{t("settings.alerts.open")}</Button> : null}
        </SettingRow>
        {state === "on" && (
          <SettingRow title={t("settings.alerts.test")} description={t("settings.alerts.testHint")}>
            <Button size="sm" onClick={test}>{t("settings.alerts.test")}</Button>
          </SettingRow>
        )}
      </Card>
    </Section>
  );
}
