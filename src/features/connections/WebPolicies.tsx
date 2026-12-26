import { installedWebTargets, type WebRule } from "@shared/web-policy";
import { useState } from "react";
import { Button, Card, SectionTitle, Select, SettingRow, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";

export function WebPolicies() {
  const t = useT();
  const settings = useApp(s => s.settings);
  const connections = useApp(s => s.connections);
  const [scope, setScope] = useState<WebRule["scope"]>("url");
  const [access, setAccess] = useState<WebRule["access"]>("read");
  const [decision, setDecision] = useState<WebRule["decision"]>("deny");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function change(rule: Parameters<typeof api.configureWebPolicy>[0]) {
    setBusy(true);
    setError(false);
    try {
      useApp.getState().set({ settings: await api.configureWebPolicy(rule) });
      return true;
    } catch { setError(true); return false; }
    finally { setBusy(false); }
  }

  const targets = installedWebTargets(connections);
  const rules = settings.webRules ?? [];
  return <section data-hands="" className="space-y-3">
    <SectionTitle hint={t("web.policy.hint")}>{t("web.policy.title")}</SectionTitle>
    {(targets.length > 0 || rules.length > 0) && (
      <Card className="divide-y divide-line">
        {targets.map(service => {
          const key = service.app + ":" + service.target;
          const removed = settings.removedConnectorWebRules?.includes(key) ?? false;
          return <SettingRow key={key} title={service.name + " · " + t(removed ? "web.policy.removed" : "web.policy.deny")}
            description={<span className="break-all">{service.target}</span>}>
            <Button size="sm" disabled={busy} onClick={() => void change({ app: service.app, target: service.target, remove: !removed })}>
              {t(removed ? "web.policy.restore" : "common.remove")}
            </Button>
          </SettingRow>;
        })}
        {rules.map(rule => <SettingRow key={rule.scope + rule.access + rule.target}
          title={[t(`web.policy.${rule.decision}`), t(`web.policy.${rule.access}`), t(`web.policy.${rule.scope}`)].join(" · ")}
          description={<span className="break-all">{rule.target}</span>}>
          <Button size="sm" disabled={busy} onClick={() => void change({ ...rule, remove: true })}>{t("common.remove")}</Button>
        </SettingRow>)}
      </Card>
    )}
    <form className="space-y-2" onSubmit={async event => {
      event.preventDefault();
      if (await change({ scope, access, decision, target, remove: false })) setTarget("");
    }}>
      <label className="block text-sm">{t("web.policy.target")}
        <TextInput value={target} type="url" required maxLength={8192} onChange={event => setTarget(event.target.value)} />
      </label>
      <div className="grid gap-2 sm:grid-cols-3">
        <Select value={scope} aria-label={t("web.permissions.scope")} onChange={v => setScope(v as typeof scope)}>
          {(["url", "site"] as const).map(v => <option key={v} value={v}>{t(`web.policy.${v}`)}</option>)}
        </Select>
        <Select value={access} aria-label={t("web.policy.access")} onChange={v => setAccess(v as typeof access)}>
          {(["read", "write"] as const).map(v => <option key={v} value={v}>{t(`web.policy.${v}`)}</option>)}
        </Select>
        <Select value={decision} aria-label={t("web.policy.decision")} onChange={v => setDecision(v as typeof decision)}>
          {(["deny", "allow"] as const).map(v => <option key={v} value={v}>{t(`web.policy.${v}`)}</option>)}
        </Select>
      </div>
      <Button type="submit" disabled={busy || !target.trim()}>{t("common.add")}</Button>
    </form>
    {error && <p role="alert" className="text-sm text-bad">{t("web.connectors.saveError")}</p>}
  </section>;
}
