import type { Initiative, Tone, Verbosity } from "@shared/types";
import type { ReactNode } from "react";
import { Card } from "@/design/ui";
import { type MessageKey, useT } from "@/lib/i18n";
import type { PersonalityDials } from "@/lib/personality";

type PointKey = "bg" | "decision" | "reason" | "people" | "open";

const POINT_KEYS: Record<PointKey, { label: MessageKey; text: MessageKey }> = {
  bg: { label: "memory.preview.bg.label", text: "memory.preview.bg.text" },
  decision: { label: "memory.preview.decision.label", text: "memory.preview.decision.text" },
  reason: { label: "memory.preview.reason.label", text: "memory.preview.reason.text" },
  people: { label: "memory.preview.people.label", text: "memory.preview.people.text" },
  open: { label: "memory.preview.open.label", text: "memory.preview.open.text" },
};

const BY_LENGTH: Record<Verbosity, PointKey[]> = {
  brief: ["decision", "open"],
  balanced: ["decision", "reason", "open"],
  detailed: ["bg", "decision", "reason", "people", "open"],
};

const OPENING_KEYS: Record<Tone, Record<Verbosity, MessageKey>> = {
  warm: {
    brief: "memory.preview.open.warm.brief",
    balanced: "memory.preview.open.warm.balanced",
    detailed: "memory.preview.open.warm.detailed",
  },
  neutral: {
    brief: "memory.preview.open.neutral.brief",
    balanced: "memory.preview.open.neutral.balanced",
    detailed: "memory.preview.open.neutral.detailed",
  },
  direct: {
    brief: "memory.preview.open.direct.brief",
    balanced: "memory.preview.open.direct.balanced",
    detailed: "memory.preview.open.direct.detailed",
  },
};

const CLOSING_KEYS: Record<Initiative, Record<Tone, MessageKey>> = {
  "ask-first": {
    warm: "memory.preview.close.askFirst.warm",
    neutral: "memory.preview.close.askFirst.neutral",
    direct: "memory.preview.close.askFirst.direct",
  },
  balanced: {
    warm: "memory.preview.close.balanced.warm",
    neutral: "memory.preview.close.balanced.neutral",
    direct: "memory.preview.close.balanced.direct",
  },
  proactive: {
    warm: "memory.preview.close.proactive.warm",
    neutral: "memory.preview.close.proactive.neutral",
    direct: "memory.preview.close.proactive.direct",
  },
};

export function PersonalityPreview({ dials }: { dials: PersonalityDials }) {
  const t = useT();
  const points = BY_LENGTH[dials.verbosity].map((key) => ({
    key,
    label: t(POINT_KEYS[key].label),
    text: t(POINT_KEYS[key].text),
  }));
  const opening = t(OPENING_KEYS[dials.tone][dials.verbosity]);
  const closing = t(CLOSING_KEYS[dials.initiative][dials.tone]);

  let body: ReactNode;
  if (dials.formatting === "minimal") {
    const split = points.length > 3 ? 2 : points.length;
    const first = points.slice(0, split);
    const rest = points.slice(split);
    body = (
      <>
        <p>
          {opening} {first.map((p) => p.text).join(" ")}
        </p>
        {rest.length > 0 && <p>{rest.map((p) => p.text).join(" ")}</p>}
      </>
    );
  } else if (dials.formatting === "balanced") {
    body = (
      <>
        <p>{opening}</p>
        <ul>
          {points.map((p) => (
            <li key={p.key}>{p.text}</li>
          ))}
        </ul>
      </>
    );
  } else {
    body = (
      <>
        <p>{opening}</p>
        <h3>{t("memory.preview.heading")}</h3>
        <ul>
          {points.map((p) => (
            <li key={p.key}>
              <strong>{p.label}:</strong> {p.text}
            </li>
          ))}
        </ul>
      </>
    );
  }

  return (
    <Card className="p-4 sm:p-5" aria-live="polite">
      <div className="flex justify-end">
        <p className="max-w-[85%] rounded-md bg-tile-accent px-4 py-2.5 text-[0.9375rem] text-white">{t("memory.preview.prompt")}</p>
      </div>
      <div className="prose-u mt-4">
        {body}
        <p>{closing}</p>
      </div>
      <p className="mt-4 border-t border-line pt-3 text-[0.875rem] text-ink-3">{t("memory.preview.disclaimer")}</p>
    </Card>
  );
}
