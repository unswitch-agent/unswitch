import type { Connection, MacCalendarChoice } from "@shared/types";
import { useId, useState } from "react";
import { Button, Field, Modal, Notice, TextInput } from "@/design/ui";
import { api, ApiError } from "@/lib/api";
import { useT, type MessageKey } from "@/lib/i18n";
import { useDirectAvailability } from "./useDirectSignIn";
import { focusError, formActions, wrapButton } from "./AccountSetupLinks";
import { activeAccountsOf, ConnectedAccountsSummary } from "./shared";

export function MacCalendarForm({ conn, title, close, onConnected }: {
  conn: Connection; title: string;
  close: () => void; onConnected: (connection: Connection) => void;
}) {
  const t = useT();
  const prefix = useId();
  const status = useDirectAvailability(true, api.macCalendarStatus, 10_000);
  const [calendars, setCalendars] = useState<MacCalendarChoice[]>();
  const [selected, setSelected] = useState("");
  const [alias, setAlias] = useState("");
  const [pending, setPending] = useState<"list" | "connect">();
  const [error, setError] = useState<MessageKey>();
  const choice = calendars?.find(c => c.id === selected && c.writable);
  const writable = calendars?.some(c => c.writable);
  const help = t("serverAccount.macAdd");
  const cancelled = error === "serverAccount.macCancelled";
  const refresh = calendars || cancelled || error === "serverAccount.macConnectFailed";

  async function list() {
    if (!status.available || pending) return;
    setError(undefined);
    setPending("list");
    setSelected("");
    setAlias("");
    setCalendars(undefined);
    try {
      const result = await api.listMacCalendars();
      setCalendars(result.calendars);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 ? "serverAccount.macPermissionDenied" : "serverAccount.macListFailed");
    } finally {
      setPending(undefined);
    }
  }

  async function connect() {
    if (!status.available || pending || !choice) return;
    setPending("connect");
    setError(undefined);
    try {
      const { connection, accountId } = await api.connectMacCalendar({ id: choice.id, alias: alias.trim() || undefined });
      if (connection.app !== "mac-calendar" || (connection.state !== "ready" && connection.state !== "disabled") ||
          !activeAccountsOf(connection).some(a => a.id === accountId)) {
        throw new Error("Calendar is unavailable.");
      }
      onConnected(connection);
    } catch (err) {
      // The server consumes a calendar selection even when confirmation is cancelled.
      setCalendars(undefined);
      setSelected("");
      setAlias("");
      const code = err instanceof ApiError ? err.status : undefined;
      setError(code === 403 ? "serverAccount.macPermissionDenied" : code === 409 ? "serverAccount.macCancelled" : "serverAccount.macConnectFailed");
    } finally {
      setPending(undefined);
    }
  }

  if (!status.available) {
    return <Modal open title={title} onOpenChange={open => !open && close()}
      footer={<div className={formActions}>
        <Button variant={status.statusFailed ? "ghost" : "primary"} onClick={close}>{t("common.close")}</Button>
        {status.statusFailed && <Button variant="primary" className={wrapButton} onClick={status.retryStatus}>{t("common.tryAgain")}</Button>}
      </div>}>
      {status.available === undefined ? <p role="status">{t("disclosure.loading")}</p> :
        <Notice tone={status.statusFailed ? "bad" : "neutral"}>
          {t(status.statusFailed ? "serverAccount.macStatusFailed" : status.onHost ? "serverAccount.macUnavailable" : "serverAccount.macHost")}
        </Notice>}
    </Modal>;
  }

  return (
    <Modal open title={title} onOpenChange={open => !open && pending !== "connect" && close()}
      footer={<div className={formActions}>
        <Button variant="ghost" disabled={pending === "connect"} onClick={close} className="[@media(max-height:25rem)]:hidden">
          {t("common.cancel")}
        </Button>
        {writable ? <Button type="submit" form={prefix} variant="primary" className={wrapButton} disabled={!choice} loading={!!pending}>
          {t(pending ? "serverAccount.macConfirm" : "connections.connect")}
        </Button> : <Button variant="primary" className={wrapButton} onClick={list} loading={!!pending}>
          {t(pending ? "common.loading" : refresh ? "serverAccount.macRefresh" : error ? "common.tryAgain" : "serverAccount.macChoose")}
        </Button>}
      </div>}>
      <form id={prefix} autoComplete="off" onSubmit={event => { event.preventDefault(); void connect(); }}>
        <fieldset disabled={!!pending} className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
          {!calendars && <>
            <p className="text-sm text-ink-2">{help}</p>
            <Notice>{t("serverAccount.macPermission")}</Notice>
          </>}
          {calendars && <div ref={focusError} tabIndex={-1} className="space-y-2 outline-none">
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-medium">{t("serverAccount.macList")}</legend>
              {calendars.map(c => <label key={c.id}
                className="flex items-start gap-3 rounded-xl border border-line p-3 text-sm has-checked:border-accent has-checked:bg-accent/5">
                <input type="radio" name={prefix + "choice"} className="mt-0.5 size-4 shrink-0 accent-accent" value={c.id}
                  disabled={!c.writable} checked={selected === c.id}
                  onChange={() => { setSelected(c.id); setAlias(""); setError(undefined); }} />
                <span className="min-w-0">
                  <bdi className="block font-medium">{c.title}</bdi>
                  <span className="text-ink-2"><bdi>{c.source}</bdi>{!c.writable && " · " + t("serverAccount.macReadOnly")}</span>
                </span>
              </label>)}
            </fieldset>
            {!writable && <Notice tone="warn">{t("serverAccount.macNoWritable")}</Notice>}
            <p className="text-sm text-ink-2">{help}</p>
            {writable && <Button size="sm" className={wrapButton} onClick={list}>{t("serverAccount.macRefresh")}</Button>}
          </div>}
          {choice && <>
            <Field htmlFor={prefix + "alias"} label={t("connectDialog.aliasLabel")}>
              <TextInput id={prefix + "alias"} value={alias} maxLength={40} autoComplete="off" placeholder={t("connectDialog.aliasPlaceholder")}
                onChange={event => setAlias(event.target.value)} />
            </Field>
            <p role="status" className="text-sm text-ink-2">{t("serverAccount.macConfirmHint")}</p>
          </>}
          {error && <div ref={focusError} tabIndex={-1}>
            <Notice tone={cancelled ? "neutral" : "bad"}>{t(error)}</Notice>
          </div>}
          <p className="text-sm text-ink-2">{t("serverAccount.macLimits")}</p>
          <ConnectedAccountsSummary conn={conn} accounts={activeAccountsOf(conn)} variant="existing" />
        </fieldset>
      </form>
    </Modal>
  );
}
