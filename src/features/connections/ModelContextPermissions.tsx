import { useId, useRef, useState } from "react";
import {
  normalizeModelDisclosure,
  MODEL_DISCLOSURE_CATEGORIES,
  MODEL_DISCLOSURE_POLICIES,
  type DisclosurePolicy,
  type ModelContextPermission,
  type ModelDisclosureCategory,
  type ModelDisclosurePolicy,
} from "@shared/types";
import { Button, Card, SectionTitle, Segmented, SettingRow } from "@/design/ui";
import { apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { useFocusReload } from "@/lib/useFocusReload";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";

/** Open the same controls here so the pending chat or voice session stays on screen. */
export function ModelPermissionShortcut() {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="my-2 min-w-0">
      <button type="button" aria-expanded={open} aria-controls={id}
        className="min-h-10 text-left text-sm font-medium text-accent underline underline-offset-2"
        onClick={() => setOpen(!open)}>{t("disclosure.manageModelPermissions")}</button>
      <div id={id}>{open && <ModelContextPermissions />}</div>
    </div>
  );
}

export function ModelContextPermissions() {
  const t = useT();
  const modelDisclosure = useApp((s) => s.settings.modelDisclosure);
  const [rules, setRules] = useState<ModelContextPermission>(() => normalizeModelDisclosure(modelDisclosure));
  const revision = useRef(0);
  const [busy, setBusy] = useState<string | null>(null);
  const path = "/connections/model-context";

  useFocusReload((isActive) => {
    const request = ++revision.current;
    void attempt(() => apiRequest<ModelContextPermission>("GET", path), t("connections.checkError"))
      .then((result) => {
        if (isActive() && request === revision.current && result) setRules(result);
      });
  }, [modelDisclosure, t]);

  async function change(category: ModelDisclosureCategory | "sensitive" | "reset", policy?: ModelDisclosurePolicy | DisclosurePolicy) {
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

  const hasCustom = MODEL_DISCLOSURE_CATEGORIES.some((cat) => rules[cat] === "allow") || rules.sensitive === "trust";

  return (
    <section>
      <SectionTitle hint={t("disclosure.modelPolicyHint")}>{t("disclosure.modelPermissions")}</SectionTitle>
      <Card className="divide-y divide-line">
        {MODEL_DISCLOSURE_CATEGORIES.map((category) => (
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
