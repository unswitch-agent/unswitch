import { ChevronDown, Plus } from "lucide-react";
import { useState } from "react";
import { Button, Card, Switch, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import type { ConnectedAccount, Connection, StandingGrant } from "@shared/types";
import { isRoutineEdit } from "@shared/account-changes";
import { normalizeRecipientEmail } from "@shared/mail-address";
import { hasStandingGrant, sameStandingGrant, standingGrant } from "@shared/standing-grants";
import { sensitiveChanges, supportedChanges, supportsWholeAccount, type SensitiveChange } from "@shared/sensitive-changes";
import { consentControlId } from "./consentControls";
import { accountChangeLabel, allAccountsOf, displayAccount, effectTitle, isDirectMail, ordinaryChangeLabel } from "./shared";

/** Saves each signed-in account's routine edits again, so the vault's copy covers scheduled tasks too. */
export async function confirmRoutineEdits(conn: Connection): Promise<Connection> {
  const live = (grant: StandingGrant) => allAccountsOf(conn).some(a => a.status === "active" && a.connectedAt === grant.connectedAt &&
    (conn.connector === "direct" ? a.id : a.composioId) === grant.accountId);
  let updated = conn;
  for (const grant of conn.standing) if (isRoutineEdit(grant) && live(grant)) updated = await api.setStanding(conn.app, grant, true);
  return updated;
}

type Props = { conn: Connection; busy: boolean; save: (request: () => Promise<Connection>) => Promise<boolean> };
type AccountProps = Props & { account: ConnectedAccount; saved: StandingGrant[] };

function Revoke({ conn, busy, save, grant, label }: Props & { grant: StandingGrant; label: string }) {
  const t = useT();
  return (
    <Button size="sm" disabled={busy} aria-label={`${t("sensitive.revoke")} · ${label}`}
      onClick={() => void save(() => api.setStanding(conn.app, grant, false))}>
      {t("sensitive.revoke")}
    </Button>
  );
}

function ChangeSwitch({ conn, busy, save, account, grant, title, description }: Props & {
  account: ConnectedAccount; grant: StandingGrant; title: string; description?: string;
}) {
  const t = useT();
  const allowed = hasStandingGrant(conn, grant);
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{title}</p>
        <p className="mt-0.5 text-[0.875rem] text-ink-3">{description ?? t(allowed ? "sensitive.covered" : "sensitive.ask")}</p>
      </div>
      <Switch checked={allowed} disabled={busy} label={`${displayAccount(account)} · ${title} · ${t("sensitive.allowAccount")}`}
        onChange={allow => void save(() => api.setStanding(conn.app, grant, allow))} />
    </div>
  );
}

