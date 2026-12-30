import { useT } from "@/lib/i18n";

/** Stands beside every button that downloads a voice whose license has rules for whoever uses it. */
export function VoiceTerms({ href, className }: { href?: string; className?: string }) {
  const t = useT();
  if (!href) return null;
  return (
    <p className={className ?? "text-[0.8125rem] leading-relaxed text-ink-3"}>
      {t("voice.terms")}{" "}
      <a href={href} target="_blank" rel="noreferrer noopener" className="font-semibold text-accent hover:underline">{t("voice.termsLink")}</a>
    </p>
  );
}
