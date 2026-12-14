import type { ReadPolicy } from "@shared/types";
import { Choices } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { consentControlId } from "./consentControls";

type WithoutChat = Exclude<ReadPolicy, "chat">;
type ChoiceProps = {
  label: string;
  disabled: boolean;
} & (
  | { perChat: true; value?: ReadPolicy; onChange: (next: ReadPolicy) => void }
  | { perChat?: false; value?: WithoutChat; onChange: (next: WithoutChat) => void }
);

/** Offer per-chat access only when the reader tracks a revocable grant for that chat. */
export function ReadPolicyChoices(props: ChoiceProps & { compact?: boolean }) {
  const t = useT();
  return (
    <Choices<ReadPolicy>
      compact={props.compact}
      label={props.label}
      disabled={props.disabled || props.value === undefined}
      value={props.value ?? "each"}
      options={[
        { value: "each", label: t("connections.readPolicy.each") },
        ...(props.perChat ? [{ value: "chat" as const, label: t("connections.readPolicy.chat") }] : []),
        { value: "allow", label: t("connections.readPolicy.always") },
      ]}
      onChange={next => {
        if (next === "chat") {
          if (props.perChat) props.onChange(next);
        } else props.onChange(next);
      }}
    />
  );
}

export function PluginReadPermissionsControl(props: ChoiceProps & { hint?: string }) {
  return (
    <div className="space-y-1.5 pt-1" data-consent-control={consentControlId("plugin-read-auto")}>
      <h4 className="text-[0.8125rem] leading-snug font-medium text-ink">{props.label}</h4>
      {props.hint && <p className="text-[0.8125rem] leading-relaxed text-ink-2">{props.hint}</p>}
      <ReadPolicyChoices {...props} compact />
    </div>
  );
}