// A destination belongs to one action. A blank or invalid value must never create an account-wide exception.
function AddDestination({ conn, account, effect, busy, save }: Props & { account: ConnectedAccount; effect: SensitiveChange }) {
  const t = useT(), locale = useLocale();
  const [input, setInput] = useState<string | null>(null);
  const recipient = effect === "sendMail";
  const folder = !recipient && isDirectMail(conn);
  const addLabel = t(recipient ? "sensitive.addRecipient" : folder ? "connections.mail.addFolder" : "sensitive.addDestination");
  if (input === null) return (
    <Button size="sm" variant="ghost" className="-ml-2 mt-1 text-accent" disabled={busy}
      aria-label={`${addLabel} · ${effectTitle(conn, effect, locale)} · ${displayAccount(account)}`}
      icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setInput("")}>
      {addLabel}
    </Button>
  );
  const target = recipient ? normalizeRecipientEmail(input) : input.trim();
  const grant = target ? standingGrant(conn, sensitiveChanges[effect].kind, account.id, { effect, target }) : undefined;
  const duplicate = hasStandingGrant(conn, grant);
  const invalid = Boolean(input.trim() && !grant);
  return (
    <form className="mt-2 space-y-2" onSubmit={async event => {
      event.preventDefault();
      if (!busy && grant && !duplicate && await save(() => api.setStanding(conn.app, grant, true))) setInput(null);
    }}>
      <label className="block space-y-1 text-[0.875rem] text-ink-2">
        <span>{t(recipient ? "sensitive.recipient" : folder ? "connections.mail.folder" : conn.app === "dropbox" ? "sensitive.path" : "sensitive.destination")}</span>
        <TextInput value={input} onChange={event => setInput(event.target.value)}
          autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode={recipient ? "email" : "text"}
          maxLength={recipient ? 320 : 2048} disabled={busy} aria-invalid={invalid} />
      </label>
      {invalid && <p role="status" className="text-xs text-bad">{t(recipient ? "sensitive.invalidRecipient" : "sensitive.invalidDestination")}</p>}
      {duplicate && <p role="status" className="text-xs text-ink-3">{t("sensitive.saved")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" type="submit" disabled={busy || !grant || duplicate}>{t("sensitive.allow")}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setInput(null)}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}

function EffectRow({ effect, saved, ...props }: AccountProps & { effect: SensitiveChange }) {
  const t = useT(), locale = useLocale();
  const { conn, account } = props;
  const title = effectTitle(conn, effect, locale);
  const meta = sensitiveChanges[effect];
  const whole = standingGrant(conn, meta.kind, account.id, { effect, target: null });
  const allowed = hasStandingGrant(conn, whole);
  const destinations = saved.filter(g => g.sensitive?.effect === effect && g.sensitive.target !== null);
  return (
    <div className="px-4 py-3">
      {whole ? (
        <ChangeSwitch {...props} grant={whole} title={title}
          description={!allowed && destinations.length ? t("sensitive.onlySaved") : undefined} />
      ) : (
        <>
          <p className="text-sm font-medium text-ink">{title}</p>
          <p className="mt-0.5 text-[0.875rem] text-ink-3">{t(destinations.length ? "sensitive.onlySaved" : "sensitive.ask")}</p>
        </>
      )}
      {allowed && destinations.length > 0 && <p className="mt-2 text-xs text-ink-3">{t("sensitive.retained")}</p>}
      {destinations.map(grant => (
        <div key={JSON.stringify(grant)} className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[0.875rem]">
          <span className="min-w-0 flex-1 basis-32">{grant.sensitive?.target}</span>
          <Revoke {...props} grant={grant} label={`${displayAccount(account)} · ${title} · ${grant.sensitive?.target}`} />
        </div>
      ))}
      {meta.targeted && !allowed && <AddDestination {...props} effect={effect} />}
    </div>
  );
}

function AccountChanges({ ordinary, effects, ...props }: AccountProps & { ordinary: StandingGrant[]; effects: SensitiveChange[] }) {
  const t = useT(), locale = useLocale();
  const { conn, account, saved, busy, save } = props;
  const wholeEffects = effects.filter(supportsWholeAccount);
  const allAllowed = wholeEffects.every(effect => saved.some(g => g.sensitive?.effect === effect && g.sensitive.target === null));
  const accountId = conn.connector === "direct" ? account.id : account.composioId;
  const { connectedAt } = account;
  const bulk = (allow: boolean) => {
    if (accountId && connectedAt) {
      const selected = allow ? wholeEffects : effects;
      void save(() => api.setSensitiveChanges(conn.app, accountId, connectedAt, selected, allow));
    }
  };
  return (
    <details className="group rounded-2xl bg-surface">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block text-sm font-semibold">{displayAccount(account)}</span>
          <span className="mt-0.5 block text-[0.875rem] text-ink-3">
            {saved.length === 1
              ? t("connections.singleException", { action: accountChangeLabel(conn, saved[0], locale) })
              : saved.length ? t("connections.exceptionCount", { count: saved.length }) : t("connections.noExceptions")}
          </span>
        </span>
        <ChevronDown className="size-4 shrink-0 text-ink-3 group-open:rotate-180" aria-hidden />
      </summary>
      {ordinary.length > 0 && (
        <div data-consent-control={consentControlId("standing")}>
          {ordinary.map(grant => (
            <div key={grant.kind} className="border-t border-line px-4 py-3">
              <ChangeSwitch {...props} grant={grant} title={ordinaryChangeLabel(conn, grant.kind)} />
            </div>
          ))}
        </div>
      )}
      {effects.length > 0 && (
        <div data-consent-control={consentControlId("sensitive")} className="divide-y divide-line border-t border-line">
          <div className="bg-sunken/60 px-4 py-2 text-[0.875rem] text-ink-2">
            <h4 className="font-semibold">{t("sensitive.title")}</h4>
            {isDirectMail(conn) && <p className="mt-0.5">{t("connections.mail.folderAccess")}</p>}
          </div>
          {effects.map(effect => <EffectRow key={effect} {...props} effect={effect} />)}
          <div className="flex flex-wrap gap-2 px-4 py-3">
            {wholeEffects.length > 1 && <Button size="sm" className="h-auto! min-h-9 max-w-full py-2 whitespace-normal!"
              disabled={busy || allAllowed} onClick={() => bulk(true)}>
              {t(wholeEffects.length === effects.length ? "sensitive.all" : "sensitive.allExceptSending")}
            </Button>}
            <Button size="sm" className="h-auto! min-h-9 max-w-full py-2 whitespace-normal!"
              disabled={busy || !saved.some(g => g.sensitive)} onClick={() => bulk(false)}>
              {t("sensitive.reset")}
            </Button>
          </div>
        </div>
      )}
    </details>
  );
}

export function SensitiveChanges(props: Props) {
  const t = useT(), locale = useLocale();
  const { conn } = props;
  const accounts = allAccountsOf(conn);
  const effects = supportedChanges(conn.app);
  const matched = new Set<StandingGrant>();
  const rows = accounts.flatMap(account => {
    if (account.status !== "active" || conn.userDisabled || conn.live === false) return [];
    const ordinary = conn.reviewActions.flatMap(kind => standingGrant(conn, kind, account.id) ?? []);
    // Only offer changes for an enrollment the registry can bind to a verified account.
    // Some apps only have changes that always name a destination, so probe those with a placeholder one.
    const verified = effects.some(effect => standingGrant(conn, sensitiveChanges[effect].kind, account.id,
      { effect, target: supportsWholeAccount(effect) ? null : "destination" }));
    if (!ordinary.length && !verified) return [];
    const id = conn.connector === "direct" ? account.id : account.composioId;
    const saved = conn.standing.filter(g => {
      if (g.accountId !== id || g.connectedAt !== account.connectedAt) return false;
      return g.sensitive ? effects.includes(g.sensitive.effect) : ordinary.some(row => sameStandingGrant(row, g));
    });
    for (const grant of saved) matched.add(grant);
    return <AccountChanges key={JSON.stringify([id, account.connectedAt])} {...props} account={account}
      saved={saved} ordinary={ordinary} effects={verified ? effects : []} />;
  });
  // Disabling an app, losing an account or changing modes must never hide a saved grant from revocation.
  const unmatched = conn.standing.filter(grant => !matched.has(grant));
  if (!rows.length && !unmatched.length) return null;
  return (
    <div data-hands="" className="mt-4 space-y-2 [overflow-wrap:anywhere]">
      <h3 className="text-sm font-semibold">{t("connections.exceptions")}</h3>
      {rows.length > 0 && <p className="text-[0.875rem] text-ink-3">{t("connections.exceptionsHint")}</p>}
      {rows}
      {unmatched.length > 0 && (
        <Card className="divide-y divide-line">
          {unmatched.map(grant => {
            const account = accounts.find(a => (conn.connector === "direct" ? a.id : a.composioId) === grant.accountId && a.connectedAt === grant.connectedAt);
            const title = accountChangeLabel(conn, grant, locale);
            const label = `${account ? displayAccount(account) : grant.accountId} · ${title}`;
            return (
              <div key={JSON.stringify(grant)} data-consent-control={consentControlId(grant.sensitive ? "sensitive" : "standing")}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                <span className="min-w-0 flex-1 basis-40">{label}</span>
                <Revoke {...props} grant={grant} label={label} />
              </div>
            );
          })}
        </Card>
      )}
    </div>
  );
}
