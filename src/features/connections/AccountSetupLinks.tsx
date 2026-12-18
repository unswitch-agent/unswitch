import { CALENDAR_PROVIDER_HELP } from "@shared/calendar-providers";
import { ExternalLink } from "lucide-react";
import { useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";

export const formActions = "flex w-full flex-wrap items-center justify-end gap-2 pb-4 [@media(max-height:25rem)]:pb-2";
export const wrapButton = "h-auto! min-h-10 max-w-full py-2 whitespace-normal!";
export const focusError = (node: HTMLDivElement | null) => node?.focus();

const passwordPages = {
  gmail: "https://myaccount.google.com/apppasswords",
  icloud: CALENDAR_PROVIDER_HELP.icloud,
  fastmail: CALENDAR_PROVIDER_HELP.fastmail,
  yahoo: CALENDAR_PROVIDER_HELP.yahoo,
};
const vendors = { icloud: "Apple", fastmail: "Fastmail", yahoo: "Yahoo" };

export function AppPasswordLink(props: { provider: keyof typeof passwordPages } | { provider: "nextcloud"; endpoint: string }) {
  const t = useT();
  const { provider } = props;
  // Only construct the security page from a validated Nextcloud endpoint on the user's own site.
  const href = safeExternalUrl(props.provider === "nextcloud"
    ? new URL("../../index.php/settings/user/security", props.endpoint).href
    : passwordPages[props.provider]);
  if (!href) return null;
  return (
    <a className="inline-flex min-h-8 items-center gap-1 text-[0.8125rem] text-accent underline underline-offset-2"
      href={href} target="_blank" rel="noreferrer noopener">
      {provider === "gmail" ? t("serverAccount.gmailCreate") : t("serverAccount.createPassword", {
        name: provider === "nextcloud" ? new URL(href).hostname : vendors[provider],
      })}
      <ExternalLink className="size-3.5 shrink-0" aria-hidden />
    </a>
  );
}
