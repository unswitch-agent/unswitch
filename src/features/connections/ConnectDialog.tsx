import { SignInProgress } from "./SignInProgress";
import { EnableConnectionDialog } from "./EnableConnectionDialog";
import type { Connection } from "@shared/types";
import { ArrowRight, CircleCheck, ExternalLink, Plus, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AppIcon } from "@/design/icons";
import { Button, Field, LinkButton, Modal, Notice, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { openBlankTab, safeExternalUrl } from "@/lib/safeUrl";
import { STORAGE_KEYS } from "@/lib/storage";
import { useApp } from "@/lib/store";
import { ComposioAccount } from "./ComposioAccount";
import { DirectConnectFlow } from "./DirectConnectFlow";
import { activeAccountsOf, ConnectedAccountsSummary, UnavailableAccounts, unavailableHostedAccounts } from "./shared";
import { useOAuthPolling } from "./useOAuthPolling";

export function ConnectDialog() {
  const app = useApp((s) => s.connectApp);
  const addAnother = useApp((s) => s.connectAddAnother);
  const connections = useApp((s) => s.connections);
  const conn = app ? connections.find((c) => c.app === app) : undefined;
  if (!app || !conn) return null;
  if (conn.connector === "direct") {
    return <DirectConnectFlow key={`${app}:${addAnother ? "add" : "base"}`} conn={conn} addAnother={addAnother} />;
  }
  return <ConnectFlow key={`${app}:${addAnother ? "add" : "base"}`} conn={conn} addAnother={addAnother} />;
}

type Mode = "connect" | "add-another" | "reconnect" | "repair" | "enable" | "already";
type Step = "intro" | "checking" | "waiting" | "done" | "error";

const POLL_MS = 3000;
const GIVE_UP_MS = 6 * 60_000;

function initialMode(conn: Connection, addAnother: boolean): Mode {
  if (conn.state === "needs-setup") return "connect";
  if (conn.state === "needs-attention") return conn.connector === "composio" && conn.accounts?.length ? "repair" : "reconnect";
  if (conn.state === "disabled") return "enable";
  if (!addAnother && unavailableHostedAccounts(conn).length > 0) return "repair";
  return addAnother ? "add-another" : "already";
}

function ConnectFlow({ conn, addAnother }: { conn: Connection; addAnother: boolean }) {
  const t = useT();
  const aliasId = useId();
  const composioConnected = useApp((s) => Boolean(s.runtime?.composioConnected));
  const [mode, setMode] = useState<Mode>(() => initialMode(conn, addAnother));
  const [step, setStep] = useState<Step>(() => (mode === "already" ? "done" : "intro"));
  const repairing = mode === "repair";
  const pendingAccountMessage = repairing
    ? t("connectDialog.repairPending")
    : t("connectDialog.noNewAccountYet", { name: conn.name });
  const [alias, setAlias] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [resumes, setResumes] = useState(false);
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const [viaDashboard, setViaDashboard] = useState(false);
  const [tabBlocked, setTabBlocked] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [accountPending, setAccountPending] = useState(false);
  const [checking, setChecking] = useState(false);
  const alive = useRef(true);

  const initialActive = activeAccountsOf(conn);
  const initialActiveCount = useRef(initialActive.length);
  const initialAccountKeys = useRef(new Set(initialActive.map((a) => a.composioId ?? a.id)));

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const close = () => useApp.getState().set({ connectApp: null, connectAddAnother: false });
  const chatIsWaiting = () => useApp.getState().chats.some((c) => c.waiting === "connection");

  const activeAccounts = activeAccountsOf(conn);
  const unavailable = unavailableHostedAccounts(conn);
  const signInComplete = useCallback((c: Connection) => {
    if (c.state !== "ready") return false;
    // Repair can restore the original identity or clear a stale inactive row.
    // Only an explicit Add account request requires a new active identity.
    if (mode === "repair") return unavailableHostedAccounts(c).length === 0;
    if (mode !== "add-another") return true;
    const active = activeAccountsOf(c);
    return active.length > initialActiveCount.current || active.some((a) => !initialAccountKeys.current.has(a.composioId ?? a.id));
  }, [mode]);

  const startAccountFlow = (next: "add-another" | "repair") => {
    const currentActive = activeAccountsOf(conn);
    initialActiveCount.current = currentActive.length;
    initialAccountKeys.current = new Set(currentActive.map((a) => a.composioId ?? a.id));
    setMode(next);
    setStep("intro");
    setAlias("");
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setTabBlocked(false);
    setCheckFailed(false);
    setAccountPending(false);
  };

  const check = async (force = false): Promise<Connection | undefined> => {
    try {
      const { connections } = await api.syncConnections({ force, app: conn.app, ...(repairing ? { repair: true } : {}) });
      if (!alive.current) return undefined;
      useApp.getState().set({ connections });
      setCheckFailed(false);
      return connections.find((c) => c.app === conn.app);
    } catch {
      if (alive.current) setCheckFailed(true);
      return undefined;
    }
  };

  useOAuthPolling({
    active: step === "waiting",
    intervalMs: POLL_MS,
    timeoutMs: GIVE_UP_MS,
    onPoll: () => check(true),
    onTimeout: () => {
      setError(t("connectDialog.timeout"));
      setStep("error");
    },
  });

  useEffect(() => {
    if (step === "intro" && mode === "connect" && conn.state !== "needs-setup") {
      // Discovery can finish while the initial Connect dialog is already open.
      if (conn.state === "ready") {
        setMode("already");
        setStep("done");
      } else {
        setMode(initialMode(conn, false));
      }
    } else if (step === "waiting" && signInComplete(conn)) {
      setAccountPending(false);
      setStep("done");
    }
  }, [step, mode, conn, signInComplete]);

  const startSignIn = () => {
    setResumes(chatIsWaiting());
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setTabBlocked(false);
    setCheckFailed(false);
    setAccountPending(false);
    const tab = openBlankTab();
    setStep("checking");
    void api
      .connect(conn.app, {
        addAnother: mode === "add-another",
        repair: repairing,
        reinitiate: mode === "reconnect",
        alias: alias.trim() || undefined,
      })
      .then((reply) => {
        if (!alive.current) {
          tab?.close();
          return;
        }
        if (!reply.redirectUrl || (repairing && reply.connection && signInComplete(reply.connection))) {
          tab?.close();
          if (reply.connection) {
            useApp.getState().set({
              connections: useApp.getState().connections.map((c) => (c.app === reply.connection!.app ? reply.connection! : c)),
            });
          }
          if ((repairing || mode === "add-another") && (!reply.connection || !signInComplete(reply.connection))) {
            setError(pendingAccountMessage);
            setStep("error");
            return;
          }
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
        try {
          sessionStorage.setItem(STORAGE_KEYS.connectPending, JSON.stringify({ app: conn.app, at: Date.now(), repair: repairing }));
        } catch {
          // Ignore storage unavailability in restricted contexts.
        }
        if (tab && !tab.closed) tab.location.href = target;
        else setTabBlocked(true);
        setStep("waiting");
      })
      .catch((err: unknown) => {
        tab?.close();
        if (!alive.current) return;
        setError(err instanceof Error ? err.message : t("connectDialog.openError"));
        setStep("error");
      });
  };

  const checkNow = async () => {
    setChecking(true);
    setAccountPending(false);
    const latest = await check(true);
    if (!alive.current) return;
    setChecking(false);
    if ((repairing || mode === "add-another") && latest && !signInComplete(latest)) {
      setAccountPending(true);
    }
  };

  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };

  if (mode === "enable") {
    return <EnableConnectionDialog conn={conn} close={close} />;
  }

  const verb = mode === "reconnect" || repairing ? t("connections.reconnect") : t("connections.connect");
  const signedIn = composioConnected || conn.live === true;
  const dashboardTitle = repairing
    ? t("otherAppDialog.reconnect")
    : mode === "add-another"
      ? t("connectDialog.titleWaitingDashboard")
      : t("connectDialog.titleWaitingDashboardConnect", { name: conn.name });
  const dashboardPrompt = repairing
    ? pendingAccountMessage
    : mode === "add-another"
      ? t(tabBlocked ? "connectDialog.dashboardPrompt" : "connectDialog.dashboardFinishInTab", { name: conn.name })
      : t(tabBlocked ? "connectDialog.dashboardConnectPrompt" : "connectDialog.dashboardConnectFinishInTab", { name: conn.name });

  const title =
    step === "intro"
      ? mode === "add-another"
        ? t("connectDialog.titleAddAnother", { name: conn.name })
        : t("connectDialog.titleIntro", { verb, name: conn.name })
      : step === "checking"
        ? repairing ? t("otherAppDialog.checkingStatus") : t("connectDialog.titleOpening", { vendor: conn.vendor })
        : step === "waiting"
          ? viaDashboard ? dashboardTitle : t("connectDialog.titleWaiting", { vendor: conn.vendor })
          : step === "done"
            ? unavailable.length > 0
              ? t("connections.state.needsAttention")
              : mode === "already"
                ? t("connectDialog.titleAlready", { name: conn.name })
                : t("connectDialog.titleReady", { name: conn.name })
            : t("connectDialog.titleError", { name: conn.name });

  const footer =
    step === "intro" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.notNow")}
        </Button>
        <Button variant="primary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={!signedIn} onClick={startSignIn}>
          {repairing ? t("otherAppDialog.reconnect") : t("connectDialog.continueTo", { vendor: conn.vendor })}
          <ArrowRight className="size-4" aria-hidden />
        </Button>
      </>
    ) : step === "waiting" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button variant="secondary" loading={checking} onClick={checkNow}>
          {t("connectDialog.finished")}
        </Button>
      </>
    ) : step === "done" ? (
      <>
        {signedIn && (
          <Button
            variant="secondary"
            className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!"
            icon={unavailable.length ? <RefreshCw className="size-4" aria-hidden /> : <Plus className="size-4" aria-hidden />}
            onClick={() => startAccountFlow(unavailable.length ? "repair" : "add-another")}
          >
            {unavailable.length ? t("connections.reconnect") : t("connections.addAnotherAccount")}
          </Button>
        )}
        <Button variant="primary" onClick={close}>
          {t("common.done")}
        </Button>
      </>
    ) : step === "error" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.close")}
        </Button>
        <Button variant="primary" onClick={startSignIn}>
          {t("common.tryAgain")}
        </Button>
      </>
    ) : undefined;

  return (
    <Modal open onOpenChange={onOpenChange} title={title} description={step === "intro" ? t(`connections.description.${conn.app}`) : undefined} footer={footer}>
      {step === "intro" && (
        <div className="space-y-5">
          {!signedIn && <ComposioAccount compact />}
          {(mode === "reconnect" || repairing) && !unavailable.length && conn.attention && (
            <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.whyNeeded")}>
              {conn.attention}
            </Notice>
          )}
          {repairing && unavailable.length > 0 && (
            <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.whyNeeded")}>
              <UnavailableAccounts accounts={unavailable} />
            </Notice>
          )}
          {mode === "add-another" && <ConnectedAccountsSummary conn={conn} accounts={activeAccounts} variant="existing" />}
          {(mode === "connect" || mode === "add-another") && (
            <Field label={t("connectDialog.aliasLabel")} htmlFor={aliasId} hint={t("connectDialog.aliasHint", { name: conn.name })}>
              <TextInput
                id={aliasId}
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                placeholder={t("connectDialog.aliasPlaceholder")}
                autoComplete="off"
                maxLength={40}
              />
            </Field>
          )}
          <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("connectDialog.howSignInTitle")}>
            {mode === "add-another" ? `${t("connectDialog.pickDifferentAccount", { vendor: conn.vendor })} ` : ""}
            {repairing ? t("connectDialog.repairHint") : t("connectDialog.howSignInBody", { vendor: conn.vendor })}
          </Notice>
        </div>
      )}

      {step === "checking" && (
        <div className="flex flex-col items-center py-8 text-center" role="status" aria-live="polite">
          <Spinner className="size-6" />
          {!repairing && (
            <>
              <p className="mt-4 font-medium text-ink">{t("connectDialog.gettingPage")}</p>
              <p className="mt-1 max-w-xs text-sm text-ink-3">{t("connectDialog.pageWillOpen", { vendor: conn.vendor })}</p>
            </>
          )}
        </div>
      )}

      {step === "waiting" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          <AppIcon app={conn.app} size="lg" />
          <p className="mt-4 font-medium text-ink">
            {viaDashboard
              ? dashboardPrompt
              : tabBlocked
                ? t("connectDialog.openPagePrompt", { vendor: conn.vendor })
                : t("connectDialog.finishInTab")}
          </p>
          <p className="mt-1 max-w-sm text-sm text-ink-2">
            {viaDashboard && !repairing
              ? mode === "add-another"
                ? t("connectDialog.dashboardHint")
                : t("connectDialog.dashboardConnectHint", { name: conn.name })
              : t("connectDialog.updatesOnOwn")}
          </p>
          <SignInProgress
            signInUrl={signInUrl}
            viaDashboard={viaDashboard}
            tabBlocked={tabBlocked}
            onOpened={() => setTabBlocked(false)}
            checkFailed={checkFailed}
            vendor={conn.vendor}
          />
          {(accountPending || (repairing && unavailable.length > 0)) && (
            <Notice tone="warn" className="mt-4 w-full text-left" icon={<TriangleAlert className="size-4.5" aria-hidden />}
              title={accountPending && repairing && viaDashboard ? t("connections.state.needsAttention") : undefined}>
              {repairing && <UnavailableAccounts accounts={unavailable} />}
              {accountPending && !(repairing && viaDashboard) && pendingAccountMessage}
            </Notice>
          )}
        </div>
      )}

      {step === "done" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          {unavailable.length > 0 ? (
            <Notice tone="warn" className="w-full text-left" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
              <UnavailableAccounts accounts={unavailable} />
            </Notice>
          ) : (
            <>
              <span className="grid size-12 place-items-center rounded-full bg-ok-soft text-ok">
                <CircleCheck className="size-6" aria-hidden />
              </span>
              <p className="mt-4 font-medium text-ink">{mode === "already" ? t("connectDialog.nothingMore") : t("connectDialog.connectionWorking")}</p>
            </>
          )}
          {activeAccounts.length > 0 && (
            <>
              <ConnectedAccountsSummary conn={conn} accounts={activeAccounts} variant="connected" />
              <p className="mt-2 max-w-sm text-[0.8125rem] text-ink-3">{t("connectDialog.realAccountReminder")}</p>
            </>
          )}
          {resumes && !unavailable.length && (
            <Notice tone="accent" className="mt-5 w-full text-left" icon={<ArrowRight className="size-4.5" aria-hidden />} title={t("connectDialog.returningTitle")}>
              {t("connectDialog.returningBody")}
            </Notice>
          )}
        </div>
      )}

      {step === "error" && (
        <div className="space-y-4">
          <Notice tone="bad" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.notCompletedTitle")}>
            {t("connectDialog.notCompletedBody", { error: error ?? t("connectDialog.somethingWrong") })}
            {repairing && unavailable.length > 0 && <UnavailableAccounts accounts={unavailable} />}
          </Notice>
          <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" variant="secondary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!">
            <ExternalLink className="size-4" aria-hidden />
            {t("connectDialog.openComposio")}
          </LinkButton>
        </div>
      )}
    </Modal>
  );
}
