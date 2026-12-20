import { useId, useState } from "react";
import { useSearchParams } from "react-router";
import { CalendarClock, ChevronRight, Info } from "lucide-react";
import { displayOtherAppName } from "@shared/format";
import { BUILT_IN_SCHEDULE_IDS, isScheduledCapabilityLocked, PLUGIN_CAPABILITY_META } from "@shared/capabilities";
import { scheduledConnectorEnabled } from "@shared/scheduled-connectors";
import { BUILT_IN_CONNECTOR_IDS, type DisclosurePolicy, type FolderGrant, type HealthProvider, type ScheduledDisclosurePolicy, type ScheduledFolderPolicy, type ScheduledHealthPolicy } from "@shared/types";
import { Card, Modal, SectionTitle, Switch, Tip } from "@/design/ui";
import { api, type HealthProviderPolicyStatus } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { InactiveScheduledGrant } from "./InactiveScheduledGrant";
import { healthScheduleOptions } from "./HealthPermissionsControl";
import { consentControlId } from "./consentControls";

function isHealthProviderId(id: string): id is HealthProvider {
  return id === "garmin" || id === "oura";
}

function ScheduledConnectorSetting({
  id,
  name,
  description,
  availability,
  healthPolicy,
  onHealthPolicyUpdated,
}: {
  id: string;
  name: string;
  description?: string;
  availability?: string;
  healthPolicy?: HealthProviderPolicyStatus | null;
  onHealthPolicyUpdated?: (provider: HealthProvider, next: HealthProviderPolicyStatus) => void;
}) {
  const t = useT();
  const field = useId();
  const settings = useApp(s => s.settings?.scheduledConnectors);
  const composioDisclosure = useApp(s => s.settings?.composioDisclosure);
  const composioConnected = useApp(s => Boolean(s.runtime?.composioConnected));
  const [saving, setSaving] = useState(false);
  const label = t("schedules.useConnector");
  const checked = scheduledConnectorEnabled(settings, id);
  const change = async (enabled: boolean) => {
    setSaving(true);
    try {
      const result = await attempt(() => api.setScheduledConnector(id, enabled));
      if (result) {
        useApp.getState().set({ settings: result });
        if (!enabled && isHealthProviderId(id) && healthPolicy && healthPolicy.scheduledReadPolicy === "allow") {
          onHealthPolicyUpdated?.(id, { ...healthPolicy, scheduledReadPolicy: "inherit" });
        }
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
  const isHealth = isHealthProviderId(id);
  const isComposio = id === "composio";
  const composioChatPolicy: DisclosurePolicy = composioDisclosure?.policy === "trust" ? "trust" : "ask";
  const composioSchedPolicy: ScheduledDisclosurePolicy =
    composioDisclosure?.scheduledPolicy === "trust" || composioDisclosure?.scheduledPolicy === "ask"
      ? composioDisclosure.scheduledPolicy
      : "inherit";
  const canWidenComposio = composioConnected && checked;
  const inactiveTrust = !canWidenComposio && composioSchedPolicy === "trust";
  const showComposioPolicy = isComposio && (checked || composioSchedPolicy === "trust");
  const composioInheritWidens = composioChatPolicy === "trust" && composioSchedPolicy === "ask";
  const composioSchedHint = composioSchedPolicy === "inherit"
    ? t(composioChatPolicy === "trust" ? "composio.lookup.scheduledHint.inheritTrust" : "composio.lookup.scheduledHint.inheritAsk")
    : t(composioSchedPolicy === "trust" ? "composio.lookup.scheduledHint.trust" : "composio.lookup.scheduledHint.ask");
  const changeComposioScheduledPolicy = async (next: ScheduledDisclosurePolicy | "revoke") => {
    if (!isComposio || saving || next === composioSchedPolicy) return;
    if ((next === "trust" || (next === "inherit" && composioInheritWidens)) && !canWidenComposio) return;
    setSaving(true);
    try {
      const updated = await attempt(() =>
        next === "revoke"
          ? api.revokeComposioDisclosurePolicy("scheduled")
          : api.setComposioDisclosurePolicy({ scheduledPolicy: next }),
      );
      if (updated) {
        useApp.getState().set({ settings: updated.settings });
        useApp.getState().toast(t("composio.lookup.toastScheduled"), "ok");
      }
    } finally {
      setSaving(false);
    }
  };
  const readPolicy = healthPolicy?.readPolicy ?? "chat";
  const schedPolicy = healthPolicy?.scheduledReadPolicy ?? "inherit";
  const owner = Object.entries(PLUGIN_CAPABILITY_META).find(([, meta]) => meta.scheduledId === id);
  const plugin = useApp(s => owner && s.plugins.find(p => p.id === owner[0]));
  const pluginEnabled = plugin?.state === "ready";
  const pluginHint = !owner || isHealth ? undefined
    : plugin?.state === "needs-attention" || plugin?.needsSetup ? t("schedules.pluginSetup")
    : !pluginEnabled ? t("schedules.pluginOff") : undefined;
  const status = availability ?? pluginHint;
  const connected = healthPolicy?.connected === true;
  const canWiden = pluginEnabled && connected && checked;
  const showHealthPolicy = isHealth && !!healthPolicy && (checked || schedPolicy === "allow");
  const healthOptions = healthScheduleOptions(t, readPolicy, schedPolicy, canWiden);
  const changeHealthScheduledPolicy = async (next: ScheduledHealthPolicy | "revoke") => {
    if (!isHealth || !healthPolicy || saving || next === schedPolicy) return;
    if (next !== "revoke" && !healthOptions.some(o => o.value === next && !o.disabled)) return;
    setSaving(true);
    try {
      const updated = await attempt(() =>
        next === "revoke"
          ? api.revokeHealthReadPolicy(id, "scheduled")
          : api.setHealthReadPolicy(id, { scheduledReadPolicy: next }),
      );
      if (updated) onHealthPolicyUpdated?.(id, updated);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="py-2">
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
          {checked && isHealth && !healthPolicy && <p role="status" className="mt-1 text-xs text-ink-3">
            {t(healthPolicy === null ? "connections.checkError" : "common.loading")}
          </p>}
          {locked && <p className="mt-1 text-xs text-ink-3">{id === "desktop" ? t("schedules.desktopLocked") : description}</p>}
        </div>
        <Switch id={field} checked={checked} disabled={saving || locked}
          label={name + " · " + label} onChange={enabled => void change(enabled)} />
      </div>
      {showComposioPolicy && (
        <div className="mt-2 space-y-1.5 border-t border-line/60 pt-2.5" data-consent-control={consentControlId("composio-disclosure-scheduled")}>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="text-xs text-ink-3">
              {t(composioChatPolicy === "trust" ? "composio.lookup.attendedTrust" : "composio.lookup.attendedAsk")}
            </span>
            {inactiveTrust ? (
              <InactiveScheduledGrant label={t("composio.lookup.scheduledAria")} disabled={saving}
                reason={t(checked ? "disclosure.inactiveTrust" : "schedules.inactive")}
                onRevoke={() => void changeComposioScheduledPolicy("revoke")} />
            ) : (
              <select
                aria-label={t("composio.lookup.scheduledAria")}
                value={composioSchedPolicy}
                disabled={saving}
                onChange={(e) => void changeComposioScheduledPolicy(e.target.value as ScheduledDisclosurePolicy)}
                className="min-h-11 w-full shrink-0 rounded-lg border border-line bg-surface px-2.5 text-sm text-ink sm:w-auto sm:min-w-44 sm:max-w-[55%]"
              >
                <option value="inherit" disabled={composioInheritWidens && !canWidenComposio}>
                  {t("schedules.folder.policy.inherit")}
                </option>
                <option value="ask">{t("disclosure.sensitive.ask")}</option>
                <option value="trust" disabled={!canWidenComposio}>
                  {t("disclosure.sensitive.trust")}
                </option>
              </select>
            )}
          </div>
          {!inactiveTrust && (
            <p className="text-xs text-ink-3">{composioConnected ? composioSchedHint : t("composio.lookup.signInToTrust")}</p>
          )}
        </div>
      )}
      {showHealthPolicy && (
        <div className="mt-2 space-y-1.5 border-t border-line/60 pt-2.5" data-consent-control={consentControlId("health-read-scheduled")}>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="text-xs text-ink-3">
              {t(readPolicy === "allow" ? "health.scheduled.attendedAllow" : "health.scheduled.attendedChat")}
            </span>
            {!canWiden && schedPolicy === "allow" ? (
              <InactiveScheduledGrant label={t("health.scheduled.aria", { name })}
                reason={t("health.scheduled.inactive")} disabled={saving} onRevoke={() => void changeHealthScheduledPolicy("revoke")} />
            ) : (
              <select
                aria-label={t("health.scheduled.aria", { name })}
                value={schedPolicy}
                disabled={saving}
                onChange={(e) => void changeHealthScheduledPolicy(e.target.value as ScheduledHealthPolicy)}
                className="min-h-11 w-full shrink-0 rounded-lg border border-line bg-surface px-2.5 text-sm text-ink sm:w-auto sm:min-w-44 sm:max-w-[55%]"
              >
                {healthOptions.map(o => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
              </select>
            )}
          </div>
          {(canWiden || schedPolicy !== "allow") && (
            <p className="text-xs text-ink-3">
              {canWiden ? healthOptions.find(o => o.value === schedPolicy)?.hint
                : !pluginEnabled ? t("health.scheduled.enableToAllow", { name }) : t("health.scheduled.connectToAllow", { name })}
            </p>
          )}
        </div>
      )}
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
          <p className="mt-0.5 break-all font-mono text-xs text-ink-3" title={folder.path}>
            <bdi>{folder.path}</bdi>
          </p>
        </div>
        {!folder.requiresReauthorization && (
          <select
            id={fieldId}
            aria-label={t("schedules.folder.aria", { name: folder.name })}
            value={policy}
            disabled={saving}
            onChange={(e) => void change(e.target.value as ScheduledFolderPolicy)}
            className="min-h-11 w-full shrink-0 rounded-lg border border-line bg-surface px-2.5 text-sm text-ink sm:w-auto sm:min-w-44 sm:max-w-[55%]"
          >
            {options.map((opt) => (
              <option key={opt} value={opt}>
                {t(`schedules.folder.policy.${opt}`)}
              </option>
            ))}
          </select>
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
      <Modal open={isOpen} onOpenChange={handleOpenChange} title={title} description={description} scrollDescription trigger={
        <button type="button" aria-labelledby={titleId} aria-describedby={hintId}
          className="flex w-full items-center gap-3 rounded-2xl px-4 py-4 text-left hover:bg-sunken sm:px-5">
          <CalendarClock className="size-5 shrink-0 text-ink-2" aria-hidden />
          <span className="min-w-0 flex-1">
            <span id={titleId} className="block text-[0.9375rem] font-semibold text-ink">{title}</span>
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
  const updateHealthPolicy = (provider: HealthProvider, next: HealthProviderPolicyStatus) => {
    setHealthPolicies((cur) => ({ ...cur, [provider]: next }));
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
              availability={id === "memory" && !settings.memoryEnabled ? t("schedules.memoryOff") : undefined}
              healthPolicy={isHealthProviderId(id) ? healthPolicies[id] : undefined}
              onHealthPolicyUpdated={isHealthProviderId(id) ? updateHealthPolicy : undefined}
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
              <ScheduledConnectorSetting key={id} id={id} name={name} description={description} availability={availability} />
            ))}
          </Card>
        </section>
      ))}
    </div>
  );
}
