import { EnableConnectionDialog } from "./EnableConnectionDialog";
import type { Connection, DirectConnectInput, ICloudDriveProbe } from "@shared/types";
import { ChevronDown, ChevronRight, CircleCheck, FolderCheck, Info, Plus, ShieldCheck, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Button, Field, Modal, Notice, SecretInput, Spinner, TextInput } from "@/design/ui";
import { type MessageKey, useT } from "@/lib/i18n";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import { ConfirmOnComputer } from "@/features/folders/ConfirmOnComputer";
import { ShowOnPage } from "@/features/pages/ShowOnPage";
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";
import { AppPasswordLink } from "./AccountSetupLinks";
import { CalendarAccountForm } from "./CalendarAccountForm";
import { DropboxForm } from "./DropboxForm";
import { MacCalendarForm } from "./MacCalendarForm";
import { ServerAccountForm } from "./ServerAccountForm";

type Step = "form" | "done";

const GUIDE_KEY: Record<string, MessageKey> = {
  "icloud-mail": "directConnect.guide.icloudMail",
  "icloud-calendar": "directConnect.guide.icloudCalendar",
  "proton-mail": "directConnect.guide.protonMail",
  "yahoo-mail": "directConnect.guide.yahooMail",
};

export function DirectConnectFlow({ conn, addAnother }: { conn: Connection; addAnother: boolean }) {
  const t = useT();
  const emailId = useId();
  const passwordId = useId();
  const aliasId = useId();
  const folderId = useId();
  const hostId = useId();
  const certId = useId();
  const [bridgeCertificate, setBridgeCertificate] = useState("");
  const imapPortId = useId();
  const smtpPortId = useId();

  const isDrive = conn.app === "icloud-drive";
  const isMacCalendar = conn.app === "mac-calendar";
  const isProton = conn.app === "proton-mail";
  const isApple = conn.app === "icloud-mail" || conn.app === "icloud-calendar";

  const [step, setStep] = useState<Step>(() => (conn.state === "ready" && !addAnother ? "done" : "form"));
  const [addingAnother, setAddingAnother] = useState(addAnother);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [alias, setAlias] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [imapHost, setImapHost] = useState("127.0.0.1");
  const [imapPort, setImapPort] = useState("1143");
  const [smtpPort, setSmtpPort] = useState("1025");
  const [showBridgeOpts, setShowBridgeOpts] = useState(false);
  const [probe, setProbe] = useState<ICloudDriveProbe | null>(null);
  const [probing, setProbing] = useState(isDrive);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => useApp.getState().set({ connectApp: null, connectAddAnother: false });

  useEffect(() => {
    if (!isDrive) return;
    let cancelled = false;
    setProbing(true);
    void api
      .probeICloudDrive()
      .then((res) => {
        if (cancelled) return;
        setProbe(res);
        if (res.defaultPath) setFolderPath((prev) => prev || res.defaultPath!);
      })
      .catch(() => {
        if (!cancelled) setProbe({ found: false, defaultPath: null, platform: "unknown" });
      })
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isDrive]);

  if (conn.state === "disabled") {
    return <EnableConnectionDialog conn={conn} close={close} />;
  }

  const activeAccounts = activeAccountsOf(conn);
  const connected = (account: Connection) => {
    const next = useApp.getState().connections.map(c => c.app === account.app ? account : c);
    if (conn.app === "caldav-calendar" && account.app === "icloud-calendar") {
      useApp.getState().set({ connections: next, connectApp: "icloud-calendar", connectAddAnother: false });
      return;
    }
    useApp.getState().set({ connections: next });
    setPassword("");
    setStep("done");
  };
  const canSubmit = isDrive ? folderPath.trim().length > 0 && !busy : email.trim().includes("@") && password.trim().length > 0 && (!isProton || Boolean(bridgeCertificate)) && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const payload: DirectConnectInput = isDrive
        ? {
            folderPath: folderPath.trim(),
            alias: alias.trim() || undefined,
          }
        : {
            email: email.trim(),
            password: password.trim(),
            alias: alias.trim() || undefined,
            ...(isProton
              ? {
                  bridgeCertificate,
                  imapHost: imapHost.trim() || "127.0.0.1",
                  imapPort: Number(imapPort) || 1143,
                  smtpHost: imapHost.trim() || "127.0.0.1",
                  smtpPort: Number(smtpPort) || 1025,
                }
              : {}),
          };
      const res = await api.connectDirect(conn.app, payload);
      connected(res.connection);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("connectDialog.somethingWrong"));
    } finally {
      setBusy(false);
    }
  };

  const resetForAnother = () => {
    setAddingAnother(true);
    setEmail("");
    setPassword("");
    setAlias("");
    setError(null);
    setStep("form");
  };

  const title =
    step === "done"
      ? t("connectDialog.titleReady", { name: conn.name })
      : addingAnother || conn.state === "ready"
        ? t("connectDialog.titleAddAnother", { name: conn.name })
        : t("connectDialog.titleIntro", { verb: t("connections.connect"), name: conn.name });

  if (step === "form" && isMacCalendar) {
    const heading = addingAnother || conn.state === "ready" ? t("serverAccount.macAnother") : t("parts.connect.connect", { name: conn.name });
    return <MacCalendarForm conn={conn} title={heading} close={close} onConnected={connected} />;
  }
  if (step === "form" && conn.app === "caldav-calendar") {
    const heading = t(addingAnother || conn.state === "ready" ? "serverAccount.calendarAnother" : "serverAccount.calendarTitle");
    return <CalendarAccountForm conn={conn} title={heading} close={close} onConnected={connected} />;
  }
  if (step === "form" && conn.app === "dropbox") {
    return <DropboxForm conn={conn} title={title} close={close} onConnected={connected} />;
  }
  if (step === "form" && conn.app === "imap-mail") {
    return <ServerAccountForm conn={conn} title={title} close={close} onConnected={connected} />;
  }

  const emailPlaceholder = isApple
    ? t("directConnect.appleEmailPlaceholder")
    : isProton
      ? t("directConnect.protonEmailPlaceholder")
      : t("directConnect.yahooEmailPlaceholder");

  const passwordLabel = isApple
    ? t("directConnect.applePasswordLabel")
    : isProton
      ? t("directConnect.protonPasswordLabel")
      : t("directConnect.yahooPasswordLabel");

  const passwordHint = isApple
    ? t("directConnect.applePasswordHint")
    : isProton
      ? t("directConnect.protonPasswordHint")
      : t("directConnect.yahooPasswordHint");

  const privacyBody = isDrive
    ? t("directConnect.privacyDrive")
    : isProton
      ? t("directConnect.privacyProton")
      : t("directConnect.privacyMail");

  const footer =
    step === "form" ? (
      <>
        <Button variant="ghost" onClick={close} disabled={busy} className={conn.app === "icloud-calendar" ? "[@media(max-height:25rem)]:hidden" : undefined}>
          {t("common.notNow")}
        </Button>
        <Button variant="primary" loading={busy} disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? t("directConnect.testing") : isDrive ? t("directConnect.connectFolder") : t("directConnect.testAndConnect")}
        </Button>
      </>
    ) : (
      <>
        <Button variant="secondary" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" icon={<Plus className="size-4" aria-hidden />} onClick={resetForAnother}>
          {t(isMacCalendar ? "serverAccount.macAnother" : "connections.addAnotherAccount")}
        </Button>
        <Button variant="primary" onClick={close}>
          {t("common.done")}
        </Button>
      </>
    );

  return (
    <Modal open onOpenChange={(open) => !open && close()} title={title} scrollDescription={step === "form" && conn.app === "icloud-calendar"}
      description={step === "form" ? t(`connections.description.${conn.app}`) : undefined} footer={footer}>
      {step === "form" && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <ConnectedAccountsSummary conn={conn} accounts={activeAccounts} variant="existing" />

          {!isDrive && GUIDE_KEY[conn.app] && (
            <Notice icon={<Info className="size-4.5" aria-hidden />} title={t("directConnect.guideTitle")}>
              {t(GUIDE_KEY[conn.app])}
            </Notice>
          )}

          {isDrive ? (
            <>
              {probing ? (
                <div className="flex items-center gap-2.5 rounded-xl bg-sunken px-3.5 py-3 text-sm text-ink-2">
                  <Spinner className="size-4" />
                  {t("directConnect.checkingFolder")}
                </div>
              ) : probe?.found ? (
                <Notice tone="ok" icon={<FolderCheck className="size-4.5" aria-hidden />}>
                  {t("directConnect.driveFound")}
                </Notice>
              ) : (
                <Notice tone="warn" icon={<TriangleAlert className="size-4.5" aria-hidden />}>
                  {t("directConnect.driveNotFound")}
                </Notice>
              )}

              <Field label={t("directConnect.drivePathLabel")} htmlFor={folderId} hint={t("directConnect.drivePathHint")}>
                <TextInput
                  id={folderId}
                  value={folderPath}
                  onChange={(e) => {
                    setFolderPath(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={t("directConnect.drivePathPlaceholder")}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <ConfirmOnComputer waiting={busy} />
            </>
          ) : (
            <>
              <Field label={t("directConnect.emailLabel")} htmlFor={emailId}>
                <TextInput
                  id={emailId}
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={emailPlaceholder}
                  autoComplete="email"
                  autoCapitalize="off"
                  spellCheck={false}
                />
              </Field>

              <Field label={passwordLabel} htmlFor={passwordId} hint={passwordHint}>
                <SecretInput
                  id={passwordId}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={isApple ? t("directConnect.applePasswordPlaceholder") : undefined}
                  autoComplete="off"
                />
              </Field>

              {isApple && <AppPasswordLink provider="icloud" />}
              {conn.app === "yahoo-mail" && <AppPasswordLink provider="yahoo" />}

              {isProton && (
                <div className="rounded-xl bg-sunken px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => setShowBridgeOpts((v) => !v)}
                    className="flex w-full items-center justify-between text-left text-[0.875rem] font-medium text-ink-2 hover:text-ink"
                  >
                    <span>{t("directConnect.bridgeSettings")}</span>
                    {showBridgeOpts ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                  </button>
                  <Field label={t("directConnect.bridgeCert")} htmlFor={certId}>
                    <input type="file" id={certId} accept=".pem,.crt,.cer" onChange={async (event) => {
                      const input = event.currentTarget;
                      const file = input.files?.[0];
                      if (!file) {
                        setBridgeCertificate("");
                        return;
                      }
                      if (file.size > 16_384) {
                        setBridgeCertificate("");
                        input.value = "";
                        setError(t("directConnect.bridgeCertTooLarge"));
                        return;
                      }
                      setError(null);
                      setBridgeCertificate(await file.text());
                    }} />
                  </Field>
                  {showBridgeOpts && (
                    <div className="mt-3 grid gap-3 sm:grid-cols-3">
                      <Field label={t("directConnect.bridgeHost")} htmlFor={hostId}>
                        <TextInput id={hostId} value={imapHost} onChange={(e) => setImapHost(e.target.value)} autoComplete="off" spellCheck={false} />
                      </Field>
                      <Field label={t("directConnect.imapPort")} htmlFor={imapPortId}>
                        <TextInput id={imapPortId} value={imapPort} onChange={(e) => setImapPort(e.target.value)} inputMode="numeric" autoComplete="off" />
                      </Field>
                      <Field label={t("directConnect.smtpPort")} htmlFor={smtpPortId}>
                        <TextInput id={smtpPortId} value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} inputMode="numeric" autoComplete="off" />
                      </Field>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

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

          {error && (
            <Notice tone="bad" icon={<TriangleAlert className="size-4.5" aria-hidden />} title={t("connectDialog.notCompletedTitle")}>
              {error}
            </Notice>
          )}

          <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("directConnect.privacyTitle")}>
            {privacyBody}
          </Notice>
        </form>
      )}

      {step === "done" && (
        <div className="flex flex-col items-center py-6 text-center" role="status" aria-live="polite">
          <span className="grid size-12 place-items-center rounded-full bg-ok-soft text-ok">
            <CircleCheck className="size-6" aria-hidden />
          </span>
          <p className="mt-4 font-medium text-ink">{t("connectDialog.connectionWorking")}</p>
          <ConnectedAccountsSummary conn={conn} accounts={activeAccounts} variant="connected" />
          <p className="mt-2 max-w-sm text-[0.875rem] text-ink-3">{t(isMacCalendar ? "serverAccount.macLimits" : conn.app === "dropbox" ? "dropbox.limits" : "connectDialog.realAccountReminder")}</p>
          <ShowOnPage app={conn.app} onOpen={close} />
        </div>
      )}
    </Modal>
  );
}
