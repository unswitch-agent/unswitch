import { useId, useState } from "react";
import { useSearchParams } from "react-router";
import { CalendarClock, ChevronRight, Info } from "lucide-react";
import { isRoutineEdit } from "@shared/account-changes";
import { displayOtherAppName } from "@shared/format";
import { BUILT_IN_SCHEDULE_IDS, isScheduledCapabilityLocked, PLUGIN_CAPABILITY_META } from "@shared/capabilities";
import { scheduledConnectorEnabled, scheduledPermission, type ScheduledPermission, type ScheduledReadChoice } from "@shared/scheduled-connectors";
import { BUILT_IN_CONNECTOR_IDS, type FolderGrant, type HealthProvider, type ScheduledFolderPolicy, type Settings } from "@shared/types";
import { shownPath } from "@shared/windows-paths";
import { Card, Modal, SectionTitle, Select, Switch, Tip } from "@/design/ui";
import { api, type HealthProviderPolicyStatus, type OpenBudgetReads } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { useSavedPermissions } from "@/lib/useSavedPermissions";
import { ScheduledPermissionSelect, type ScheduledChoice } from "./ScheduledPermission";
import { changeLabel } from "./shared";

function isHealthProviderId(id: string): id is HealthProvider {
  return id === "garmin" || id === "oura";
}

/** The chat permission and scheduled choice of a connector, whichever store owns them. */
function useScheduledChoice(id: string, name: string, { health, onHealth, budget }: {
  health?: HealthProviderPolicyStatus | null;
  onHealth?: (provider: HealthProvider, next: HealthProviderPolicyStatus) => void;
  budget?: OpenBudgetReads | null;
}): ScheduledChoice | undefined {
  const t = useT();
  const enabled = useApp(s => scheduledConnectorEnabled(s.settings.scheduledConnectors, id));
  const conn = useApp(s => s.connections.find(c => c.app === id));
  const saved = useApp(s => s.settings.scheduledReads?.[id]);
  const disclosure = useApp(s => s.settings.composioDisclosure);
  const signedIn = useApp(s => Boolean(s.runtime?.composioConnected));
  const pluginReady = useApp(s => s.plugins.find(p => p.id === id)?.state === "ready");
  const saveSettings = (settings: Settings) => useApp.getState().set({ settings });
  const reads = (chatAllows: boolean) => ({
    label: t("health.scheduled.aria", { name }), chatAllows, inactive: t("health.scheduled.inactive"),
    hints: {
      inherit: t(chatAllows ? "health.scheduled.hint.inheritAllow" : "health.scheduled.hint.inheritChat"),
      ask: t("health.scheduled.hint.chat"), allow: t("health.scheduled.hint.allow"),
    },
  });
  if (id === "composio") {
    const trusted = disclosure?.policy === "trust";
    const scheduled = disclosure?.scheduledPolicy;
    return {
      kind: "composio-disclosure-scheduled", label: t("composio.lookup.scheduledAria"),
      chat: t(trusted ? "disclosure.policy.allow" : "disclosure.policy.ask"), chatAllows: trusted,
      value: scheduled === "trust" ? "allow" : scheduled === "ask" ? "ask" : "inherit",
      usable: enabled && signedIn, inactive: t(enabled ? "disclosure.inactiveTrust" : "schedules.inactive"),
      hints: {
        inherit: t(trusted ? "composio.lookup.scheduledHint.inheritTrust" : "composio.lookup.scheduledHint.inheritAsk"),
        ask: t("composio.lookup.scheduledHint.ask"), allow: t("composio.lookup.scheduledHint.trust"),
      },
      save: async next => {
        const updated = next === "revoke" ? await api.revokeComposioDisclosurePolicy("scheduled")
          : await api.setComposioDisclosurePolicy({ scheduledPolicy: next === "allow" ? "trust" : next });
        saveSettings(updated.settings);
      },
    };
  }
  if (isHealthProviderId(id)) {
    if (!health) return;
    const allows = health.readPolicy === "allow";
    return {
      ...reads(allows), kind: "health-read-scheduled", chat: t(allows ? "disclosure.policy.allow" : "connections.readPolicy.chat"),
      value: health.scheduledReadPolicy === "chat" ? "ask" : health.scheduledReadPolicy, usable: enabled && pluginReady && health.connected,
      save: async next => onHealth?.(id, next === "revoke" ? await api.revokeHealthReadPolicy(id, "scheduled")
        : await api.setHealthReadPolicy(id, { scheduledReadPolicy: next === "ask" ? "chat" : next })),
    };
  }
  const save = async (next: ScheduledReadChoice | "revoke") => saveSettings(await api.setScheduledReads(id, next === "revoke" ? "ask" : next, conn?.accounts));
  if (id === "openbudget") {
    if (!budget) return;
    const allowed = [budget.readPolicy, budget.investmentReadPolicy].filter(policy => policy === "allow").length;
    return {
      ...reads(allowed > 0), kind: "plugin-read-auto", value: saved ?? "inherit", usable: enabled && pluginReady && budget.connected, save,
      chat: t(allowed === 2 ? "disclosure.policy.allow" : allowed ? "schedules.reads.mixed" : "connections.readPolicy.each"),
    };
  }
  if (!conn) return;
  const policy = conn.readPolicy ?? "allow";
  const accounts = policy !== "allow" && !!conn.accountReadGrants?.length;
  const access = conn.access ?? "ask";
  const edits = access === "write" || conn.standing.some(isRoutineEdit);
  const base = reads(policy === "allow" || accounts);
  const follow = t(access === "read" ? "schedules.edits.blocked" : edits ? "schedules.edits.allowed" : "schedules.edits.asks");
  return {
    ...base, label: t("schedules.permissionFor", { name }), chatAllows: base.chatAllows || edits,
    changes: { chat: changeLabel(access), hints: { inherit: follow, allow: follow, ask: access === "read" ? follow : t("schedules.edits.askFirst") } }, kind: "account-read-auto", value: saved ?? "inherit", save,
    usable: enabled && conn.state === "ready" && !conn.userDisabled && !conn.disconnected && !conn.uninstalled,
    chat: t(`connections.readPolicy.${policy}`), hints: accounts ? { ...base.hints, inherit: t("schedules.reads.savedAccounts") } : base.hints,
  };
}

