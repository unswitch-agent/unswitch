import type { Personality, Project } from "@shared/types";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { Card, Field, SectionTitle, Segmented, SettingRow, TextArea } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { saveProject } from "../shared";

type Override = NonNullable<Project["personality"]>;

function withOverride<K extends keyof Override>(current: Project["personality"], key: K, value: Override[K] | "default"): Project["personality"] {
  const next: Override = { ...current };
  if (value === "default") delete next[key];
  else next[key] = value;
  return Object.keys(next).length ? next : null;
}

const FOUR_UP = "max-sm:grid-flow-row! max-sm:grid-cols-2! sm:w-[26rem]";

export function InstructionsTab({ project }: { project: Project }) {
  const t = useT();
  const [text, setText] = useState(project.instructions);
  const [saved, setSaved] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const flashSaved = () => {
    setSaved(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaved(false), 2200);
  };

  const saveText = async () => {
    if (text === project.instructions) return;
    if (await saveProject(project.id, { instructions: text })) flashSaved();
  };

  const setOverride = async <K extends keyof Override>(key: K, value: Override[K] | "default") => {
    if (await saveProject(project.id, { personality: withOverride(project.personality, key, value) })) flashSaved();
  };

  const verbosity: Personality["verbosity"] | "default" = project.personality?.verbosity ?? "default";
  const tone: Personality["tone"] | "default" = project.personality?.tone ?? "default";

  return (
    <div className="space-y-8">
      <section>
        <Field label={t("projects.instructionsLabel")} htmlFor="project-instructions" hint={t("projects.instructionsHint")}>
          <TextArea
            id="project-instructions"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={saveText}
            maxLength={4000}
            rows={7}
            className="min-h-40"
            placeholder={t("projects.instructionsPlaceholder")}
          />
        </Field>
        <p className="mt-1 flex h-5 items-center gap-1.5 text-[0.8125rem] text-ok" role="status" aria-live="polite">
          {saved && (
            <>
              <Check className="size-3.5" strokeWidth={2.5} aria-hidden />
              {t("common.saved")}
            </>
          )}
        </p>
      </section>

      <section>
        <SectionTitle hint={t("projects.commHint")}>{t("projects.commTitle")}</SectionTitle>
        <Card className="divide-y divide-line">
          <SettingRow stack title={t("personality.length")} description={t("projects.lengthDesc")}>
            <Segmented
              label={t("projects.lengthAria")}
              className={FOUR_UP}
              value={verbosity}
              onChange={(v) => void setOverride("verbosity", v)}
              options={[
                { value: "default", label: t("personality.myDefault") },
                { value: "brief", label: t("personality.length.brief") },
                { value: "balanced", label: t("personality.length.balanced") },
                { value: "detailed", label: t("personality.length.detailed") },
              ]}
            />
          </SettingRow>
          <SettingRow stack title={t("personality.tone")} description={t("projects.toneDesc")}>
            <Segmented
              label={t("projects.toneAria")}
              className={FOUR_UP}
              value={tone}
              onChange={(v) => void setOverride("tone", v)}
              options={[
                { value: "default", label: t("personality.myDefault") },
                { value: "warm", label: t("personality.tone.warm") },
                { value: "neutral", label: t("personality.tone.neutral") },
                { value: "direct", label: t("personality.tone.direct") },
              ]}
            />
          </SettingRow>
        </Card>
        <p className="mt-2.5 text-[0.8125rem] text-ink-3">
          {t("projects.styleNoticePrefix")}
          <Link to="/settings?section=personality" className="font-medium text-accent underline underline-offset-2">
            {t("projects.styleNoticeLink")}
          </Link>
          .
        </p>
      </section>
    </div>
  );
}
