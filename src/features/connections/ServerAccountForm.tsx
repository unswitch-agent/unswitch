import { inferMailProvider, isMailProvider, isMicrosoftMail, MAIL_PRESETS, resolveDirectServers, type MailProvider } from "@shared/direct-servers";
import { normalizeRecipientEmail } from "@shared/mail-address";
import type { Connection, DirectConnectInput } from "@shared/types";
import { ShieldCheck } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button, Field, Modal, Notice, SecretInput, Select, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { AppPasswordLink, focusError, formActions, wrapButton } from "./AccountSetupLinks";
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";
import { SignInProgress } from "./SignInProgress";
import { useMicrosoftMail } from "./useMicrosoftMail";

function HostedMailButton({ app, secondary }: { app: "gmail" | "outlook"; secondary?: boolean }) {
  const t = useT();
  const target = useApp(s => s.connections.find(c => c.app === app));
  if (!target) return null;
  const open = () => useApp.getState().set({ connectApp: app, connectAddAnother: target.state === "ready" });
  return (
    <Button className={wrapButton} variant={secondary ? "ghost" : "primary"} size={secondary ? "sm" : "md"} onClick={open}>
      {t("serverAccount.hosted", { name: target.name })}
    </Button>
  );
}

function MailSettings({ provider }: { provider: Exclude<MailProvider, "custom"> }) {
  const { imapHost, imapPort, smtpHost, smtpPort } = MAIL_PRESETS[provider];
  return (
    <dl className="space-y-1 rounded-xl border border-line bg-sunken/40 px-3.5 py-2.5 text-[0.8125rem]">
      {[
        ["IMAP", imapHost, imapPort, "TLS"],
        ["SMTP", smtpHost, smtpPort, smtpPort === 465 ? "TLS" : "STARTTLS"],
      ].map(([name, host, port, security]) => (
        <div key={name} className="flex flex-wrap justify-between gap-x-3">
          <dt className="font-medium text-ink">{name}</dt>
          <dd className="text-ink-2"><bdi>{host}</bdi> · {port} · {security}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ServerAccountForm({ conn, title, close, onConnected }: {
  conn: Connection; title: string; close: () => void; onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const prefix = useId();
  const password = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [emailTouched, setEmailTouched] = useState(false);
  const [provider, setProvider] = useState<MailProvider>("custom");
  const [imapHost, setImapHost] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState(587);
  const [alias, setAlias] = useState("");
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const validEmail = Boolean(normalizeRecipientEmail(email));
  const invalidEmail = emailTouched && !!email && !validEmail;
  const microsoft = isMicrosoftMail(provider);
  const ms = useMicrosoftMail(microsoft && validEmail, onConnected, setError);
  const busy = testing || ms.opening;
  const hosted = microsoft && ms.available === false;
  const canSubmit = validEmail && !busy && !hosted && (!microsoft || ms.available === true);

  const changeAddress = (value: string) => {
    setEmail(value);
    setEmailTouched(false);
    setProvider(inferMailProvider(value));
    setImapHost("");
    setSmtpHost("");
    setSmtpPort(587);
  };

  const submit = async () => {
    if (!canSubmit) return;
    setError(undefined);
    const account = { email: email.trim(), alias: alias.trim() || undefined };
    if (isMicrosoftMail(provider)) return ms.start({ ...account, mailProvider: provider });

    let settings: DirectConnectInput;
    try {
      settings = provider === "custom" ? resolveDirectServers({
        email: account.email, mailProvider: provider, imapHost, imapPort: 993, smtpHost, smtpPort,
      }) : { mailProvider: provider };
    } catch {
      return setError("serverAccount.badServers");
    }
    const field = password.current;
    if (!field || !field.value.trim()) return setError("serverAccount.missingPassword");
    const value = provider === "gmail" ? field.value.replaceAll(" ", "") : field.value;
    field.value = "";
    if (provider === "gmail" && !/^[a-zA-Z0-9]{16}$/.test(value)) return setError("serverAccount.gmailInvalid");
    setTesting(true);
    try {
      const result = await api.connectDirect(conn.app, { ...account, ...settings, password: value });
      if (result.connection?.app !== conn.app || result.connection.state !== "ready") throw new Error("Account not ready.");
      onConnected(result.connection);
    } catch {
      // A provider error can echo a credential or a private server address.
      setError(provider === "gmail" ? "serverAccount.gmailFailed" : "serverAccount.mailFailed");
    } finally {
      setTesting(false);
    }
  };

  if (ms.url) {
    return <Modal open title={t("connectDialog.titleWaiting", { vendor: "Microsoft" })} onOpenChange={open => !open && close()} footer={<div className={formActions}>
      <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
      <Button className={wrapButton} onClick={ms.poll}>{t("connectDialog.finished")}</Button>
    </div>}>
      <div role="status" className="flex flex-col items-center text-center text-sm">
        <p>{t("connectDialog.openPagePrompt", { vendor: "Microsoft" })}</p>
        <SignInProgress signInUrl={ms.url} viaDashboard={false} vendor="Microsoft" checkFailed={ms.checkFailed} />
      </div>
    </Modal>;
  }

  const checking = microsoft && validEmail && ms.available === undefined;
  const submitLabel = testing ? t("directConnect.testing") : microsoft ?
    t("connectDialog.continueTo", { vendor: "Microsoft" }) : t("directConnect.testAndConnect");
  return (
    <Modal open title={title} onOpenChange={open => !open && !testing && close()} scrollDescription
      description={<span className="[@media(max-height:25rem)]:sr-only">{t(`connections.description.${conn.app}`)}</span>} footer={<div className={formActions}>
        <Button variant="ghost" onClick={close} disabled={testing} className="[@media(max-height:25rem)]:hidden">{t("common.cancel")}</Button>
        {hosted ? <HostedMailButton app="outlook" /> :
          <Button variant="primary" className={wrapButton} form={prefix} type="submit" disabled={!canSubmit} loading={busy || checking}>{submitLabel}</Button>}
      </div>}>
      <form id={prefix} autoComplete="off" className="[@media(max-height:25rem)]:-mt-4"
        onChange={() => setError(undefined)} onSubmit={event => { event.preventDefault(); void submit(); }}>
        <fieldset className="min-w-0 space-y-4 [overflow-wrap:anywhere]" disabled={busy}>
          <Field label={t("directConnect.emailLabel")} htmlFor={prefix + "email"} error={invalidEmail && t("serverAccount.invalidAddress")}>
            <TextInput id={prefix + "email"} type="email" value={email} required maxLength={254} autoComplete="email"
              aria-invalid={invalidEmail} aria-describedby={invalidEmail ? prefix + "email-desc" : undefined} onBlur={() => setEmailTouched(true)}
              autoCapitalize="off" spellCheck={false} onChange={event => changeAddress(event.target.value)} />
          </Field>
          {validEmail && <>
            <Field label={t("serverAccount.provider")} htmlFor={prefix + "provider"}>
              <Select id={prefix + "provider"} value={provider} disabled={inferMailProvider(email) !== "custom"}
                onChange={value => { if (isMailProvider(value)) setProvider(value); }}>
                <option value="gmail">Gmail / Google Workspace</option>
                <option value="outlook">Outlook.com</option>
                <option value="microsoft365">Microsoft 365</option>
                <option value="custom">{t("serverAccount.other")}</option>
              </Select>
            </Field>
            {provider !== "custom" ? <MailSettings provider={provider} /> : <>
              <Field label={t("serverAccount.imap")} htmlFor={prefix + "imap"}>
                <TextInput id={prefix + "imap"} value={imapHost} placeholder="imap.example.com" autoCapitalize="off" autoComplete="off"
                  required maxLength={253} spellCheck={false} onChange={event => setImapHost(event.target.value)} />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_10rem]">
                <Field label={t("serverAccount.smtp")} htmlFor={prefix + "smtp"}>
                  <TextInput id={prefix + "smtp"} value={smtpHost} placeholder="smtp.example.com" autoCapitalize="off" autoComplete="off"
                    required maxLength={253} spellCheck={false} onChange={event => setSmtpHost(event.target.value)} />
                </Field>
                <Field label={t("directConnect.smtpPort")} htmlFor={prefix + "port"}>
                  <Select id={prefix + "port"} value={String(smtpPort)} onChange={value => setSmtpPort(Number(value))}>
                    <option value="587">587 · STARTTLS</option>
                    <option value="465">465 · TLS</option>
                  </Select>
                </Field>
              </div>
            </>}
          </>}
          {validEmail && hosted && <Notice>
            {t(ms.onHost ? "serverAccount.microsoftHosted" : "serverAccount.microsoftHost")}
          </Notice>}
          {validEmail && !hosted && <>
            {!microsoft && <Field label={t("serverAccount.password")} htmlFor={prefix + "password"} hint={t(
              provider === "gmail" ? "serverAccount.gmailHint" : "serverAccount.passwordHint"
            )}>
              <SecretInput key={JSON.stringify([email, provider, imapHost, smtpHost, smtpPort])} ref={password} id={prefix + "password"}
                required autoCapitalize="off" maxLength={1024} aria-describedby={prefix + "password-desc"} />
            </Field>}
            {provider === "gmail" && <div className="flex flex-wrap items-center gap-x-3 text-[0.8125rem]">
              <AppPasswordLink provider="gmail" />
              <HostedMailButton app="gmail" secondary />
            </div>}
            {microsoft && <Notice>{t("serverAccount.microsoftHint")}</Notice>}
            <Field label={t("connectDialog.aliasLabel")} htmlFor={prefix + "alias"} hint={t("connectDialog.aliasHint", { name: conn.name })}>
              <TextInput id={prefix + "alias"} value={alias} onChange={event => setAlias(event.target.value)} maxLength={40}
                autoComplete="off" aria-describedby={prefix + "alias-desc"} placeholder={t("connectDialog.aliasPlaceholder")} />
            </Field>
          </>}
          {error && <div ref={focusError} tabIndex={-1}><Notice tone="bad">{t(error)}</Notice></div>}
          <ConnectedAccountsSummary conn={conn} accounts={activeAccountsOf(conn)} variant="existing" />
          {!hosted && <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("directConnect.privacyTitle")}>
            {t("connections.directAccountNote")}
          </Notice>}
        </fieldset>
      </form>
    </Modal>
  );
}
