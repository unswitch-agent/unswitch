import { Button, Card, SettingRow, StatusPill, Switch } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { renewPhone } from "@/lib/phone";
import { attempt, useApp } from "@/lib/store";
import { useAlertPermission } from "@/lib/useAlertPermission";
import { Section } from "./SectionFrame";

/** One choice for all of Unswitch, and what this device allows. */
export function NotificationsSection() {
  const t = useT();
  const on = useApp(state => state.settings.alerts !== false);
  const replies = useApp(state => state.settings.alertReplies === true);
  const { here, state, asking, ask, turnOff, openSettings } = useAlertPermission();
  const patch = useApp.getState().patchSettings;
  const test = () => void attempt(async () => {
    if (!(await api.testAlert()).ok) {
      // Perhaps the address of this phone is old. Then the next try has a new one.
      void renewPhone().catch(() => undefined);
      throw new Error(t("settings.alerts.testFailed"));
    }
    useApp.getState().toast(t("settings.alerts.sent"), "ok");
  });
  const status = state === "ios" ? "settings.alerts.phone.ios" : state === "none" ? here === "phone" ? "settings.alerts.phone.none" : "settings.alerts.browser.none"
    : asking && here === "mac" ? "settings.alerts.mac.asking" : `settings.alerts.${here}.${state}` as const;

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
          {state === "on" && here === "phone" ? <Button size="sm" onClick={() => void turnOff()}>{t("common.turnOff")}</Button>
            : state === "on" ? <StatusPill tone="ok">{t("common.on")}</StatusPill>
            : state === "ask" ? <Button size="sm" disabled={asking} onClick={() => void ask()}>{t("common.turnOn")}</Button>
              : here === "mac" ? <Button size="sm" onClick={openSettings}>{t("settings.alerts.open")}</Button> : null}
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
