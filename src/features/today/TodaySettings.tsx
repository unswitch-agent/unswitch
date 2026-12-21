import type { TodaySettings, TodayView } from "@shared/types";
import { formatAccountLabel } from "@shared/format";
import { scheduledConnectorEnabled } from "@shared/scheduled-connectors";
import { availableTodayAccount, hasTodaySource, sameTodayAccount } from "@shared/today-selection";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { ArrowUpRight, Bell, ChevronDown, Sun } from "lucide-react";
import { AppIcon } from "@/design/icons";
import { Button, Card, Checkbox, cn, Field, Notice, SectionTitle, SettingRow, Spinner, Switch, TextInput } from "@/design/ui";
import { SearchableModelMenu } from "@/features/models/SearchableModelMenu";
import { DAY_KEYS } from "@/features/schedules/ScheduleTaskModal";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { readFlag, STORAGE_KEYS, writeFlag } from "@/lib/storage";
import { findModel, useApp } from "@/lib/store";
import { useToday, type TodayActions } from "./useToday";
import { alertsAvailable } from "./useTodayAlerts";

export function TodaySettingsSection() {
  const t = useT();
  const { view, problem, reload, ...actions } = useToday();
  return <>
    {problem && <Notice tone="bad" className="mb-4" action={<Button onClick={reload}>{t("common.tryAgain")}</Button>}>{t("today.loadError")}</Notice>}
    {view ? <TodaySetup view={view} actions={actions} /> : !problem && <Spinner />}
  </>;
}

function useSources() {
  const apps = useApp((s) => s.connections);
  const projects = useApp((s) => s.projects);
  const preferences = useApp((s) => s.settings);
  const allowed = (id: string) => scheduledConnectorEnabled(preferences.scheduledConnectors, id);
  const accounts = apps.flatMap(app => (app.accounts ?? []).filter(a => app.state === "ready" && a.status === "active").map(a => {
    const account = { app: app.app, accountId: a.id, connectedAt: a.connectedAt };
    return {
      account, label: `${app.name} · ${formatAccountLabel(a)}`,
      disabled: !availableTodayAccount(app, account, preferences.scheduledConnectors),
      review: app.readPolicy && app.readPolicy !== "allow",
    };
  }));
  const memoryAllowed = allowed("memory") && preferences.memoryEnabled;
  const notesAllowed = allowed("notes") && preferences.notes?.provider !== "notion";
  return { accounts, projects, memoryAllowed, notesAllowed };
}

function Sources({ settings, sources, update }: {
  settings: TodaySettings; sources: ReturnType<typeof useSources>; update: (patch: Partial<TodaySettings>) => void;
}) {
  const t = useT();
  const { accounts, projects, memoryAllowed, notesAllowed } = sources;
  return (
    <div>
      <SectionTitle hint={t("today.sourceHint")}>{t("today.sources")}</SectionTitle>
      <Card className="divide-y divide-line">
        {accounts.map(({ account, label, disabled, review }) => {
          const match = settings.accounts.find(a => sameTodayAccount(a, account));
          return (
            <div className="px-4 py-3 sm:px-5" key={`${account.app}-${account.accountId}`}>
              <Checkbox checked={!!match} disabled={disabled && !match}
                onChange={enabled => update({ accounts: enabled ? [...settings.accounts, account] : settings.accounts.filter(a => a !== match) })}>
                <AppIcon app={account.app} size="sm" />
                <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
                  {label}
                  {(disabled || review) && <span className="block text-xs text-warn">{disabled ? t("today.blocked") : t("today.readApproval")}</span>}
                </span>
              </Checkbox>
              {account.app === "slack" && match && (
                <div className="mt-2 pl-6">
                  <Field label={t("today.channels")} htmlFor={`channels-${account.accountId}`} hint={t("today.channelsHint")}>
                    <TextInput id={`channels-${account.accountId}`} value={match.channels?.join(",") ?? ""}
                      onChange={event => update({ accounts: settings.accounts.map(a => a === match ? { ...a, channels: event.target.value.split(",") } : a) })} />
                  </Field>
                </div>
              )}
            </div>
          );
        })}
        <div className="px-4 py-3 sm:px-5">
          {accounts.length === 0 && <p className="mb-2 text-sm text-ink-2">{t("today.noAccounts")}</p>}
          <Link className="inline-flex items-center gap-1 text-sm font-medium text-accent hover:underline" to="/connections">
            {t("today.manage")} <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </div>
        <SettingRow title={t("nav.notes")} description={notesAllowed ? t("today.notesHint") : t("today.blocked")}>
          <Switch label={t("nav.notes")} checked={settings.notes} disabled={!notesAllowed && !settings.notes} onChange={notes => update({ notes })} />
        </SettingRow>
        <SettingRow title={t("nav.memory")} description={memoryAllowed ? t("today.memoryHint") : t("today.memoryOff")}>
          <Switch label={t("nav.memory")} checked={settings.memory} disabled={!memoryAllowed && !settings.memory} onChange={memory => update({ memory })} />
        </SettingRow>
      </Card>
      {projects.length > 0 && (
        <div className="mt-6">
          <SectionTitle hint={t("today.projectHint")}>{t("nav.projects")}</SectionTitle>
          <p className="mb-3 text-sm text-ink-2">{t("today.goalSources")}</p>
          <Card className="divide-y divide-line">
            {projects.map(p => (
              <div key={p.id} className="px-4 py-3 sm:px-5">
                <Checkbox checked={settings.projectIds.includes(p.id)} onChange={checked => update({
                  projectIds: checked ? [...settings.projectIds, p.id] : settings.projectIds.filter(id => id !== p.id),
                })}><span className="text-sm [overflow-wrap:anywhere]">{p.name}</span></Checkbox>
              </div>
            ))}
          </Card>
        </div>
      )}
    </div>
  );
}

