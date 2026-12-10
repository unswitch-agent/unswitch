import type { Formatting, Initiative, Personality, Tone, Verbosity } from "@shared/types";
import { Check, Info } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router";
import { Card, cn, Field, Notice, SectionTitle, Segmented, TextArea } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { matchPersonalityPreset, PERSONALITY_PRESETS, type PersonalityDials } from "@/lib/personality";
import { useApp } from "@/lib/store";
import { PersonalityPreview } from "./PersonalityPreview";
import { Section } from "./SectionFrame";

const DIAL = "w-full [&>button]:h-10 [&>button]:px-1 sm:[&>button]:px-3";

function Dial({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-[0.9375rem] font-medium text-ink">{title}</p>
      <p className="mt-0.5 mb-2.5 text-[0.8125rem] text-ink-3">{hint}</p>
      {children}
    </div>
  );
}

export function PersonalitySection() {
  const t = useT();
  const personality = useApp((s) => s.personality);
  const [instructions, setInstructions] = useState(personality.instructions);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [saved]);

  const save = (next: Personality) => void useApp.getState().savePersonality(next);

  const choosePreset = (id: string) => {
    const preset = PERSONALITY_PRESETS.find((p) => p.id === id);
    if (preset) save({ ...personality, ...preset.dials, preset: preset.id });
  };

  const setDial = (patch: Partial<PersonalityDials>) => {
    const next: Personality = { ...personality, ...patch };
    save({ ...next, preset: matchPersonalityPreset(next) });
  };

  const saveInstructions = async () => {
    if (instructions === personality.instructions) return;
    const ok = await useApp.getState().savePersonality({ ...personality, instructions });
    if (ok) setSaved(true);
  };

  return (
    <Section title={t("settings.nav.personality")} description={t("settings.personality.desc")}>
      <section aria-labelledby="preset-heading">
        <SectionTitle hint={t("memory.personality.styleHint")}>
          <span id="preset-heading">{t("memory.personality.styleTitle")}</span>
        </SectionTitle>
        <RadioGroup.Root
          value={personality.preset}
          onValueChange={choosePreset}
          aria-labelledby="preset-heading"
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9.5rem),1fr))] gap-3"
        >
          {PERSONALITY_PRESETS.map((p) => (
            <RadioGroup.Item
              key={p.id}
              value={p.id}
              className="group flex min-h-24 flex-col items-start rounded-2xl border border-line bg-surface p-4 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent data-[state=checked]:bg-accent-soft"
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="text-[0.9375rem] font-semibold text-ink">{t(p.nameKey)}</span>
                <span
                  aria-hidden
                  className="grid size-5 shrink-0 place-items-center rounded-full border border-line-strong text-transparent group-data-[state=checked]:border-accent group-data-[state=checked]:bg-accent group-data-[state=checked]:text-accent-ink"
                >
                  <Check className="size-3" strokeWidth={3} />
                </span>
              </span>
              <span className="mt-1.5 text-[0.8125rem] leading-snug text-ink-3 group-data-[state=checked]:text-ink-2">{t(p.blurbKey)}</span>
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
        {personality.preset === "custom" && <p className="mt-2.5 text-[0.8125rem] text-ink-3">{t("memory.personality.customNote")}</p>}
      </section>

      <section aria-label={t("memory.personality.fineTuneAria")}>
        <Card className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-x-8 gap-y-6 p-4 sm:p-5">
          <Dial title={t("personality.tone")} hint={t("personality.toneHint")}>
            <Segmented<Tone>
              label={t("personality.tone")}
              className={DIAL}
              value={personality.tone}
              onChange={(tone) => setDial({ tone })}
              options={[
                { value: "warm", label: t("personality.tone.warm") },
                { value: "neutral", label: t("personality.tone.neutral") },
                { value: "direct", label: t("personality.tone.direct") },
              ]}
            />
          </Dial>
          <Dial title={t("personality.length")} hint={t("personality.lengthHint")}>
            <Segmented<Verbosity>
              label={t("personality.length")}
              className={DIAL}
              value={personality.verbosity}
              onChange={(verbosity) => setDial({ verbosity })}
              options={[
                { value: "brief", label: t("personality.length.brief") },
                { value: "balanced", label: t("personality.length.balanced") },
                { value: "detailed", label: t("personality.length.detailed") },
              ]}
            />
          </Dial>
          <Dial title={t("personality.formatting")} hint={t("personality.formattingHint")}>
            <Segmented<Formatting>
              label={t("personality.formatting")}
              className={DIAL}
              value={personality.formatting}
              onChange={(formatting) => setDial({ formatting })}
              options={[
                { value: "minimal", label: t("personality.formatting.minimal") },
                { value: "balanced", label: t("personality.formatting.balanced") },
                { value: "structured", label: t("personality.formatting.structured") },
              ]}
            />
          </Dial>
          <Dial title={t("personality.initiative")} hint={t("personality.initiativeHint")}>
            <Segmented<Initiative>
              label={t("personality.initiative")}
              className={DIAL}
              value={personality.initiative}
              onChange={(initiative) => setDial({ initiative })}
              options={[
                { value: "ask-first", label: t("personality.initiative.askFirst") },
                { value: "balanced", label: t("personality.initiative.balanced") },
                { value: "proactive", label: t("personality.initiative.proactive") },
              ]}
            />
          </Dial>
        </Card>
      </section>

      <section aria-label={t("memory.personality.previewTitle")}>
        <SectionTitle hint={t("memory.personality.previewHint")}>{t("memory.personality.previewTitle")}</SectionTitle>
        <PersonalityPreview dials={personality} />
      </section>

      <section aria-label={t("memory.personality.instructionsTitle")}>
        <Card className="p-4 sm:p-5">
          <Field
            label={
              <span className="flex items-center justify-between gap-3">
                {t("memory.personality.instructionsTitle")}
                <span role="status" className={cn("inline-flex items-center gap-1 text-[0.8125rem] font-normal text-ink-3 transition-opacity", saved ? "opacity-100" : "opacity-0")}>
                  <Check className="size-3.5" aria-hidden />
                  {saved ? t("common.saved") : ""}
                </span>
              </span>
            }
            htmlFor="own-instructions"
            hint={t("memory.personality.instructionsHint")}
          >
            <TextArea
              id="own-instructions"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              onBlur={() => void saveInstructions()}
              rows={5}
              maxLength={4000}
              placeholder={t("memory.personality.instructionsPlaceholder")}
            />
          </Field>
        </Card>
      </section>

      <Notice icon={<Info className="size-4" aria-hidden />}>
        {t("memory.personality.noticePrefix")}
        <Link to="/projects" className="font-medium text-ink underline decoration-line-strong underline-offset-2">
          {t("memory.personality.noticeLink")}
        </Link>
        .
      </Notice>
    </Section>
  );
}
