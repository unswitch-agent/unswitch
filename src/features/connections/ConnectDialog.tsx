import { EnableConnectionDialog } from "./EnableConnectionDialog";
import type { Connection } from "@shared/types";
import { ArrowRight, CircleCheck, ExternalLink, Plus, ShieldCheck, TriangleAlert } from "lucide-react";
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
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";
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

type Mode = "connect" | "add-another" | "reconnect" | "enable" | "already";
type Step = "intro" | "checking" | "waiting" | "done" | "error";

const POLL_MS = 3000;
const GIVE_UP_MS = 6 * 60_000;

function initialMode(conn: Connection, addAnother: boolean): Mode {
  if (conn.state === "needs-setup") return "connect";
  if (conn.state === "needs-attention") return "reconnect";
  if (conn.state === "disabled") return "enable";
  return addAnother ? "add-another" : "already";
}

function ConnectFlow({ conn, addAnother }: { conn: Connection; addAnother: boolean }) {
  const t = useT();
  const aliasId = useId();
  const composioConnected = useApp((s) => Boolean(s.runtime?.composioConnected));
  const [mode, setMode] = useState<Mode>(() => initialMode(conn, addAnother));
  const [step, setStep] = useState<Step>(() => (initialMode(conn, addAnother) === "already" ? "done" : "intro"));
  const [alias, setAlias] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [resumes, setResumes] = useState(false);
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const [viaDashboard, setViaDashboard] = useState(false);
  const [tabBlocked, setTabBlocked] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [noNewAccountYet, setNoNewAccountYet] = useState(false);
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
  const addedNewAccount = useCallback((c: Connection) => {
    const active = activeAccountsOf(c);
    return active.length > initialActiveCount.current || active.some((a) => !initialAccountKeys.current.has(a.composioId ?? a.id));
  }, []);

  const switchToAddAnother = () => {
    const currentActive = activeAccountsOf(conn);
    initialActiveCount.current = currentActive.length;
    initialAccountKeys.current = new Set(currentActive.map((a) => a.composioId ?? a.id));
    setMode("add-another");
    setStep("intro");
    setAlias("");
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setTabBlocked(false);
    setCheckFailed(false);
    setNoNewAccountYet(false);
  };

  const check = async (force = false): Promise<Connection | undefined> => {
    try {
      const { connections } = await api.syncConnections({ force, app: conn.app });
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
    if (step !== "waiting") return;
    if (mode === "add-another") {
      if (addedNewAccount(conn)) {
        setNoNewAccountYet(false);
        setStep("done");
      }
    } else if (conn.state === "ready") {
      setStep("done");
    }
  }, [step, mode, conn, addedNewAccount]);


  const startSignIn = () => {
    setResumes(chatIsWaiting());
    setError(null);
    setSignInUrl(null);
    setViaDashboard(false);
    setTabBlocked(false);
    setCheckFailed(false);
    setNoNewAccountYet(false);
    const tab = openBlankTab();
    setStep("checking");
    void api
      .connect(conn.app, {
        addAnother: mode === "add-another",
        reinitiate: mode === "reconnect",
        alias: alias.trim() || undefined,
      })
      .then((reply) => {
        if (!alive.current) {
          tab?.close();
          return;
        }
        if (!reply.redirectUrl) {
          tab?.close();
          if (reply.connection) {
            useApp.getState().set({
              connections: useApp.getState().connections.map((c) => (c.app === reply.connection!.app ? reply.connection! : c)),
            });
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
          sessionStorage.setItem(STORAGE_KEYS.connectPending, JSON.stringify({ app: conn.app, at: Date.now() }));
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
    setNoNewAccountYet(false);
    const latest = await check(true);
    if (!alive.current) return;
    setChecking(false);
    if (mode === "add-another" && latest && !addedNewAccount(latest)) {
      setNoNewAccountYet(true);
    }
  };

  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };

  if (mode === "enable") {
    return <EnableConnectionDialog conn={conn} close={close} />;
  }

  const verb = mode === "reconnect" ? t("connections.reconnect") : t("connections.connect");
  const signedIn = composioConnected || conn.live === true;

  const title =
    step === "intro"
      ? mode === "add-another"
        ? t("connectDialog.titleAddAnother", { name: conn.name })
        : t("connectDialog.titleIntro", { verb, name: conn.name })
      : step === "checking"
        ? t("connectDialog.titleOpening", { vendor: conn.vendor })
        : step === "waiting"
          ? viaDashboard
            ? mode === "add-another"
              ? t("connectDialog.titleWaitingDashboard")
              : t("connectDialog.titleWaitingDashboardConnect", { name: conn.name })
            : t("connectDialog.titleWaiting", { vendor: conn.vendor })
          : step === "done"
            ? mode === "already"
              ? t("connectDialog.titleAlready", { name: conn.name })
              : t("connectDialog.titleReady", { name: conn.name })
            : t("connectDialog.titleError", { name: conn.name });

  const footer =
    step === "intro" ? (
      <>
        <Button variant="ghost" onClick={close}>
          {t("common.notNow")}
        </Button>
        <Button variant="primary" disabled={!signedIn} onClick={startSignIn}>
          {t("connectDialog.continueTo", { vendor: conn.vendor })}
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
          <Button variant="secondary" icon={<Plus className="size-4" aria-hidden />} onClick={switchToAddAnother}>
            {t("connections.addAnotherAccount")}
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
          {mode === "reconnect" && conn.attention && (
            <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.whyNeeded")}>
              {conn.attention}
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
            {t("connectDialog.howSignInBody", { vendor: conn.vendor })}
          </Notice>
        </div>
      )}

      {step === "checking" && (
        <div className="flex flex-col items-center py-8 text-center" role="status" aria-live="polite">
          <Spinner className="size-6" />
          <p className="mt-4 font-medium text-ink">{t("connectDialog.gettingPage")}</p>
          <p className="mt-1 max-w-xs text-sm text-ink-3">{t("connectDialog.pageWillOpen", { vendor: conn.vendor })}</p>
        </div>
      )}

      {step === "waiting" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          <AppIcon app={conn.app} size="lg" />
          <p className="mt-4 font-medium text-ink">
            {viaDashboard
              ? mode === "add-another"
                ? tabBlocked
                  ? t("connectDialog.dashboardPrompt", { name: conn.name })
                  : t("connectDialog.dashboardFinishInTab", { name: conn.name })
                : tabBlocked
                  ? t("connectDialog.dashboardConnectPrompt", { name: conn.name })
                  : t("connectDialog.dashboardConnectFinishInTab", { name: conn.name })
              : tabBlocked
                ? t("connectDialog.openPagePrompt", { vendor: conn.vendor })
                : t("connectDialog.finishInTab")}
          </p>
          <p className="mt-1 max-w-sm text-sm text-ink-2">
            {viaDashboard
              ? mode === "add-another"
                ? t("connectDialog.dashboardHint")
                : t("connectDialog.dashboardConnectHint", { name: conn.name })
              : t("connectDialog.updatesOnOwn")}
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
            {checkFailed ? t("connectDialog.stillWaitingError") : t("connectDialog.waitingConfirm", { vendor: viaDashboard ? "Composio" : conn.vendor })}
          </div>
          {noNewAccountYet && (
            <Notice tone="warn" className="mt-4 w-full text-left" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
              {t("connectDialog.noNewAccountYet", { name: conn.name })}
            </Notice>
          )}
        </div>
      )}

      {step === "done" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          <span className="grid size-12 place-items-center rounded-full bg-ok-soft text-ok">
            <CircleCheck className="size-6" aria-hidden />
          </span>
          <p className="mt-4 font-medium text-ink">{mode === "already" ? t("connectDialog.nothingMore") : t("connectDialog.connectionWorking")}</p>
          <ConnectedAccountsSummary conn={conn} accounts={activeAccounts} variant="connected" />
          <p className="mt-2 max-w-sm text-[0.8125rem] text-ink-3">{t("connectDialog.realAccountReminder")}</p>
          {resumes && (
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
          </Notice>
          <LinkButton href="https://connect.composio.dev" target="_blank" rel="noreferrer noopener" variant="secondary">
            <ExternalLink className="size-4" aria-hidden />
            {t("connectDialog.openComposio")}
          </LinkButton>
        </div>
      )}
    </Modal>
  );
}