/** Every row says how the permissions saved in chat apply to it. */
function permissionNote(t: ReturnType<typeof useT>, id: string): string | undefined {
  const notes: Record<ScheduledPermission, string | undefined> = {
    reads: undefined, lookups: undefined, locked: undefined,
    saved: t("schedules.savedPermissions"), review: t("schedules.reviewRequired"), changes: t("schedules.reviewChanges"),
    folders: t("schedules.folderRules"), none: t("schedules.noPermission"),
  };
  return notes[scheduledPermission(id)];
}

function ScheduledConnectorSetting({ id, name, description, availability, unconfirmed, unconfirmedEdits, health, onHealth, budget }: {
  id: string;
  name: string;
  description?: string;
  availability?: string;
  /** The vault would still stop a run for a read this row allows. */
  unconfirmed?: boolean;
  /** The same, for a routine edit. */
  unconfirmedEdits?: boolean;
  health?: HealthProviderPolicyStatus | null;
  onHealth?: (provider: HealthProvider, next: HealthProviderPolicyStatus) => void;
  budget?: OpenBudgetReads | null;
}) {
  const t = useT();
  const field = useId();
  const settings = useApp(s => s.settings?.scheduledConnectors);
  const [saving, setSaving] = useState(false);
  const checked = scheduledConnectorEnabled(settings, id);
  const choice = useScheduledChoice(id, name, { health, onHealth, budget });
  const change = async (enabled: boolean) => {
    setSaving(true);
    try {
      const result = await attempt(() => api.setScheduledConnector(id, enabled));
      if (result) {
        useApp.getState().set({ settings: result });
        if (!enabled && isHealthProviderId(id) && health?.scheduledReadPolicy === "allow") onHealth?.(id, { ...health, scheduledReadPolicy: "inherit" });
      }
    } finally { setSaving(false); }
  };
  const labelNode = (
    <label htmlFor={field} className={description ? "inline-flex cursor-help items-center gap-1.5" : undefined}>
      <span>{name}</span>
      {description && <Info className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
    </label>
  );
  const locked = isScheduledCapabilityLocked(id);
  const owner = Object.entries(PLUGIN_CAPABILITY_META).find(([, meta]) => meta.scheduledId === id);
  const plugin = useApp(s => owner && s.plugins.find(p => p.id === owner[0]));
  const pluginHint = !owner ? undefined
    : plugin?.state === "needs-attention" || plugin?.needsSetup || (plugin?.state === "ready" && (health ?? budget)?.connected === false) ? t("schedules.pluginSetup")
    : plugin?.state !== "ready" ? t("schedules.pluginOff") : undefined;
  const problem = availability ?? pluginHint;
  const status = problem ?? permissionNote(t, id);
  // Never show a guessed permission while it loads or after a failure.
  const loading = !problem && (isHealthProviderId(id) ? !health : id === "openbudget" && !budget);
  return (
    <div className="py-2" data-scheduled-connector={id} data-scheduled-permission={scheduledPermission(id)}>
      <div className="flex min-h-11 min-w-0 items-center justify-between gap-4">
        <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
          {description ? (
            <Tip label={description} side="top">
              <span tabIndex={0} aria-label={`${name}: ${description}`} title={description}
                className="inline-flex max-w-full items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-accent">
                {labelNode}
              </span>
            </Tip>
          ) : labelNode}
          {!locked && checked && status && <p className="mt-1 text-xs text-ink-3">{status}</p>}
          {checked && loading && <p role="status" className="mt-1 text-xs text-ink-3">
            {t((isHealthProviderId(id) ? health : budget) === null ? "connections.checkError" : "common.loading")}
          </p>}
          {locked && <p className="mt-1 text-xs text-ink-3">{id === "desktop" ? t("schedules.desktopLocked") : description}</p>}
        </div>
        <Switch id={field} checked={checked} disabled={saving || locked}
          label={name + " · " + t("schedules.useConnector")} onChange={enabled => void change(enabled)} />
      </div>
      {choice && (checked || choice.value === "allow") && <ScheduledPermissionSelect name={name} choice={choice} unconfirmed={unconfirmed} unconfirmedEdits={unconfirmedEdits} />}
    </div>
  );
}

function ScheduledFolderSetting({ folder }: { folder: FolderGrant }) {
  const t = useT();
  const fieldId = useId();
  const enabled = useApp(s => scheduledConnectorEnabled(s.settings.scheduledConnectors, "local-files"));
  const [saving, setSaving] = useState(false);
  const policy: ScheduledFolderPolicy =
    folder.scheduledPolicy && (folder.mode === "write" || folder.scheduledPolicy === "off" || folder.scheduledPolicy === "read")
      ? folder.scheduledPolicy
      : "inherit";

  const attendedLabel =
    folder.mode === "read"
      ? t("schedules.folder.attendedRead")
      : folder.writePolicy === "never"
        ? t("schedules.folder.attendedNever")
        : t("schedules.folder.attendedAsk");

  const options: ScheduledFolderPolicy[] =
    folder.mode === "write" ? ["inherit", "off", "read", "ask", "never"]
      : policy === "read" ? ["inherit", "off", "read"] : ["inherit", "off"];

  const change = async (next: ScheduledFolderPolicy) => {
    setSaving(true);
    try {
      const updated = await attempt(() => api.patchFolder(folder.id, { scheduledPolicy: next }));
      if (updated) useApp.getState().set({ folders: updated });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <label htmlFor={fieldId} className="text-sm font-medium text-ink">
              {folder.name}
            </label>
            <span className="text-xs text-ink-3">{attendedLabel}</span>
          </div>
          <p className="mt-0.5 break-all font-mono text-xs text-ink-3" title={shownPath(folder.path)}>
            <bdi>{shownPath(folder.path)}</bdi>
          </p>
        </div>
        {!folder.requiresReauthorization && (
          <Select
            id={fieldId}
            aria-label={t("schedules.folder.aria", { name: folder.name })}
            value={policy}
            disabled={saving}
            onChange={chosen => void change(chosen as ScheduledFolderPolicy)} className="w-full shrink-0 sm:w-auto sm:min-w-44 sm:max-w-[55%]">
            {options.map((opt) => (
              <option key={opt} value={opt}>
                {t(`schedules.folder.policy.${opt}`)}
              </option>
            ))}
          </Select>
        )}
      </div>
      {folder.requiresReauthorization ? (
        <p className="mt-1.5 text-xs text-ink-2">{t("folders.reauthorize")}</p>
      ) : (
        <p className="mt-1.5 text-xs text-ink-3">
          {!enabled ? t("schedules.folder.inactive")
            : folder.mode === "read" && policy === "inherit" ? t("schedules.folder.hint.read") : t(`schedules.folder.hint.${policy}`)}
          {enabled && folder.mode === "read" && policy !== "off" ? ` ${t("schedules.folder.readOnlyLocked")}` : ""}
        </p>
      )}
    </div>
  );
}

const builtIns = BUILT_IN_SCHEDULE_IDS;

export function ScheduledAccessCard() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const titleId = useId();
  const hintId = useId();
  const title = t("schedules.access.title");
  const description = t("schedules.access.description");
  const deepLinked = searchParams.get("scheduledAccess") === "1";
  const isOpen = open || deepLinked;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next && deepLinked) {
      const updated = new URLSearchParams(searchParams);
      updated.delete("scheduledAccess");
      setSearchParams(updated, { replace: true });
    }
  };

  return (
    <Card>
      <Modal open={isOpen} voice="hands" onOpenChange={handleOpenChange} title={title} description={description} scrollDescription trigger={
        <button type="button" aria-labelledby={titleId} aria-describedby={hintId}
          className="flex w-full items-center gap-3 rounded-2xl px-4 py-4 text-left hover:bg-sunken sm:px-5">
          <CalendarClock className="size-5 shrink-0 text-ink-2" aria-hidden />
          <span className="min-w-0 flex-1">
            <span id={titleId} className="block row-title">{title}</span>
            <span id={hintId} className="mt-0.5 block text-sm text-ink-2">{description}</span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
        </button>
      }>
        <ScheduledAccessGroups />
      </Modal>
    </Card>
  );
}

