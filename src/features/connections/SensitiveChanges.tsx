import { useState } from "react";
import { Button, Card, SectionTitle, SettingRow, Switch, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useLocale, useT } from "@/lib/i18n";
import { attempt } from "@/lib/store";
import type { ConnectedAccount, Connection, StandingGrant } from "@shared/types";
import { hasStandingGrant, standingGrant } from "../../../shared/standing-grants";
import { sensitiveChanges, sensitiveLabel, supportedChanges, supportsWholeAccount } from "../../../shared/sensitive-changes";
import { allAccountsOf, displayAccount } from "./shared";

type Props = { conn: Connection; onChange: (updated: Connection) => void };

function AccountChanges({ conn, account, onChange }: Props & { account: ConnectedAccount }) {
  const t = useT(), locale = useLocale();
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const effects = supportedChanges(conn.app);
  const wholeEffects = effects.filter(supportsWholeAccount);
  const id = conn.connector === "direct" ? account.id : account.composioId;
  const saved = conn.standing.filter(g => g.sensitive && g.accountId === id && g.connectedAt === account.connectedAt);
  const writable = conn.state === "ready" && !conn.uninstalled && !conn.disconnected && conn.access !== "read" &&
    Boolean(id) && Boolean(account.connectedAt && Number.isSafeInteger(account.connectedAt) && account.connectedAt > 0);
  const save = async (request: () => Promise<Connection>) => {
    setBusy(true);
    try { const updated = await attempt(request); if (updated) onChange(updated); } finally { setBusy(false); }
  };
  const allAllowed = wholeEffects.length > 0 && wholeEffects.every(effect => saved.some(g => g.sensitive?.effect === effect && g.sensitive.target === null));
  const trimmedTarget = target.trim();
  return <div className="space-y-2">
    <h4 className="text-sm font-semibold [overflow-wrap:anywhere]">{displayAccount(account)}</h4>
    {effects.some(effect => sensitiveChanges[effect].targeted) && writable &&
      <label className="block text-sm">{t("sensitive.target")}
        <TextInput value={target} maxLength={2048} onChange={e => setTarget(e.target.value)} />
        <span className="text-xs text-ink-3">{t("sensitive.targetHint")}</span>
      </label>}
    <Card className="divide-y divide-line">
      {effects.filter(effect => !trimmedTarget || sensitiveChanges[effect].targeted).map(effect => {
        const effectiveTarget = trimmedTarget ? (effect === "sendMail" ? trimmedTarget.toLowerCase() : trimmedTarget) : null;
        const scope = { effect, target: effectiveTarget };
        const grant = standingGrant(conn, sensitiveChanges[effect].kind, id, scope);
        const whole = supportsWholeAccount(effect) && saved.some(g => g.sensitive?.effect === effect && g.sensitive.target === null);
        const allowed = whole || hasStandingGrant(conn, grant);
        const label = sensitiveLabel(scope, locale);
        const description = whole
          ? t("sensitive.covered")
          : allowed
            ? t("sensitive.allow")
            : !supportsWholeAccount(effect) && !grant
              ? t("sensitive.targetRequired")
              : t("sensitive.ask");
        return <SettingRow key={effect} title={<span className="[overflow-wrap:anywhere]">{label}</span>}
          description={description}>
          <Switch label={displayAccount(account) + " · " + label + " · " + t("sensitive.allow")} checked={allowed}
            disabled={busy || !writable || !grant || (!!trimmedTarget && whole)}
            onChange={value => grant && void save(() => api.setStanding(conn.app, grant, value))} />
        </SettingRow>;
      })}
      {saved.filter(g => g.sensitive!.target !== null || !writable).map(g =>
        <SettingRow key={JSON.stringify(g)} title={<span className="[overflow-wrap:anywhere]">{sensitiveLabel(g.sensitive!, locale)}</span>}
          description={g.sensitive!.target === null ? t("sensitive.account") : t("sensitive.saved")}>
          <Button disabled={busy} onClick={() => void save(() => api.setStanding(conn.app, g, false))}>{t("sensitive.revoke")}</Button>
        </SettingRow>)}
    </Card>
    {!trimmedTarget && (writable || saved.length > 0) && <div className="flex flex-wrap gap-2">
      {writable && wholeEffects.length > 0 && <Button className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={busy || allAllowed} onClick={() => void save(() => api.setSensitiveChanges(conn.app, id!, account.connectedAt!, wholeEffects, true))}>{t("sensitive.all")}</Button>}
      <Button className="h-auto! min-h-10 max-w-full py-2 whitespace-normal!" disabled={busy || !saved.length || !id} onClick={() => void save(() => api.setSensitiveChanges(conn.app, id!, account.connectedAt!, effects, false))}>{t("sensitive.reset")}</Button>
    </div>}
  </div>;
}

export function SensitiveChanges({ conn, onChange }: Props) {
  const t = useT(), locale = useLocale();
  const [busy, setBusy] = useState(false);
  const accounts = allAccountsOf(conn);
  const hasSupported = supportedChanges(conn.app).length > 0;
  const matchedKeys = new Set(
    hasSupported
      ? accounts.map((account) => `${conn.connector === "direct" ? account.id : account.composioId ?? ""}:${account.connectedAt ?? ""}`)
      : [],
  );
  const unmatched = conn.standing.filter(
    (g) => g.sensitive && !matchedKeys.has(`${g.accountId}:${g.connectedAt ?? ""}`),
  );
  if ((!hasSupported || !accounts.length) && !unmatched.length) return null;
  const revoke = async (grant: StandingGrant) => {
    setBusy(true);
    try {
      const updated = await attempt(() => api.setStanding(conn.app, grant, false));
      if (updated) onChange(updated);
    } finally {
      setBusy(false);
    }
  };
  return <section className="space-y-3">
    <SectionTitle hint={t("sensitive.hint")}>{t("sensitive.title")}</SectionTitle>
    {hasSupported && accounts.map(account => <AccountChanges key={account.id + ":" + account.connectedAt} conn={conn} account={account} onChange={onChange} />)}
    {unmatched.length > 0 && (
      <Card className="divide-y divide-line">
        {unmatched.map((g) => {
          const acct = accounts.find((a) => a.id === g.accountId || a.composioId === g.accountId);
          const acctLabel = acct ? displayAccount(acct) : g.accountId;
          return (
            <SettingRow
              key={JSON.stringify(g)}
              title={<span className="[overflow-wrap:anywhere]">{acctLabel} · {sensitiveLabel(g.sensitive!, locale)}</span>}
              description={g.sensitive!.target === null ? t("sensitive.account") : t("sensitive.saved")}
            >
              <Button disabled={busy} onClick={() => void revoke(g)}>{t("sensitive.revoke")}</Button>
            </SettingRow>
          );
        })}
      </Card>
    )}
  </section>;
}
