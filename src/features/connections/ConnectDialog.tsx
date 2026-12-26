import { SignInProgress } from "./SignInProgress";
import { EnableConnectionDialog } from "./EnableConnectionDialog";
import { isComposioSignInUrl, matchDirectProviderOAuth } from "@shared/composio-signin";
import { isDirectApp, type Connection } from "@shared/types";
import { ArrowRight, CircleCheck, ExternalLink, Plus, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AppIcon } from "@/design/icons";
import { Button, Field, LinkButton, Modal, Notice, Spinner, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { openSignInTab, safeExternalUrl } from "@/lib/safeUrl";
import { rememberSignIn } from "@/lib/browserData";
import { useApp } from "@/lib/store";
import { ComposioAccount } from "./ComposioAccount";
import { DirectConnectFlow } from "./DirectConnectFlow";
import { ShowOnPage } from "@/features/pages/ShowOnPage";
import { activeAccountsOf, ConnectedAccountsSummary, UnavailableAccounts, unavailableHostedAccounts } from "./shared";
import { useOAuthPolling } from "./useOAuthPolling";

export function ConnectDialog() {
  const app = useApp((s) => s.connectApp);
  const addAnother = useApp((s) => s.connectAddAnother);
  const connections = useApp((s) => s.connections);
  const conn = app ? connections.find((c) => c.app === app) : undefined;
  if (!app || !conn) return null;
  if (isDirectApp(conn.app)) {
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
  // Runtime auth can expire while a previously verified connector is still cached.
  const signedIn = useApp((s) => !s.runtime?.composioAttention && (s.runtime?.composioConnected ?? (conn.live === true)));
  const [mode, setMode] = useState<Mode>(() => initialMode(conn, addAnother));
  const [step, setStep] = useState<Step>(() => (mode === "already" ? "done" : "intro"));
  const repairing = mode === "repair";
  const pendingAccountMessage = repairing
    ? t("connectDialog.repairPending")
    : mode === "add-another"
      ? t("connectDialog.noNewAccountYet", { name: conn.name })
      : t("otherAppDialog.notConnectedYet", { name: conn.name });
  const [alias, setAlias] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [resumes, setResumes] = useState(false);
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const [viaDashboard, setViaDashboard] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [accountPending, setAccountPending] = useState(false);
  const [checking, setChecking] = useState(false);
  const attempt = useRef<{ check?: Promise<Connection | undefined> } | null>(null);

  const initialActive = activeAccountsOf(conn);
  const initialActiveCount = useRef(initialActive.length);
  const initialAccountKeys = useRef(new Set(initialActive.map((a) => a.composioId ?? a.id)));

  useEffect(() => () => { attempt.current = null; }, []);

  const close = () => {
    attempt.current = null;
    useApp.getState().set({ connectApp: null, connectAddAnother: false });
  };
  const chatIsWaiting = () => useApp.getState().chats.some((c) => c.waiting === "connection");

  const activeAccounts = activeAccountsOf(conn);
  const unavailable = unavailableHostedAccounts(conn);
  const signInComplete = useCallback((c: Connection) => {
    if (c.state === "disabled") return activeAccountsOf(c).length > 0;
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
    setCheckFailed(false);
    setAccountPending(false);
  };

  // Browser focus, the timer and manual confirmation can all fire together.
  // The server serializes these checks, so join the current one instead of queuing more.
  const check = () => {
    const current = attempt.current;
    if (!current) return;
    current.check ??= api.syncConnections({ force: true, app: conn.app, ...(repairing ? { repair: true } : {}) })
      .then(({ connections }) => {
        if (attempt.current !== current) return;
        useApp.getState().set({ connections });
        setCheckFailed(false);
        return connections.find((c) => c.app === conn.app);
      })
      .catch(() => {
        if (attempt.current === current) {
          setAccountPending(false);
          setCheckFailed(true);
        }
        return undefined;
      })
      .finally(() => { current.check = undefined; });
    return current.check;
  };

  useOAuthPolling({
    active: signedIn && step === "waiting",
    intervalMs: POLL_MS,
    timeoutMs: GIVE_UP_MS,
    pollOnFocus: true,
    onPoll: check,
    onTimeout: () => {
      attempt.current = null;
      setError(t("connectDialog.timeout"));
      setStep("error");
    },
  });

  useEffect(() => {
    if (!signedIn) {
      attempt.current = null;
      setStep("intro");
      setSignInUrl(null);
      return;
    }
    if (step === "intro" && (mode === "connect" || mode === "already")) {
      // Discovery can finish while the initial Connect dialog is already open.
      if (conn.state === "ready") {
        setMode("already");
        setStep("done");
      } else {
        setMode(initialMode(conn, false));
      }
    } else if (step === "waiting" && signInComplete(conn)) {
      attempt.current = null;
      setAccountPending(false);
      if (conn.state === "disabled") setMode("enable");
      setStep("done");
    }
  }, [step, mode, conn, signInComplete, signedIn]);

  const startSignIn = () => {
    if (!signedIn) return;
    const current = {};
    attempt.current = current;
    setChecking(false);
    setResumes(chatIsWaiting());
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setCheckFailed(false);
    setAccountPending(false);
    setStep("checking");
    void api
      .connect(conn.app, {
        addAnother: mode === "add-another",
        repair: repairing,
        reinitiate: mode === "reconnect",
        alias: alias.trim() || undefined,
      })
      .then(async (reply) => {
        if (attempt.current !== current || useApp.getState().connectApp !== conn.app) return;
        const connected = reply.connection;
        if (connected && connected.app !== conn.app) throw new Error(t("connectDialog.badUrl"));
        if (!reply.redirectUrl || (repairing && connected && signInComplete(connected))) {
          if (!connected) throw new Error(t("connectDialog.openError"));
          useApp.getState().set({
            connections: useApp.getState().connections.map((c) => (c.app === conn.app ? connected : c)),
          });
          if (!signInComplete(connected)) {
            setError(repairing || mode === "add-another" ? pendingAccountMessage : t("connectDialog.openError"));
            setStep("error");
            return;
          }
          if (connected.state === "disabled") setMode("enable");
          setStep("done");
          return;
        }
        const target = safeExternalUrl(reply.redirectUrl);
        if (!target) throw new Error(t("connectDialog.badUrl"));
        // Validate the same destination for the popup and the manual fallback link.
        const url = new URL(target);
        const allowed = reply.viaDashboard
          ? url.href === "https://connect.composio.dev/"
          : isComposioSignInUrl(url, true, conn.app) || matchDirectProviderOAuth(url, conn.app);
        if (!allowed) throw new Error(t("connectDialog.badUrl"));
        setSignInUrl(target);
        setViaDashboard(Boolean(reply.viaDashboard));
        await rememberSignIn(JSON.stringify({ app: conn.app, at: Date.now(), repair: repairing }));
        if (attempt.current !== current || useApp.getState().connectApp !== conn.app) return;
        setStep("waiting");
        if (!reply.viaDashboard) openSignInTab(target);
      })
      .catch((err: unknown) => {
        if (attempt.current !== current) return;
        setError(err instanceof Error ? err.message : t("connectDialog.openError"));
        setStep("error");
      });
  };

  const checkNow = async () => {
    const current = attempt.current;
    if (!current) return;
    setChecking(true);
    setAccountPending(false);
    const latest = await check();
    if (attempt.current !== current) return;
    setChecking(false);
    if (latest && !signInComplete(latest)) {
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
  const dashboardTitle = repairing
    ? t("otherAppDialog.reconnect")
    : mode === "add-another"
      ? t("connectDialog.titleWaitingDashboard")
      : t("connectDialog.titleWaitingDashboardConnect", { name: conn.name });
  const dashboardPrompt = repairing
    ? pendingAccountMessage
    : mode === "add-another"
      ? t("connectDialog.dashboardPrompt", { name: conn.name })
      : t("connectDialog.dashboardConnectPrompt", { name: conn.name });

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
    <Modal open voice="hands" onOpenChange={onOpenChange} title={title} description={step === "intro" ? t(`connections.description.${conn.app}`) : undefined} scrollDescription footer={footer}>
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
            {viaDashboard ? dashboardPrompt : t("connectDialog.openPagePrompt", { vendor: conn.vendor })}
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
              <p className="mt-2 max-w-sm text-[0.875rem] text-ink-3">{t("connectDialog.realAccountReminder")}</p>
              <ShowOnPage app={conn.app} onOpen={close} />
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