function ScheduledAccessGroups() {
  const t = useT();
  const connections = useApp(s => s.connections);
  const otherApps = useApp(s => s.otherApps);
  const appStatuses = useApp(s => s.otherAppStatuses);
  const servers = useApp(s => s.mcpServers);
  const folders = useApp(s => s.folders);
  const plugins = useApp(s => s.plugins);
  const settings = useApp(s => s.settings);
  const { permissions, reload } = useSavedPermissions(settings);
  const gaps = permissions?.unconfirmed?.schedules;
  const editGaps = permissions?.unconfirmed?.edits;
  const composioConnected = useApp(s => s.runtime?.composioConnected);
  const hosted = !scheduledConnectorEnabled(settings.scheduledConnectors, "composio") ? t("schedules.hostedOff")
    : !composioConnected ? t("schedules.hostedSignedOut") : undefined;
  const [healthPolicies, setHealthPolicies] = useState<Partial<Record<HealthProvider, HealthProviderPolicyStatus | null>>>({});
  useFocusReload((isActive) => {
    void api
      .getHealthPermissions()
      .then((res) => {
        if (isActive()) setHealthPolicies(res?.policies ?? { garmin: null, oura: null });
      })
      .catch(() => { if (isActive()) setHealthPolicies({ garmin: null, oura: null }); });
  }, [plugins, settings]);
  const [budget, setBudget] = useState<OpenBudgetReads | null>();
  const budgetReady = plugins.some(p => p.id === "openbudget" && p.state === "ready");
  useFocusReload(isActive => {
    if (!budgetReady) return;
    void api.getOpenBudgetReads().then(next => { if (isActive()) setBudget(next); }).catch(() => { if (isActive()) setBudget(null); });
  }, [budgetReady, plugins, settings]);
  const updateHealthPolicy = (provider: HealthProvider, next: HealthProviderPolicyStatus) => {
    setHealthPolicies((cur) => ({ ...cur, [provider]: next }));
    // Confirming the same answer changes no setting, only what the vault holds.
    reload();
  };
  const tools = [
    ...BUILT_IN_CONNECTOR_IDS.map(id => ({
      id,
      name: t(`web.connectors.${id}`),
      description: t(`schedules.connectorDesc.${id}`),
    })),
    ...builtIns.map(id => ({
      id,
      name: t(`schedules.connector.${id}`),
      description: t(`schedules.connectorDesc.${id}`),
    })),
  ];
  const appGroups = [
    { title: t("schedules.access.apps"), entries: [
      ...connections.map(conn => ({
        id: conn.app,
        availability: conn.userDisabled || conn.state === "disabled" ? t("schedules.appOff")
          : conn.state !== "ready" ? t("schedules.appSetup")
          : conn.connector === "composio" ? hosted : undefined,
        name: conn.name,
        description: t(`connections.description.${conn.app}`),
      })),
      ...otherApps.map(app => ({
        id: `other:${app.id}`,
        availability: app.access === "off" ? t("schedules.appOff")
          : app.access === "read" && app.id !== "composio_search" ? t("schedules.callsBlocked")
          : hosted ?? (app.id === "composio_search" ? undefined
            : appStatuses?.[app.id]?.status === "inactive" || appStatuses?.[app.id]?.status === "needs-attention"
              ? t("schedules.appSetup") : t("schedules.reviewRequired")),
        name: displayOtherAppName(app),
        description: t("schedules.connectorDesc.otherApp"),
      })),
    ] },
    { title: t("mcp.title"), entries: servers.map(server => ({
      id: `mcp:${server.id}`,
      availability: !server.enabled ? t("schedules.serverOff")
        : server.access === "read" ? t("schedules.callsBlocked") : t("schedules.reviewRequired"),
      name: server.name,
      description: t("schedules.connectorDesc.mcpServer"),
    })) },
  ];
  return (
    <div className="space-y-5">
      <section>
        <SectionTitle>{t("schedules.access.tools")}</SectionTitle>
        <Card className="divide-y divide-line px-4 sm:px-5">
          {tools.map(({ id, name, description }) => (
            <ScheduledConnectorSetting
              key={id}
              id={id}
              name={name}
              description={description}
              availability={id === "memory" && !settings.memoryEnabled ? t("schedules.memoryOff")
                : id === "composio" && !composioConnected ? t("schedules.composioSignedOut") : undefined}
              unconfirmed={gaps?.includes(id)}
              health={isHealthProviderId(id) ? healthPolicies[id] : undefined}
              onHealth={updateHealthPolicy}
              budget={id === "openbudget" ? budget : undefined}
            />
          ))}
        </Card>
      </section>

      {folders.length > 0 && (
        <section>
          <SectionTitle>{t("schedules.access.folders")}</SectionTitle>
          <p className="mb-2 text-xs text-ink-3">{t("schedules.access.foldersHint")}</p>
          <Card className="divide-y divide-line px-4 sm:px-5">
            {folders.map(folder => (
              <ScheduledFolderSetting key={folder.id} folder={folder} />
            ))}
          </Card>
        </section>
      )}

      {appGroups.filter(group => group.entries.length > 0).map(({ title, entries }) => (
        <section key={title}>
          <SectionTitle>{title}</SectionTitle>
          <Card className="divide-y divide-line px-4 sm:px-5">
            {entries.map(({ id, name, description, availability }) => (
              <ScheduledConnectorSetting key={id} id={id} name={name} description={description} availability={availability} unconfirmed={gaps?.includes(id)} unconfirmedEdits={editGaps?.includes(id)} />
            ))}
          </Card>
        </section>
      ))}
    </div>
  );
}
