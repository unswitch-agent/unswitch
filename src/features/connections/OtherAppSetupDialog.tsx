import { displayOtherAppName } from "@shared/format";
import { scheduledConnectorEnabled } from "@shared/scheduled-connectors";
import type { DisclosurePolicy, OtherApp, OtherAppStatusResult } from "@shared/types";
import { ArrowRight, CircleCheck, ExternalLink, Plug, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button, Choices, LinkButton, Modal, Notice, Spinner, StatusPill, Switch } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { openBlankTab, safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import { ComposioAccount } from "./ComposioAccount";
import { disclosureTrustControlId } from "./consentControls";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";
import { mergeOtherAppStatuses } from "./otherAppStatusCache";
import { accessLabel } from "./shared";
import { useOAuthPolling } from "./useOAuthPolling";

const POLL_MS = 3000;
const GIVE_UP_MS = 6 * 60_000;


type Step = "configure" | "checking" | "waiting" | "done" | "error";

export function OtherAppSetupDialog() {
  const setup = useApp((s) => s.setupOtherApp);
  if (!setup) return null;
  return <OtherAppSetupFlow key={setup.id} setup={setup} />;
}

function OtherAppSetupFlow({ setup }: { setup: { id: string; name?: string; connected?: boolean } }) {
  const t = useT();
  const scheduledId = useId();
  const id = setup.id.trim().toLowerCase();
  const otherApps = useApp((s) => s.otherApps);
  const composioConnected = useApp((s) => Boolean(s.runtime?.composioConnected));
  const scheduledConnectors = useApp((s) => s.settings.scheduledConnectors);
  const saved = otherApps.find((a) => a.id === id);
  const displayName = displayOtherAppName({ id, name: setup.name?.trim() || saved?.name });

  const initialScheduled = scheduledConnectorEnabled(scheduledConnectors, `other:${id}`);
  const storedStatus = useApp((s) => s.otherAppStatuses?.[id]);
  const [access, setAccess] = useState<OtherApp["access"]>(saved?.access ?? "ask");
  const [disclosure, setDisclosure] = useState<DisclosurePolicy>(saved?.disclosurePolicy ?? "ask");
  const [scheduled, setScheduled] = useState<boolean>(initialScheduled);
  const [step, setStep] = useState<Step>("configure");
  const [statusValue, setStatusValue] = useState<OtherAppStatusResult["status"]>(
    storedStatus?.status ?? (setup.connected ? "active" : "unknown"),
  );
  const [connected, setConnected] = useState<boolean>(Boolean(setup.connected || storedStatus?.status === "active"));
  const [accountCount, setAccountCount] = useState<number | undefined>(storedStatus?.accountCount);
  const [accounts, setAccounts] = useState<string[]>(storedStatus?.accounts ?? []);
  const [chatGrants, setChatGrants] = useState<
    { chatId: string; chatTitle: string; appId: string; appName: string; accountLabel?: string; grantKey: string }[]
  >([]);
  const [revokingGrantKey, setRevokingGrantKey] = useState<string | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const [viaDashboard, setViaDashboard] = useState(false);
  const [tabBlocked, setTabBlocked] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [notActiveYet, setNotActiveYet] = useState(false);
  const [checking, setChecking] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const alive = useRef(true);

  const recordStatus = (res: OtherAppStatusResult) => mergeOtherAppStatuses({ [id]: res });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const hasSavedApp = Boolean(saved);

  useEffect(() => {
    let cancelled = false;
    if (hasSavedApp && id !== "composio_search") {
      void api
        .listChatGrants()
        .then((res) => {
          if (!cancelled && alive.current && res?.otherAppGrants) {
            setChatGrants(res.otherAppGrants.filter((g) => g.appId === id));
          }
        })
        .catch(() => undefined);
    }
    if (!composioConnected || id === "composio_search") {
      return () => {
        cancelled = true;
      };
    }
    setCheckingStatus(true);
    void api
      .checkOtherAppStatus(id, { readOnly: true })
      .then((res) => {
        if (cancelled || !alive.current) return;
        if (res.status !== "unknown") {
          setConnected(res.connected);
          setStatusValue(res.status);
          if (res.accountCount !== undefined) setAccountCount(res.accountCount);
          if (res.accounts) setAccounts(res.accounts);
          mergeOtherAppStatuses({ [id]: res });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && alive.current) setCheckingStatus(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, composioConnected, hasSavedApp]);

  const close = () => useApp.getState().set({ setupOtherApp: null });

  const checkStatus = async (readOnly: boolean): Promise<boolean> => {
    try {
      const res = await api.checkOtherAppStatus(id, { readOnly });
      if (!alive.current) return false;
      setCheckFailed(false);
      if (res.status !== "unknown") {
        setStatusValue(res.status);
        if (res.accountCount !== undefined) setAccountCount(res.accountCount);
        if (res.accounts) setAccounts(res.accounts);
        recordStatus(res);
      }
      if (res.connected) {
        setConnected(true);
        setStatusValue("active");
        setNotActiveYet(false);
        setStep("done");
        return true;
      }
      return false;
    } catch {
      if (alive.current) setCheckFailed(true);
      return false;
    }
  };

  useOAuthPolling({
    active: step === "waiting",
    intervalMs: POLL_MS,
    timeoutMs: GIVE_UP_MS,
    pollOnFocus: true,
    resetKey: id,
    onPoll: () => checkStatus(true),
    onTimeout: () => {
      setError(t("connectDialog.timeout"));
      setStep("error");
    },
  });

  const persistPermissions = async () => {
    const effectiveDisclosure: DisclosurePolicy = access === "off" ? "ask" : disclosure;
    const nextApps = await api.setOtherApp(id, access, effectiveDisclosure, displayName);
    if (!alive.current) return false;
    useApp.getState().set({ otherApps: nextApps });
    if (access !== "off" && scheduled !== initialScheduled) {
      const nextSettings = await api.setScheduledConnector(`other:${id}`, scheduled);
      if (!alive.current) return false;
      useApp.getState().set({ settings: nextSettings });
    }
    if (access !== "ask") setChatGrants([]);
    return true;
  };

  const saveAndConnect = async (forceConnect = false) => {
    const shouldConnect = forceConnect || (access !== "off" && id !== "composio_search" && !connected);
    const tab = shouldConnect ? openBlankTab() : null;
    setBusy(true);
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setTabBlocked(false);
    setCheckFailed(false);
    setNotActiveYet(false);
    if (shouldConnect) setStep("checking");
    try {
      const ok = await persistPermissions();
      if (!ok) {
        tab?.close();
        return;
      }
      if (!shouldConnect) {
        if (access === "off") {
          close();
          return;
        }
        setStep("done");
        return;
      }
      const reply = await api.connectOtherApp(id, forceConnect ? { reinitiate: true } : undefined);
      if (!alive.current) {
        tab?.close();
        return;
      }
      if (reply.connected || !reply.redirectUrl) {
        tab?.close();
        const nextCount = reply.accountCount ?? accountCount;
        const nextAccts = reply.accounts?.length ? reply.accounts : accounts;
        setStatusValue("active");
        if (nextCount !== undefined) setAccountCount(nextCount);
        if (nextAccts.length) setAccounts(nextAccts);
        recordStatus({
          id,
          connected: true,
          status: "active",
          ...(nextCount !== undefined ? { accountCount: nextCount } : {}),
          ...(nextAccts.length ? { accounts: nextAccts } : {}),
        });
        setConnected(true);
        setStep("done");
        return;
      }
      const target = safeExternalUrl(reply.redirectUrl);
      if (!target) {
        tab?.close();
        throw new Error(t("connectDialog.badUrl"));
      }
      setSignInUrl(target);
      setViaDashboard(Boolean(reply.viaDashboard));
      if (tab && !tab.closed) tab.location.href = target;
      else setTabBlocked(true);
      setStep("waiting");
    } catch (err) {
      tab?.close();
      if (!alive.current) return;
      setError(err instanceof Error ? err.message : t("connectDialog.openError"));
      setStep("error");
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const checkNow = async () => {
    setChecking(true);
    setNotActiveYet(false);
    const readyNow = await checkStatus(false);
    if (!alive.current) return;
    setChecking(false);
    if (!readyNow) setNotActiveYet(true);
  };

  const revokeChatGrant = async (chatId: string, grantKey: string) => {
    const rowKey = `${chatId}:${grantKey}`;
    setRevokingGrantKey(rowKey);
    const res = await attempt(() => api.revokeChatGrant({ kind: "other-app", chatId, grantKey }));
    if (!alive.current) return;
    setRevokingGrantKey(null);
    if (res) {
      setChatGrants((cur) => cur.filter((g) => !(g.chatId === chatId && g.grantKey === grantKey)));
    }
  };

  const removeApp = async () => {
    setRemoving(true);
    const next = await attempt(() => api.removeOtherApp(id));
    if (!alive.current) return;
    setRemoving(false);
    if (next) {
      const nextStatuses = { ...useApp.getState().otherAppStatuses };
      delete nextStatuses[id];
      useApp.getState().set({ otherApps: next, otherAppStatuses: nextStatuses, setupOtherApp: null });
      useApp.getState().toast(t("connections.otherApps.removedToast", { name: displayName }));
    }
  };

  const isOff = access === "off";
  const supportsVerifiedReads = id === "composio_search";
  const canSubmit = isOff || id === "composio_search" || composioConnected;
  const connectedBadge = connected
    ? (accountCount ?? 0) > 1
      ? t("connections.otherApps.composioConnectedAccounts", { count: accountCount! })
      : t("connections.otherApps.composioConnected")
    : t("connections.otherApps.composioNotConnected");
  const accessChoices: { value: OtherApp["access"]; label: string; hint: string }[] = [
    { value: "ask", label: t("connections.access.ask"), hint: t("otherAppDialog.askHint") },
    ...(supportsVerifiedReads || saved?.access === "read"
      ? [{ value: "read" as const, label: t("connections.access.read"), hint: t("otherAppDialog.readHint") }]
      : []),
    { value: "off", label: t("connections.access.off"), hint: t("otherAppDialog.offHint") },
  ];

  const title =
    step === "configure" || step === "checking"
      ? t("otherAppDialog.titleSetup", { name: displayName })
      : step === "waiting"
        ? t("otherAppDialog.titleWaiting", { name: displayName })
        : step === "done"
          ? t("otherAppDialog.titleDone", { name: displayName })
          : t("otherAppDialog.titleError", { name: displayName });

  const footer =
    step === "configure" ? (
      <>
        <Button variant="ghost" disabled={busy || removing} onClick={close}>
          {t("common.cancel")}
        </Button>
        {!isOff && id !== "composio_search" && statusValue === "needs-attention" && composioConnected && (
          <Button variant="secondary" disabled={busy || removing || checkingStatus} onClick={() => void saveAndConnect(true)}>
            {t("otherAppDialog.reconnect")}
          </Button>
        )}
        <Button
          variant="primary"
          loading={busy}
          disabled={!canSubmit || removing || (checkingStatus && !isOff && id !== "composio_search")}
          onClick={() => void saveAndConnect(false)}
        >
          {isOff || connected || id === "composio_search" ? t("otherAppDialog.save") : t("otherAppDialog.saveAndConnect")}
          {!isOff && !connected && id !== "composio_search" && <ArrowRight className="size-4" aria-hidden />}
        </Button>
      </>
    ) : step === "waiting" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button variant="secondary" loading={checking} onClick={() => void checkNow()}>
          {t("connectDialog.finished")}
        </Button>
      </>
    ) : step === "done" ? (
      <Button variant="primary" onClick={close}>
        {t("common.done")}
      </Button>
    ) : step === "error" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.close")}
        </Button>
        <Button variant="primary" onClick={() => void saveAndConnect(statusValue === "needs-attention")}>
          {t("common.tryAgain")}
        </Button>
      </>
    ) : undefined;

  return (
    <Modal open onOpenChange={(open) => !open && !busy && !removing && close()} title={title} footer={footer}>
      {step === "configure" && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunken/60 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-ink-2" aria-hidden>
                <Plug className="size-4" />
              </span>
              <div className="min-w-0">
                <p className="text-xs text-ink-3">{t("otherAppDialog.slugLabel")}</p>
                <p className="truncate font-mono text-xs font-medium text-ink">{id}</p>
              </div>
            </div>
            {id !== "composio_search" && (
              <div className="flex flex-wrap items-center gap-2">
                {checkingStatus && (
                  <span className="inline-flex items-center gap-1 text-xs text-ink-3" role="status">
                    <Spinner className="size-3" />
                    <span className="sr-only">{t("otherAppDialog.checkingStatus")}</span>
                  </span>
                )}
                <StatusPill tone={connected ? "ok" : "neutral"}>
                  {connectedBadge}
                </StatusPill>
                {connected && (
                  <a
                    href="https://connect.composio.dev"
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-1 text-xs font-medium text-ink-2 underline underline-offset-2 hover:text-ink"
                  >
                    {t("connections.manageInComposio")}
                    <ExternalLink className="size-3" aria-hidden />
                  </a>
                )}
              </div>
            )}
          </div>

          {!isOff && !composioConnected && id !== "composio_search" && <ComposioAccount compact />}

          {connected && ((accountCount ?? 0) > 1 || accounts.length > 1) && (
            <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connections.otherApps.duplicateTitle")}>
              <div className="space-y-2.5">
                <p className="[overflow-wrap:anywhere]">
                  {accounts.length > 0
                    ? t("connections.otherApps.duplicateBodyNamed", {
                        name: displayName,
                        count: accountCount ?? accounts.length,
                        accounts: accounts.join(", "),
                      })
                    : t("connections.otherApps.duplicateBodyCount", {
                        name: displayName,
                        count: accountCount ?? 2,
                      })}
                </p>
                <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" variant="secondary" size="sm">
                  <ExternalLink className="size-3.5" aria-hidden />
                  {t("connections.otherApps.manageDuplicates")}
                </LinkButton>
              </div>
            </Notice>
          )}

          <div>
            <p className="mb-2 text-sm font-medium text-ink">{t("otherAppDialog.permissionsTitle")}</p>
            <Choices<OtherApp["access"]>
              label={t("otherAppDialog.permissionsTitle")}
              value={access}
              onChange={setAccess}
              disabled={busy}
              options={accessChoices}
            />
            {!supportsVerifiedReads && access === "read" && (
              <Notice tone="warn" className="mt-3" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t("connections.otherApps.readOnlyBlocksHint", { name: displayName })}</span>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => setAccess("ask")}>
                    {t("connections.otherApps.switchToAsk")}
                  </Button>
                </div>
              </Notice>
            )}
          </div>

          {!isOff && (
            <>
              <div className="space-y-2" data-consent-control={disclosureTrustControlId("other-app")}>
                <div>
                  <p className="text-sm font-medium text-ink">{t("disclosure.sensitiveCheck")}</p>
                  <p className="text-[0.8125rem] text-ink-3">{t("disclosure.sensitiveCheckHint")}</p>
                </div>
                <DisclosurePolicyControl
                  label={t("disclosure.sensitiveCheck")}
                  value={disclosure}
                  onChange={setDisclosure}
                  disabled={busy}
                  variant="choices"
                />
              </div>

              <div className="flex items-start justify-between gap-4 rounded-2xl border border-line bg-surface px-4 py-3">
                <label htmlFor={scheduledId} className="min-w-0 flex-1 cursor-pointer">
                  <span className="block text-sm font-medium text-ink">{t("otherAppDialog.scheduledLabel")}</span>
                  <span className="mt-0.5 block text-[0.8125rem] text-ink-3">
                    {t("otherAppDialog.scheduledHint", { name: displayName })}
                  </span>
                </label>
                <Switch
                  id={scheduledId}
                  checked={scheduled}
                  onChange={setScheduled}
                  disabled={busy}
                  label={t("otherAppDialog.scheduledLabel")}
                />
              </div>
            </>
          )}

          {saved && chatGrants.length > 0 && (
            <section className="space-y-2.5 border-t border-line pt-4">
              <div>
                <p className="text-sm font-medium text-ink">{t("connections.otherApps.chatGrantsTitle")}</p>
                <p className="mt-0.5 text-[0.8125rem] text-ink-3">{t("connections.otherApps.chatGrantsHint")}</p>
              </div>
              <div className="divide-y divide-line rounded-xl border border-line bg-sunken/40">
                {chatGrants.map((g) => {
                  const rowKey = `${g.chatId}:${g.grantKey}`;
                  return (
                    <div key={rowKey} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-xs text-ink-2">
                        {g.chatTitle}{g.accountLabel ? ` (${g.accountLabel})` : ""}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || removing || revokingGrantKey !== null}
                        loading={revokingGrantKey === rowKey}
                        onClick={() => void revokeChatGrant(g.chatId, g.grantKey)}
                      >
                        {t("connections.revokeHealth")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {saved && (
            <section className="border-t border-line pt-4">
              {confirmingRemove ? (
                <div className="space-y-3 rounded-2xl border border-line bg-bad-soft px-4 py-4">
                  <p className="text-[0.9375rem] font-medium text-ink">
                    {t("connections.otherApps.removeConfirmTitle", { name: displayName })}
                  </p>
                  <p className="text-sm text-ink-2">
                    {t("connections.otherApps.removeConfirmBody", { name: displayName })}
                  </p>
                  {id !== "composio_search" && (
                    <div className="space-y-2.5">
                      <p className="text-sm text-ink-3">
                        {t("connections.otherApps.removeConfirmComposioNote", { name: displayName })}
                      </p>
                      <LinkButton
                        href="https://connect.composio.dev"
                        target="_blank"
                        rel="noreferrer noopener"
                        variant="secondary"
                        size="sm"
                      >
                        <ExternalLink className="size-3.5" aria-hidden />
                        {t("connections.manageInComposio")}
                      </LinkButton>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      variant="danger"
                      size="sm"
                      loading={removing}
                      disabled={busy}
                      icon={<Trash2 className="size-4" aria-hidden />}
                      onClick={() => void removeApp()}
                    >
                      {t("common.remove")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy || removing}
                      onClick={() => setConfirmingRemove(false)}
                    >
                      {t("common.cancel")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 basis-52">
                    <p className="text-sm font-medium text-ink">{t("connections.otherApps.removeSectionTitle")}</p>
                    <p className="mt-0.5 text-[0.8125rem] text-ink-3">
                      {t("connections.otherApps.removeSectionDesc", { name: displayName })}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy || removing}
                    icon={<Trash2 className="size-3.5" aria-hidden />}
                    onClick={() => setConfirmingRemove(true)}
                  >
                    {t("common.remove")}
                  </Button>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {step === "checking" && (
        <div className="flex flex-col items-center py-8 text-center" role="status" aria-live="polite">
          <Spinner className="size-6" />
          <p className="mt-4 font-medium text-ink">{t("otherAppDialog.gettingPage")}</p>
          <p className="mt-1 max-w-xs text-sm text-ink-3">{t("otherAppDialog.pageWillOpen", { name: displayName })}</p>
        </div>
      )}

      {step === "waiting" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          <span className="grid size-12 place-items-center rounded-2xl bg-sunken text-ink-2" aria-hidden>
            <Plug className="size-6" />
          </span>
          <p className="mt-4 font-medium text-ink">{t("otherAppDialog.waitingBody", { name: displayName })}</p>
          <p className="mt-1 max-w-sm text-sm text-ink-2">
            {viaDashboard ? t("connectDialog.dashboardHint") : t("connectDialog.updatesOnOwn")}
          </p>
          {signInUrl &&
            (tabBlocked ? (
              <LinkButton href={signInUrl} target="_blank" rel="noreferrer noopener" className="mt-5" onClick={() => setTabBlocked(false)}>
                <ExternalLink className="size-4" aria-hidden />
                {viaDashboard ? t("connectDialog.openComposio") : t("models.openSignInPage")}
              </LinkButton>
            ) : (
              <a
                href={signInUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="mt-4 inline-flex min-h-10 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-accent underline decoration-accent-line underline-offset-4 hover:decoration-accent"
              >
                {viaDashboard ? t("connectDialog.openComposio") : t("connectDialog.openAgain")}
                <ExternalLink className="size-3.5" aria-hidden />
              </a>
            ))}
          <div className="mt-4 flex items-center gap-2 text-[0.8125rem] text-ink-3">
            <Spinner className="size-3.5" />
            {checkFailed ? t("connectDialog.stillWaitingError") : t("connectDialog.waitingConfirm", { vendor: viaDashboard ? "Composio" : displayName })}
          </div>
          {notActiveYet && (
            <Notice tone="warn" className="mt-4 w-full text-left" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
              {t("otherAppDialog.notConnectedYet", { name: displayName })}
            </Notice>
          )}
        </div>
      )}

      {step === "done" && (
        <div className="flex flex-col items-center space-y-4 py-6 text-center" role="status" aria-live="polite">
          <span className="grid size-12 place-items-center rounded-full bg-ok-soft text-ok">
            <CircleCheck className="size-6" aria-hidden />
          </span>
          <p className="max-w-sm text-sm font-medium text-ink">
            {connected
              ? t("otherAppDialog.savedConnected", { name: displayName, access: accessLabel(access) })
              : t("otherAppDialog.savedOnly", { name: displayName, access: accessLabel(access) })}
          </p>
          {!supportsVerifiedReads && access === "read" && (
            <Notice tone="warn" className="w-full text-left" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
              {t("connections.otherApps.readOnlyBlocksHint", { name: displayName })}
            </Notice>
          )}
        </div>
      )}

      {step === "error" && (
        <div className="space-y-4">
          <Notice tone="bad" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.notCompletedTitle")}>
            {t("connectDialog.notCompletedBody", { error: error ?? t("connectDialog.somethingWrong") })}
          </Notice>
          <p className="text-[0.8125rem] text-ink-2">{t("otherAppDialog.errorSavedHint")}</p>
          <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" variant="secondary">
            <ExternalLink className="size-4" aria-hidden />
            {t("connectDialog.openComposio")}
          </LinkButton>
        </div>
      )}
    </Modal>
  );
}
