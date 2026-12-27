import { inferCalendarProvider, isCalendarProvider, resolveCalendarUrl, type CalendarProvider } from "@shared/calendar-providers";
import { normalizeRecipientEmail } from "@shared/mail-address";
import type { Connection } from "@shared/types";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button, Field, LinkButton, Modal, Notice, SecretInput, Select, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { useGoogleCalendar } from "./useGoogleCalendar";
import { SignInProgress } from "./SignInProgress";
import { AppPasswordLink, focusError, formActions, HostedAppButton, wrapButton } from "./AccountSetupLinks";
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";

function endpoint(provider: CalendarProvider | "", site: string, email: string) {
  if (!provider || provider === "icloud") return;
  const raw = site.trim();
  try {
    // Resolve only a site the user entered. Never guess a destination from their email domain.
    const input = raw && !raw.includes(":") ? "https://" + raw : raw;
    return resolveCalendarUrl(provider, input, email);
  } catch {
    return undefined;
  }
}

function ResolvedAddress({ address }: { address: string }) {
  const t = useT();
  const id = useId();
  const { copy, copied } = useCopyFeedback();
  return (
    <Field htmlFor={id} label={t("serverAccount.resolvedCalendar")}>
      <div className="flex min-w-0 items-center gap-2">
        <TextInput id={id} className="min-w-0 flex-1" readOnly value={address} dir="ltr"
          onFocus={event => event.currentTarget.select()} />
        <Button size="sm" type="button" onClick={async () => {
          if (!await copy(address)) document.getElementById(id)?.focus();
        }}>{t(copied ? "common.copied" : "common.copy")}</Button>
      </div>
    </Field>
  );
}

