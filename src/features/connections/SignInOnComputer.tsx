import { Notice } from "@/design/ui";
import { useT } from "@/lib/i18n";

/** Shown on a paired phone in place of a sign-in button. The provider returns to an address on the computer itself. */
export function SignInOnComputer({ name }: { name: string }) {
  const t = useT();
  return <Notice>{t("connections.signInOnComputer", { name })}</Notice>;
}
