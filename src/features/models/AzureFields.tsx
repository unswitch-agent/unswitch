import { azureResource, type AzureAccount, type AzureSetup, isAzureDeployment } from "@shared/azure";
import { useId, useState } from "react";
import { Field, TextInput } from "@/design/ui";
import { useT } from "@/lib/i18n";

/** What was typed. The address stays undefined until it is changed, so a saved one is shown. */
export interface AzureDraft {
  address?: string;
  deployment: string;
}

/** What to send with the connection test, or undefined while something typed is not usable. */
export function azureSetup(draft: AzureDraft, saved: AzureAccount | undefined, modelId: string, newKey: boolean): AzureSetup | undefined {
  const deployment = draft.deployment.trim() || (saved?.deployments[modelId] ?? modelId);
  if (!isAzureDeployment(deployment)) return undefined;
  if (!newKey) return { deployment };
  const resource = azureResource(draft.address ?? saved?.resource ?? "");
  return resource ? { resource, deployment } : undefined;
}

export function AzureAddressField({ draft, saved, onChange }: { draft: AzureDraft; saved?: AzureAccount; onChange: (draft: AzureDraft) => void }) {
  const t = useT();
  const id = useId();
  const [left, setLeft] = useState(false);
  const address = draft.address ?? saved?.resource ?? "";
  const wrong = left && address.trim() !== "" && !azureResource(address);
  return (
    <Field label={t("models.azure.address")} htmlFor={id} hint={t("models.azure.addressHelp")} error={wrong ? t("models.azure.addressError") : undefined}>
      <TextInput
        id={id}
        value={address}
        onChange={(e) => onChange({ ...draft, address: e.target.value })}
        onFocus={() => setLeft(false)}
        onBlur={() => setLeft(true)}
        placeholder="https://my-resource.openai.azure.com"
        inputMode="url"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={wrong || undefined}
        aria-describedby={`${id}-desc`}
      />
    </Field>
  );
}

export function AzureDeploymentField({ draft, saved, modelId, onChange, onEnter }: {
  draft: AzureDraft; saved?: AzureAccount; modelId: string; onChange: (draft: AzureDraft) => void; onEnter: () => void;
}) {
  const t = useT();
  const id = useId();
  const usual = saved?.deployments[modelId] ?? modelId;
  const typed = draft.deployment.trim();
  const wrong = typed !== "" && !isAzureDeployment(typed);
  return (
    <Field label={t("models.azure.deployment")} htmlFor={id} hint={t("models.azure.deploymentHelp", { name: usual })} error={wrong ? t("models.azure.deploymentError") : undefined}>
      <TextInput
        id={id}
        value={draft.deployment}
        onChange={(e) => onChange({ ...draft, deployment: e.target.value })}
        onKeyDown={(e) => e.key === "Enter" && onEnter()}
        placeholder={usual}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-invalid={wrong || undefined}
        aria-describedby={`${id}-desc`}
      />
    </Field>
  );
}
