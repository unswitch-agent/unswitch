import { LinkButton, Spinner } from "@/design/ui";
import { useT } from "@/lib/i18n";
import { ExternalLink } from "lucide-react";

interface SignInProgressProps {
  signInUrl: string | null;
  viaDashboard: boolean;
  tabBlocked: boolean;
  onOpened: () => void;
  checkFailed: boolean;
  vendor: string;
}

export function SignInProgress({ signInUrl, viaDashboard, tabBlocked, onOpened, checkFailed, vendor }: SignInProgressProps) {
  const t = useT();
  return (
    <>
      {signInUrl && (tabBlocked ? (
        <LinkButton href={signInUrl} target="_blank" rel="noreferrer noopener" className="mt-5 h-auto! min-h-10 max-w-full py-2 whitespace-normal!" onClick={onOpened}>
          <ExternalLink className="size-4" aria-hidden />
          {viaDashboard ? t("connectDialog.openComposio") : t("models.openSignInPage")}
        </LinkButton>
      ) : (
        <a
          href={signInUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="mt-4 inline-flex min-h-10 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-accent underline decoration-accent-line underline-offset-4 hover:decoration-accent"
        >
          {viaDashboard ? t("connectDialog.openComposio") : t("connectDialog.openAgain")}
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ))}
      <div className="mt-4 flex items-center gap-2 text-[0.8125rem] text-ink-3">
        <Spinner className="size-3.5" />
        {checkFailed ? t("connectDialog.stillWaitingError") : t("connectDialog.waitingConfirm", { vendor: viaDashboard ? "Composio" : vendor })}
      </div>
    </>
  );
}
