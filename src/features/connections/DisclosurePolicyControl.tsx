import { DISCLOSURE_POLICIES, type DisclosurePolicy } from "@shared/types";
import { Choices, Segmented } from "@/design/ui";
import { useT } from "@/lib/i18n";

export interface DisclosurePolicyControlProps {
  label: string;
  value: DisclosurePolicy;
  onChange: (policy: DisclosurePolicy) => void;
  disabled?: boolean;
  variant?: "segmented" | "choices";
}

/** Shared Sensitive data check control used across Connections, Web, Model, Custom MCP, and Podcast settings. */
export function DisclosurePolicyControl(props: DisclosurePolicyControlProps) {
  return <div data-hands="" className="contents"><PolicyChoice {...props} /></div>;
}

function PolicyChoice({
  label,
  value,
  onChange,
  disabled,
  variant = "segmented",
}: DisclosurePolicyControlProps) {
  const t = useT();
  const handleChange = (next: DisclosurePolicy) => {
    if (!disabled && next !== value) onChange(next);
  };

  if (variant === "choices") {
    return (
      <Choices<DisclosurePolicy>
        label={label}
        value={value}
        disabled={disabled}
        onChange={handleChange}
        options={DISCLOSURE_POLICIES.map((policy) => ({
          value: policy,
          label: t(`disclosure.sensitive.${policy}`),
          hint: t(`disclosure.sensitive.${policy}Hint`),
        }))}
      />
    );
  }

  return (
    <Segmented<DisclosurePolicy>
      label={label}
      value={value}
      disabled={disabled}
      onChange={handleChange}
      options={DISCLOSURE_POLICIES.map((policy) => ({
        value: policy,
        label: t(`disclosure.sensitive.${policy}`),
      }))}
    />
  );
}
