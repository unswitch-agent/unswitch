import { useId, useRef, useState } from "react";
import {
  normalizeModelDisclosure,
  providerDisclosure,
  MODEL_DISCLOSURE_CATEGORIES,
  MODEL_DISCLOSURE_POLICIES,
  type DisclosurePolicy,
  type ModelContextPermission,
  type ModelDisclosurePolicy,
} from "@shared/types";
import { Button, Card, SectionTitle, Segmented, SettingRow } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";

const PERMISSION_ROWS = [...MODEL_DISCLOSURE_CATEGORIES, "images"] as const;
type PermissionRow = (typeof PERMISSION_ROWS)[number];

/** Open the same controls here so the pending chat or voice session stays on screen. */
export function ModelPermissionShortcut({ provider }: { provider?: string }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="my-2 min-w-0">
      <button type="button" aria-expanded={open} aria-controls={id}
        className="min-h-10 text-left text-sm font-medium text-accent underline underline-offset-2"
        onClick={() => setOpen(!open)}>{t("disclosure.manageModelPermissions")}</button>
      <div id={id}>{open && <ModelContextPermissions destination={provider} />}</div>
    </div>
  );
}

export function ModelContextPermissions({ destination }: { destination?: string }) {
  const t = useT();
  const settings = useApp(s => s.settings);
  const [selected, setSelected] = useState<string>();
  const fallback = settings.defaultModel?.provider ?? settings.modelDisclosureProvider;
  const providers = Array.from(new Set([fallback, settings.modelDisclosureProvider, ...Object.keys(settings.otherModelPermissions ?? {})]
    .filter((id): id is string => !!id && id !== "__unselected__")));
  const provider = destination ?? (selected && providers.includes(selected) ? selected : fallback ?? providers[0]);
  return (
    <div>
      {!destination && providers.length > 1 && (
        <select aria-label={t("disclosure.modelPermissions")} className="mb-2 max-w-full rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm"
          value={provider} onChange={event => setSelected(event.target.value)}>
          {providers.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      )}
      <ProviderPermissions key={provider} provider={provider} />
    </div>
  );
}

function ProviderPermissions({ provider }: { provider?: string }) {
  const t = useT();
  const modelDisclosure = useApp(s => providerDisclosure(s.settings, provider));
  const [rules, setRules] = useState<ModelContextPermission>(() => normalizeModelDisclosure(modelDisclosure));
  const revision = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const scoped = provider && provider !== "__unselected__";
  const path = "/connections/model-context" + (scoped ? "?provider=" + encodeURIComponent(provider) : "");

  useFocusReload((isActive) => {
    const request = ++revision.current;
    void attempt(() => apiRequest<ModelContextPermission>("GET", path), t("connections.checkError"))
      .then((result) => {
        if (isActive() && request === revision.current && result) setRules(result);
      });
  }, [modelDisclosure, provider, t]);

  async function change(category: PermissionRow | "sensitive" | "reset", policy?: ModelDisclosurePolicy | DisclosurePolicy) {
    ++revision.current;
    setBusy(category);
    try {
      const result = await attempt(
        () => category === "reset"
          ? apiRequest<ModelContextPermission>("DELETE", path)
          : apiRequest<ModelContextPermission>("PUT", path, { category, policy }),
        t(category === "reset" ? "disclosure.resetFailed" : "connections.checkError"),
      );
      ++revision.current;
      if (result) setRules(result);
    } finally {
      setBusy(null);
    }
  }

  const hasCustom = PERMISSION_ROWS.some((cat) => rules[cat] === "allow") || rules.sensitive === "trust";

  return (
    <section>
      <SectionTitle hint={t("disclosure.modelPolicyHint")}>{t("disclosure.modelPermissions")}{scoped && <> · <bdi className="[overflow-wrap:anywhere]">{provider}</bdi></>}</SectionTitle>
      <Card className="divide-y divide-line">
        {PERMISSION_ROWS.map((category) => (
          <SettingRow
            key={category}
            title={t(`disclosure.category.${category}`)}
            description={t(`disclosure.category.${category}Desc`)}
          >
            <Segmented<ModelDisclosurePolicy>
              label={`${t("disclosure.modelPermissions")} · ${t(`disclosure.category.${category}`)}`}
              value={rules[category]}
              disabled={busy !== null}
              onChange={(policy) => {
                if (busy === null && policy !== rules[category]) void change(category, policy);
              }}
              options={MODEL_DISCLOSURE_POLICIES.map((value) => ({
                value,
                label: t(`disclosure.policy.${value}`),
              }))}
            />
          </SettingRow>
        ))}
        <SettingRow
          title={t("disclosure.sensitiveCheck")}
          description={t("disclosure.sensitiveModelDesc")}
        >
          <DisclosurePolicyControl
            label={`${t("disclosure.modelPermissions")} · ${t("disclosure.sensitiveCheck")}`}
            value={rules.sensitive ?? "ask"}
            disabled={busy !== null}
            onChange={(policy) => void change("sensitive", policy)}
          />
        </SettingRow>
        {hasCustom && (
          <div className="flex justify-end px-4 py-2">
            <Button size="sm" variant="ghost" loading={busy === "reset"} disabled={busy !== null} onClick={() => void change("reset")}>
              {t("disclosure.resetAll")}
            </Button>
          </div>
        )}
      </Card>
    </section>
  );
}