export function CalendarAccountForm({ conn, title, close, onConnected }: {
  conn: Connection; title: string; close: () => void; onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const prefix = useId();
  const password = useRef<HTMLInputElement>(null);
  const [provider, setProvider] = useState<CalendarProvider | "">("");
  const [email, setEmail] = useState("");
  const [emailTouched, setEmailTouched] = useState(false);
  const [site, setSite] = useState("");
  const [username, setUsername] = useState("");
  const [alias, setAlias] = useState("");
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<MessageKey>();
  const names: Record<CalendarProvider, string> = {
    google: "Google Calendar", outlook: "Outlook / Microsoft 365", icloud: "Apple iCloud",
    fastmail: "Fastmail", yahoo: "Yahoo Calendar", nextcloud: "Nextcloud", custom: t("serverAccount.otherCalendar"),
  };
  const google = provider === "google";
  const outlook = provider === "outlook";
  const signIn = useGoogleCalendar(google, onConnected, setError);
  const checking = google && signIn.available === undefined;
  const statusFailed = google && signIn.statusFailed;
  const external = google && signIn.available === false && !statusFailed;
  const busy = testing || signIn.opening;
  const apple = provider === "icloud";
  const nextcloud = provider === "nextcloud";
  const custom = provider === "custom";
  const appleCalendar = useApp(state => state.connections.find(c => c.app === "icloud-calendar"));
  const target = apple ? appleCalendar : conn;
  const disabled = apple && (!target || target.state === "disabled" || target.userDisabled);
  const validEmail = Boolean(normalizeRecipientEmail(email));
  const caldavUrl = endpoint(provider, site, email);
  const invalidEmail = (emailTouched && !!email && !validEmail) || (google && validEmail && !caldavUrl);
  const detected = validEmail ? inferCalendarProvider(email) : "custom";
  // Login addresses for independent calendars can belong to a different mail provider.
  const suggestProvider = custom || provider === "fastmail" || provider === "yahoo";
  const suggestion = suggestProvider && detected !== "custom" && detected !== provider ? detected : undefined;
  const limit = suggestion === "google" ? "serverAccount.googleCalendarLimit" :
    suggestion === "outlook" ? "serverAccount.outlookCalendarLimit" : undefined;
  const showEmail = provider && !disabled && !checking && (!google || signIn.available);
  const showFields = showEmail && (custom || !suggestion);
  const preview = google || outlook;
  function choose(value: string, retainEmail = false) {
    if (busy || !isCalendarProvider(value)) return;
    setProvider(value);
    if (!retainEmail) setEmail("");
    setEmailTouched(false);
    setSite("");
    setUsername("");
    setAlias("");
    setError(undefined);
  }

  async function submit() {
    if (!showFields || !provider || !validEmail || busy || !target) return;
    if (!apple && !caldavUrl) return setError(google ? "serverAccount.invalidAddress" : "serverAccount.badCalendar");
    if (google) {
      setError(undefined);
      await signIn.start({ email: email.trim(), alias: alias.trim() || undefined });
      return;
    }
    const field = password.current;
    if (!field?.value.trim()) return setError("serverAccount.missingPassword");
    const value = apple ? field.value.trim() : field.value;
    field.value = "";
    setTesting(true);
    setError(undefined);
    try {
      const account = { email: email.trim(), alias: alias.trim() || undefined, password: value };
      const result = apple
        ? await api.connectDirect("icloud-calendar", account)
        : await api.connectDirect("caldav-calendar", {
            ...account, calendarProvider: provider, caldavUrl,
            ...(nextcloud && username.trim() ? { calendarUsername: username.trim() } : {}),
          });
      if (result.connection?.app !== target.app || result.connection.state !== "ready") throw new Error("Calendar is unavailable.");
      onConnected(result.connection);
    } catch {
      setError(provider === "custom" ? "serverAccount.calendarFailed" : "serverAccount.providerFailed");
    } finally {
      setTesting(false);
    }
  }

  if (google && signIn.url) {
    return <Modal open title={t("connectDialog.titleWaiting", { vendor: "Google" })} onOpenChange={open => !open && close()}
      footer={<div className={formActions}>
        <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" className={wrapButton} onClick={signIn.poll}>{t("connectDialog.finished")}</Button>
      </div>}>
      <div role="status" className="flex flex-col items-center text-center text-sm">
        <p>{t("connectDialog.openPagePrompt", { vendor: "Google" })}</p>
        <SignInProgress signInUrl={signIn.url} viaDashboard={false} vendor="Google" checkFailed={signIn.checkFailed} />
      </div>
    </Modal>;
  }

  const emailField = <Field label={t("directConnect.emailLabel")} htmlFor={prefix + "email"} error={invalidEmail && t("serverAccount.invalidAddress")}>
    <TextInput id={prefix + "email"} type="email" required={!!showFields} maxLength={254} value={email} autoComplete="email"
      aria-invalid={invalidEmail} aria-describedby={invalidEmail ? prefix + "email-desc" : undefined} onBlur={() => setEmailTouched(true)}
      onChange={event => { setEmail(event.target.value); setEmailTouched(false); }} autoCapitalize="off" spellCheck={false} />
  </Field>;
  const details = google && (caldavUrl || !signIn.available) && <details className="space-y-2 text-sm text-ink-2">
    <summary className="cursor-pointer">{t("serverAccount.googlePreview")}</summary>
    {!signIn.available && emailField}
    {caldavUrl && <ResolvedAddress key={caldavUrl} address={caldavUrl} />}
  </details>;

  return (
    <Modal open title={title} onOpenChange={open => !open && !busy && close()} scrollDescription
      description={!google && <span className="[@media(max-height:25rem)]:sr-only">{t("connections.description.caldav-calendar")}</span>}
      footer={provider && <div className={formActions}>
        <Button variant="ghost" disabled={busy} onClick={close} className="[@media(max-height:25rem)]:hidden">{t("common.cancel")}</Button>
        {disabled && appleCalendar && <Button variant="primary" className={wrapButton}
          onClick={() => useApp.getState().set({ connectApp: "icloud-calendar", connectAddAnother: false })}>
          {t("connectDialog.turnBackOnTitle", { name: appleCalendar.name })}
        </Button>}
        {checking && <Button loading className={wrapButton}>{t("disclosure.loading")}</Button>}
        {statusFailed && <Button variant="primary" className={wrapButton} onClick={signIn.retryStatus}>{t("common.tryAgain")}</Button>}
        {external && !signIn.onHost && <HostedAppButton app="google-calendar" />}
        {external && signIn.onHost && <LinkButton variant="primary" className={wrapButton} href="https://calendar.google.com/" target="_blank" rel="noreferrer noopener">
          {t("serverAccount.googleOpen")} <ExternalLink className="size-4 shrink-0" aria-hidden />
        </LinkButton>}
        {showFields && <Button variant="primary" className={wrapButton} type="submit" form={prefix}
          disabled={!validEmail || (preview && !caldavUrl)} loading={busy}>
          {google ? t("serverAccount.googleSignIn") : t(testing ? "directConnect.testing" : "directConnect.testAndConnect")}
        </Button>}
      </div>}>
      <form id={prefix} autoComplete="off" className="[@media(max-height:25rem)]:-mt-4"
        onChange={() => setError(undefined)} onSubmit={event => { event.preventDefault(); void submit(); }}>
        <fieldset className="min-w-0 space-y-4 [overflow-wrap:anywhere]" disabled={busy}>
          <Field label={t("serverAccount.calendarProvider")} htmlFor={prefix + "calendarProvider"}>
            <Select id={prefix + "calendarProvider"} value={provider} onChange={choose}>
              <option value="" disabled>{t("serverAccount.chooseCalendar")}</option>
              {Object.entries(names).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </Field>
          {statusFailed && <Notice tone="bad">{t("serverAccount.googleStatusFailed")}</Notice>}
          {external && <>
            {signIn.onHost
              ? <Notice title={t("serverAccount.googleUnavailable")}>{t("serverAccount.googleExternal")}</Notice>
              : <Notice>{t("serverAccount.googleHosted")}</Notice>}
            {details}
          </>}
          {disabled && <Notice>{t("serverAccount.appleDisabled")}</Notice>}
          {showEmail && <>
            {emailField}
            {limit && <Notice>{t(limit)}</Notice>}
            {suggestion && <Notice>
              <p>{t("serverAccount.providerSuggestion", { name: names[suggestion] })}</p>
              <Button className={wrapButton + " mt-2"} size="sm" onClick={() => choose(suggestion, true)}>
                {t("serverAccount.useProvider", { name: names[suggestion] })}
              </Button>
            </Notice>}
          </>}
          {showFields && <>
            {(nextcloud || custom || outlook) && <Field label={t(outlook ? "serverAccount.gatewayHost" : nextcloud ? "serverAccount.cloudSite" : "serverAccount.calendarUrl")}
              htmlFor={prefix + "url"} hint={t(outlook ? "serverAccount.gatewayHint" : nextcloud ? "serverAccount.cloudHint" : "serverAccount.calendarHint")}>
              <TextInput id={prefix + "url"} type="text" inputMode="url" required maxLength={2048}
                placeholder={outlook ? "dav.example.com" : nextcloud ? "cloud.example.com" : "calendar.example.com"}
                value={site} onChange={event => setSite(event.target.value)} autoComplete="off" autoCapitalize="off"
                aria-describedby={prefix + "url-desc"} spellCheck={false} />
            </Field>}
            {outlook && caldavUrl && <ResolvedAddress key={caldavUrl} address={caldavUrl} />}
            {outlook && validEmail && !caldavUrl && !!site.trim() && <Notice tone="bad">{t("serverAccount.badCalendar")}</Notice>}
            {google && <Notice>{t("serverAccount.googleHint")}</Notice>}
            {nextcloud && <Field label={t("serverAccount.cloudLogin")} htmlFor={prefix + "calendarUsername"}>
              <TextInput id={prefix + "calendarUsername"} value={username} onChange={event => setUsername(event.target.value)}
                maxLength={254} autoComplete="off" autoCapitalize="off" spellCheck={false} />
            </Field>}
            {!google && (!outlook || caldavUrl) && <Field label={t(outlook ? "serverAccount.gatewayPassword" : "serverAccount.password")}
              htmlFor={prefix + "password"} hint={t(
              outlook ? "serverAccount.gatewayCredential" :
              apple ? "serverAccount.appleHint" : provider === "fastmail" ? "serverAccount.fastmailHint" : provider === "yahoo" ? "serverAccount.yahooHint" :
                nextcloud ? "serverAccount.cloudPassword" : "serverAccount.calendarPassword"
            )}>
              <SecretInput key={JSON.stringify([provider, email, site, username])} id={prefix + "password"} ref={password}
                required autoCapitalize="off" maxLength={1024} aria-describedby={prefix + "password-desc"} />
            </Field>}
            {(provider === "icloud" || provider === "fastmail" || provider === "yahoo") && <AppPasswordLink provider={provider} />}
            {nextcloud && caldavUrl && <AppPasswordLink provider="nextcloud" endpoint={caldavUrl} />}
            <Field label={t("connectDialog.aliasLabel")} htmlFor={prefix + "alias"} hint={t("connectDialog.aliasHint", { name: target?.name ?? conn.name })}>
              <TextInput id={prefix + "alias"} value={alias} onChange={event => setAlias(event.target.value)} maxLength={40}
                autoComplete="off" aria-describedby={prefix + "alias-desc"} placeholder={t("connectDialog.aliasPlaceholder")} />
            </Field>
            {details}
          </>}
          {error && <div ref={focusError} tabIndex={-1}><Notice tone="bad">{t(error)}</Notice></div>}
          {target && <ConnectedAccountsSummary conn={target} accounts={activeAccountsOf(target)} variant="existing" />}
          {showFields && <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("directConnect.privacyTitle")}>
            {t(google ? "serverAccount.googlePrivacy" : "serverAccount.calendarPrivacy")}
          </Notice>}
        </fieldset>
      </form>
    </Modal>
  );
}
