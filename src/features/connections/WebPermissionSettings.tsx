import { BUILT_IN_CONNECTORS, ownsWebPermission, type BuiltInConnectorId, type DisclosurePolicy, type WebPermission } from "@shared/types";
import { useEffect, useId, useState } from "react";
import { disclosureTrustControlId } from "./consentControls";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";
import { WebPolicies } from "./WebPolicies";
import { Button, Card, SectionTitle, Select, SettingRow, Switch, TextInput } from "@/design/ui";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

type TargetKind = Extract<WebPermission, { value: string }>["kind"];
const hasTarget = (kind: WebPermission["kind"]): kind is TargetKind =>
  kind === "domain" || kind === "page" || kind === "query";

export function WebPermissionSettings({ id }: { id: BuiltInConnectorId }) {
  const t = useT();
  const web = useApp(s => s.settings.webPermissions);
  const disclosurePolicy: DisclosurePolicy = useApp(s => s.settings.webDisclosure?.[id] === "trust" ? "trust" : "ask");
  const allowed = BUILT_IN_CONNECTORS[id];
  const targetKinds = [...allowed].filter(hasTarget);
  const [kind, setKind] = useState<TargetKind>(targetKinds[0]);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [labelState, setLabelState] = useState<"loading" | "ready" | "error">("loading");
  const inputId = useId();
  useEffect(() => {
    if (!web?.some(p => (p.kind === "query" || p.kind === "page") && ownsWebPermission(id, p.kind))) return;
    let cancelled = false;
    setLabelState("loading");
    api.webPermissionLabels(id).then(next => {
      if (!cancelled) { setLabels(next); setLabelState("ready"); }
    }, () => { if (!cancelled) setLabelState("error"); });
    return () => { cancelled = true; };
  }, [id, web]);

  async function change(scope: WebPermission["kind"], allow: boolean, target?: string) {
    setBusy(true);
    setError("");
    try {
      const settings = await api.configureWebPermission(id, scope, allow, target);
      useApp.getState().set({ settings });
      return true;
    } catch {
      setError(t(allow && target && scope !== "query" ? "web.connectors.addressError" : "web.connectors.saveError"));
      return false;
    } finally { setBusy(false); }
  }
  async function changeDisclosure(policy: DisclosurePolicy) {
    if (busy || policy === disclosurePolicy) return;
    setBusy(true);
    setError("");
    try {
      const settings = await api.setWebDisclosurePolicy(id, policy);
      useApp.getState().set({ settings });
    } catch {
      setError(t("web.connectors.saveError"));
    } finally { setBusy(false); }
  }
  const allSearches = id === "web_search" && web?.some(p => p.kind === "searches");
  const saved = (web ?? []).filter((p): p is Extract<WebPermission, { value: string }> => "value" in p && ownsWebPermission(id, p.kind));
  const toggleScopes = allowed.filter(
    (scope): scope is Exclude<WebPermission["kind"], TargetKind> => !hasTarget(scope),
  );
  return (
    <div data-hands="" className="space-y-6">
      <Card className="divide-y divide-line">
        {toggleScopes.map((scope) => (
          <SettingRow key={scope} title={t(`web.permissions.${scope}`)} description={t(`web.permissions.${scope}Desc`)}>
            <Switch label={t(`web.permissions.${scope}`)} checked={web?.some((p) => p.kind === scope) ?? false} disabled={busy}
              onChange={(allow) => void change(scope, allow)} />
          </SettingRow>
        ))}
        <div data-consent-control={disclosureTrustControlId("web")}>
          <SettingRow title={t("disclosure.sensitiveCheck")} description={t("disclosure.sensitiveCheckHint")}>
            <DisclosurePolicyControl
              label={`${t(`web.connectors.${id}`)} · ${t("disclosure.sensitiveCheck")}`}
              value={disclosurePolicy}
              disabled={busy}
              onChange={(policy) => void changeDisclosure(policy)}
            />
          </SettingRow>
        </div>
      </Card>
      <section>
        <SectionTitle hint={allSearches ? t("web.connectors.allSearches") : undefined}>{t("web.connectors.saved")}</SectionTitle>
        <Card className="divide-y divide-line">
          {saved.length === 0 && <p className="px-4 py-3 text-sm text-ink-3">{t("web.connectors.empty")}</p>}
          {saved.map(p => {
            const target = p.kind === "query" || p.kind === "page"
              ? labels[p.value] ?? t(`web.connectors.label.${labelState}`, { id: p.value.slice(0, 12) })
              : p.value;
            return (
              <SettingRow key={p.kind + p.value} title={t(`web.connectors.scope.${p.kind}`)}
                description={<>
                  <span className="block max-h-28 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{target}</span>
                  {p.kind === "domain" && <span className="mt-1 block">{t("web.connectors.domainHint")}</span>}
                </>}>
                <Button size="sm" disabled={busy} aria-label={t("web.connectors.remove", { target })}
                  onClick={() => void change(p.kind, false, p.value)}>{t("web.permissions.revoke")}</Button>
              </SettingRow>
            );
          })}
        </Card>
      </section>
      {!allSearches && <form className="space-y-3" onSubmit={async e => {
        e.preventDefault();
        if (await change(kind, true, value.trim())) setValue("");
      }}>
        <SectionTitle>{t("web.connectors.add")}</SectionTitle>
        {targetKinds.length > 1 && <Select aria-label={t("web.permissions.scope")} value={kind}
          onChange={next => { setKind(next as TargetKind); setError(""); }}>
          {targetKinds.map(scope => <option key={scope} value={scope}>{t(`web.connectors.scope.${scope}`)}</option>)}
        </Select>}
        {kind === "domain" && <p className="text-sm text-ink-3">{t("web.connectors.domainHint")}</p>}
        <div>
          <label htmlFor={inputId} className="mb-1 block text-sm text-ink-2">{t(`web.connectors.input.${kind}`)}</label>
          <TextInput id={inputId} value={value} onChange={e => setValue(e.target.value)} maxLength={8192} disabled={busy}
            autoComplete="off" autoCapitalize="off" spellCheck={false} required />
        </div>
        <Button type="submit" disabled={busy || !value.trim()}>{t("common.add")}</Button>
      </form>}
      {id === "web_fetch" && <WebPolicies />}
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </div>
  );
}