export function TodaySetup({ view, actions, onboarding = false }: { view: TodayView; actions: TodayActions; onboarding?: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const providers = useApp(s => s.providers);
  const catalogs = useApp(s => s.providerCatalogs);
  const openrouterFreeModels = useApp(s => s.openrouterFreeModels);
  const [editing, setEditing] = useState<{ draft: TodaySettings; initial: TodaySettings }>();
  const [permissionError, setPermissionError] = useState(false);
  const [localAlerts, setLocalAlerts] = useState(() => readFlag(STORAGE_KEYS.todayAlerts) && alertsAvailable() && Notification.permission === "granted");
  const { settings, summary } = view;
  const sources = useSources();
  const selection = editing?.draft ?? settings;
  const draft = {
    ...selection,
    accounts: selection.accounts.filter(a => sources.accounts.some(item => !item.disabled && sameTodayAccount(a, item.account))),
    projectIds: selection.projectIds.filter(id => sources.projects.some(p => p.id === id)),
  };
  const missing = draft.accounts.length < selection.accounts.length || draft.projectIds.length < selection.projectIds.length;
  const update = (patch: Partial<TodaySettings>) => setEditing(previous => ({
    draft: { ...(previous?.draft ?? settings), ...patch }, initial: previous?.initial ?? settings,
  }));
  const conflict = !!editing && JSON.stringify(editing.initial) !== JSON.stringify(settings);
  const enabled = onboarding || draft.enabled;
  const needsSource = enabled && !hasTodaySource(draft);
  const model = findModel(providers, draft.model, catalogs, openrouterFreeModels);
  const intervalOK = Number.isInteger(draft.intervalMinutes) && draft.intervalMinutes >= 15 && draft.intervalMinutes <= 720;
  const remindersOK = Number.isInteger(draft.reminderMinutes) && draft.reminderMinutes >= 0 && draft.reminderMinutes <= 120;
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const duration = minutes(draft.endTime) - minutes(draft.startTime);
  const timingOK = duration > 0 && draft.startTime && draft.endTime && draft.briefTime && draft.days.length && intervalOK && remindersOK;
  const validChannels = draft.accounts.every(a => !a.channels ||
    (a.channels.length <= 50 && a.channels.every(c => /^[A-Za-z0-9_-]{0,100}$/.test(c.trim()))));
  const requestAlerts = async (on: boolean) => {
    setPermissionError(false);
    if (on) {
      try {
        if (await Notification.requestPermission() !== "granted") return setPermissionError(true);
      } catch {
        return setPermissionError(true);
      }
    }
    setLocalAlerts(on);
    update({ notifications: on });
  };
  const canSave = !conflict && timingOK && validChannels && !needsSource;
  const save = async () => {
    if (!canSave) return;
    const accounts = draft.accounts.map(a => !a.channels ? a : { ...a, channels: a.channels.map(c => c.trim()).filter(Boolean) });
    const input = { ...draft, accounts, enabled, paused: enabled && !onboarding && draft.paused };
    if (await actions.change(() => api.updateToday(input, summary.revision))) {
      writeFlag(STORAGE_KEYS.todayAlerts, input.notifications && localAlerts);
      setEditing(undefined);
      useApp.getState().toast(t("common.saved"), "ok");
      if (!onboarding && enabled) navigate("/today");
    }
  };
  return (
    <form onSubmit={event => { event.preventDefault(); void save(); }} className="space-y-6">
      {onboarding ? (
        <div className="rounded-2xl border border-accent-line bg-gradient-to-br from-accent-soft to-surface p-5">
          <Sun aria-hidden className="mb-4 size-6 text-accent" />
          <h2 className="font-display text-2xl text-ink">{t("today.welcome")}</h2>
          <p className="mt-2 max-w-lg text-sm leading-relaxed text-ink-2">{t("today.welcomeHint")}</p>
        </div>
      ) : (
        <Card><SettingRow title={t("nav.today")} description={t("today.welcomeHint")}>
          <Switch label={t("nav.today")} checked={draft.enabled} onChange={enabled => update({ enabled })} />
        </SettingRow></Card>
      )}
      <Sources settings={selection} sources={sources} update={update} />
      <div>
        <SectionTitle hint={t("today.runtime")}>{t("today.timing")}</SectionTitle>
        <Card className="space-y-4 p-4 sm:p-5">
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t("schedules.daysLabel")}</legend>
            <div className="flex flex-wrap gap-1.5">
              {[1, 2, 3, 4, 5, 6, 0].map(day => {
                const selected = draft.days.includes(day);
                return <button key={day} type="button" aria-pressed={selected}
                  className={cn("h-9 min-w-11 rounded-lg px-2 text-sm font-medium", selected ? "bg-accent text-accent-ink" : "bg-sunken text-ink-2 hover:bg-hover")}
                  onClick={() => update({ days: selected ? draft.days.filter(d => d !== day) : [...draft.days, day] })}>{t(DAY_KEYS[day])}</button>;
              })}
            </div>
          </fieldset>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
            {(["briefTime", "startTime", "endTime"] as const).map(field => (
              <Field label={t(`today.${field}`)} key={field} htmlFor={`today-${field}`}>
                <TextInput required type="time" id={`today-${field}`} value={draft[field]}
                  onChange={event => update({ [field]: event.target.value })} />
              </Field>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("today.interval")} hint={t("today.intervalHint")} htmlFor="today-interval">
              <TextInput id="today-interval" required type="number" inputMode="numeric" min={15} max={720} value={draft.intervalMinutes || ""}
                onChange={event => update({ intervalMinutes: Number(event.target.value) })} />
            </Field>
            <Field label={t("today.reminder")} hint={t("today.reminderHint")} htmlFor="today-reminder">
              <TextInput id="today-reminder" required type="number" min={0} max={120} inputMode="numeric"
                value={Number.isFinite(draft.reminderMinutes) ? draft.reminderMinutes : ""}
                onChange={event => update({ reminderMinutes: event.target.valueAsNumber })} />
            </Field>
          </div>
          {!timingOK && <p role="alert" className="text-sm text-bad">{t("today.invalidTime")}</p>}
          <Field htmlFor="today-model" label={t("schedules.modelLabel")}>
            <SearchableModelMenu
              providers={providers} selectedRef={draft.model} onSelect={model => update({ model })}
              defaultOption={{ label: t("today.backgroundModel"), checked: !draft.model, onSelect: () => update({ model: null }) }}
              trigger={<button id="today-model" type="button" className="flex h-11 w-full items-center justify-between gap-2 rounded-xl border border-line-strong px-3.5 text-sm">
                <span className="truncate">{model?.name ?? t("today.backgroundModel")}</span><ChevronDown aria-hidden className="size-4 shrink-0" />
              </button>}
            />
          </Field>
          {timingOK && <p className="text-sm leading-relaxed text-ink-2">{t("today.frequency", { count: Math.ceil(duration / draft.intervalMinutes) })}</p>}
        </Card>
      </div>
      <Card>
        <SettingRow title={t("today.alerts")} description={alertsAvailable() ? t("today.alertHint") : t("today.alertUnavailable")}>
          <span className="flex items-center gap-2 text-ink-3">
            <Bell className="size-4" aria-hidden />
            <Switch checked={localAlerts && draft.notifications} disabled={!alertsAvailable()} label={t("today.alerts")} onChange={on => void requestAlerts(on)} />
          </span>
        </SettingRow>
      </Card>
      {permissionError && <Notice tone="warn">{t("today.alertBlocked")}</Notice>}
      {conflict && <Notice tone="warn" action={<Button size="sm" onClick={() => setEditing(undefined)}>{t("common.reload")}</Button>}>{t("today.conflict")}</Notice>}
      {missing && <Notice tone="warn">{t("today.missing")}</Notice>}
      {needsSource && <Notice>{t("today.chooseSource")}</Notice>}
      {!validChannels && <Notice tone="bad">{t("today.channelsHint")}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-sm text-sm text-ink-3">{t("today.permissionHint")}</p>
        <Button variant="primary" type="submit" loading={actions.busy} disabled={!canSave}>
          {onboarding ? t("today.enable") : t("common.save")}
        </Button>
      </div>
    </form>
  );
}
