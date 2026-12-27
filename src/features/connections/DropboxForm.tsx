import type { Connection } from "@shared/types";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { useId, useState } from "react";
import { Button, Field, LinkButton, Modal, Notice, TextInput } from "@/design/ui";
import { useT, type MessageKey } from "@/lib/i18n";
import { focusError, formActions, wrapButton } from "./AccountSetupLinks";
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";
import { SignInProgress } from "./SignInProgress";
import { useDropbox } from "./useDropbox";

export function DropboxForm({ conn, title, close, onConnected }: {
  conn: Connection; title: string;
  close: () => void; onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const prefix = useId();
  const [alias, setAlias] = useState("");
  const [error, setError] = useState<MessageKey>();
  const [code, setCode] = useState("");
  const signIn = useDropbox(onConnected, setError);
  const vendor = conn.vendor;

  if (signIn.url && signIn.needsCode && signIn.code !== "accepted") {
    const codeError = signIn.code === "refused" ? "dropbox.codeRefused" :
      signIn.code === "unsent" || signIn.checkFailed ? "connectDialog.stillWaitingError" : undefined;
    // Only an answer to a pasted code takes the focus. A failed background check must not interrupt typing.
    const answered = signIn.code === "refused" || signIn.code === "unsent";
    return <Modal open title={t("connectDialog.titleWaiting", { vendor })} onOpenChange={open => !open && close()}
      footer={<div className={formActions}>
        <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
        <Button type="submit" form={prefix + "code-form"} variant="primary" className={wrapButton} disabled={!code.trim()}
          loading={signIn.code === "checking"}>{t("common.continue")}</Button>
      </div>}>
      <form id={prefix + "code-form"} autoComplete="off" className="space-y-4 [overflow-wrap:anywhere]" onSubmit={event => {
        event.preventDefault();
        void signIn.enterCode(code);
      }}>
        <p className="text-sm">{t("dropbox.codeSteps")}</p>
        <LinkButton href={signIn.url} target="_blank" rel="noreferrer noopener" className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!">
          <ExternalLink className="size-4" aria-hidden />{t("models.openSignInPage")}
        </LinkButton>
        <Field htmlFor={prefix + "code"} label={t("dropbox.code")}
          error={codeError && <span key={String(answered)} ref={answered ? focusError : undefined} tabIndex={-1}>{t(codeError)}</span>}>
          <TextInput id={prefix + "code"} data-hands="" value={code} maxLength={600} autoComplete="off" autoCapitalize="none" autoCorrect="off"
            spellCheck={false} aria-invalid={signIn.code === "refused"} aria-describedby={codeError && prefix + "code-desc"}
            onChange={event => setCode(event.target.value)} />
        </Field>
      </form>
    </Modal>;
  }

  if (signIn.url) {
    return <Modal open title={t("connectDialog.titleWaiting", { vendor })} onOpenChange={open => !open && close()}
      footer={<div className={formActions}>
        <Button variant="ghost" onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" className={wrapButton} onClick={signIn.poll}>{t("connectDialog.finished")}</Button>
      </div>}>
      <div role="status" className="flex flex-col items-center text-center text-sm">
        <p>{t("connectDialog.openPagePrompt", { vendor })}</p>
        <SignInProgress signInUrl={signIn.url} viaDashboard={false} vendor={vendor} checkFailed={signIn.checkFailed} />
      </div>
    </Modal>;
  }

  if (!signIn.available) {
    return <Modal open title={title} onOpenChange={open => !open && close()}
      footer={<div className={formActions}>
        <Button variant={signIn.statusFailed ? "ghost" : "primary"} onClick={close}>{t("common.close")}</Button>
        {signIn.statusFailed && <Button variant="primary" className={wrapButton} onClick={signIn.retryStatus}>{t("common.tryAgain")}</Button>}
      </div>}>
      {signIn.available === undefined ? <p role="status">{t("disclosure.loading")}</p> :
        <Notice tone={signIn.statusFailed ? "bad" : "neutral"}>
          {t(signIn.statusFailed ? "serverAccount.googleStatusFailed" : "dropbox.unavailable")}
        </Notice>}
    </Modal>;
  }

  return (
    <Modal open title={title} onOpenChange={open => !open && close()} scrollDescription
      description={<span className="[@media(max-height:25rem)]:sr-only">{t("connections.description.dropbox")}</span>}
      footer={<div className={formActions}>
        <Button variant="ghost" onClick={close} className="[@media(max-height:25rem)]:hidden">{t("common.cancel")}</Button>
        <Button type="submit" form={prefix} variant="primary" className={wrapButton} loading={signIn.opening}>{t("dropbox.signIn")}</Button>
      </div>}>
      <form id={prefix} autoComplete="off" onSubmit={event => {
        event.preventDefault();
        setError(undefined);
        setCode("");
        void signIn.start({ alias: alias.trim() || undefined });
      }}>
        <fieldset disabled={signIn.opening} className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
          {error && <div ref={focusError} tabIndex={-1}><Notice tone="bad">{t(error)}</Notice></div>}
          <Notice>{t("dropbox.permissions")}</Notice>
          <Field htmlFor={prefix + "alias"} label={t("connectDialog.aliasLabel")} hint={t("connectDialog.aliasHint", { name: conn.name })}>
            <TextInput id={prefix + "alias"} value={alias} maxLength={40} autoComplete="off" aria-describedby={prefix + "alias-desc"}
              placeholder={t("connectDialog.aliasPlaceholder")} onChange={event => setAlias(event.target.value)} />
          </Field>
          <p className="text-sm text-ink-2">{t("dropbox.limits")}</p>
          <ConnectedAccountsSummary conn={conn} accounts={activeAccountsOf(conn)} variant="existing" />
          <Notice icon={<ShieldCheck className="size-4.5" aria-hidden />} title={t("directConnect.privacyTitle")}>{t("dropbox.privacy")}</Notice>
        </fieldset>
      </form>
    </Modal>
  );
}
