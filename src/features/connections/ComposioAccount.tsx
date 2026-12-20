import type { DisclosurePolicy } from "@shared/types";
import { useState } from "react";
import { Button, cn } from "@/design/ui";
import { SignInFlow } from "@/features/models/SignInFlow";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import { CircleAlert, ExternalLink, Plug } from "lucide-react";
import { consentControlId } from "./consentControls";
import { DisclosurePolicyControl } from "./DisclosurePolicyControl";

/**
 * The person's own Composio account, which is how real apps are connected.
 * Signing in happens on Composio's page; no project API key is shipped or pasted.
 */
export function ComposioAccount({ compact }: { compact?: boolean }) {
  const t = useT();
  const connected = useApp((s) => Boolean(s.runtime?.composioConnected));
  const attention = useApp((s) => s.runtime?.composioAttention);
  const composioPolicy: DisclosurePolicy = useApp((s) =>
    s.settings?.composioDisclosure?.policy === "trust" ? "trust" : "ask",
  );
  const [savingPolicy, setSavingPolicy] = useState(false);

  const signOut = async () => {
    const res = await attempt(() => api.composioSignOut());
    if (res) {
      useApp.getState().set({
        runtime: res.runtime,
        connections: res.connections,
        ...(res.settings ? { settings: res.settings } : {}),
        otherAppStatuses: {},
      });
    }
  };

  const changeLookupPolicy = async (next: DisclosurePolicy) => {
    if (savingPolicy || next === composioPolicy) return;
    setSavingPolicy(true);
    try {
      const res = await attempt(() =>
        !connected && next === "ask"
          ? api.revokeComposioDisclosurePolicy("chat")
          : api.setComposioDisclosurePolicy({ policy: next }),
      );
      if (res) {
        useApp.getState().set({ settings: res.settings });
        useApp.getState().toast(t(next === "trust" ? "composio.lookup.toastTrust" : "composio.lookup.toastAsk"), "ok");
      }
    } finally {
      setSavingPolicy(false);
    }
  };

  const revokeRow = !compact && composioPolicy === "trust" ? (
    <div
      className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-line/70 pt-3"
      data-consent-control={consentControlId("composio-disclosure-trust")}
    >
      <div className="min-w-0 flex-1 basis-44">
        <p className="text-sm font-medium text-ink">{t("composio.lookup.title")}</p>
        <p className="text-xs text-ink-3">{t("disclosure.sensitiveTrustedBadge")}</p>
      </div>
      <Button size="sm" disabled={savingPolicy} onClick={() => void changeLookupPolicy("ask")}>
        {t("sensitive.revoke")}
      </Button>
    </div>
  ) : null;

  if (connected && attention) {
    return (
      <div className={cn("rounded-2xl border border-line-strong bg-warn-soft/60", compact ? "p-4" : "p-5")}>
        <div className="flex items-start gap-3">
          <CircleAlert className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
          <div className="min-w-0">
            <p className="font-semibold text-ink">{t("composio.signInAgainTitle")}</p>
            <p className="mt-1 text-[0.8125rem] leading-relaxed text-ink-2">{t("composio.signInAgainBody", { attention })}</p>
          </div>
        </div>
        <div className="mt-4">
          <SignInFlow id="composio" label={t("composio.signInButton")} />
        </div>
        {revokeRow}
      </div>
    );
  }

  if (connected) {
    return (
      <details open={compact} className="rounded-xl border border-line bg-surface px-4 py-3">
        <summary className="cursor-pointer text-sm font-medium text-ink">
          {t("composio.signedInTitle")}
          {!compact && <span className="text-ink-2"> · {t(composioPolicy === "trust" ? "composio.lookup.attendedTrust" : "composio.lookup.attendedAsk")}</span>}
        </summary>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-56">
            {!compact && <p className="mt-0.5 text-[0.8125rem] text-ink-2">{t("composio.signedInBody")}</p>}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <a
              href="https://connect.composio.dev"
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-[0.8125rem] font-semibold text-ink-2 hover:bg-hover hover:text-ink"
            >
              {t("composio.manage")}
              <ExternalLink className="size-3.5" aria-hidden />
            </a>
            <Button size="sm" variant="ghost" onClick={signOut}>
              {t("models.signOut")}
            </Button>
          </div>
        </div>
        {!compact && (
          <div
            className="mt-3 flex flex-col gap-2.5 border-t border-line/70 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            data-consent-control={consentControlId("composio-disclosure-trust")}
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-ink">{t("composio.lookup.title")}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-ink-2">{t("composio.lookup.hint")}</p>
            </div>
            <div className="shrink-0">
              <DisclosurePolicyControl
                label={`Composio · ${t("composio.lookup.title")}`}
                value={composioPolicy}
                disabled={savingPolicy}
                onChange={(policy) => void changeLookupPolicy(policy)}
              />
            </div>
          </div>
        )}
      </details>
    );
  }

  return (
    <div className={cn("rounded-2xl border border-accent-line bg-accent-soft/50", compact ? "p-4" : "p-5")}>
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface text-accent" aria-hidden>
          <Plug className="size-5" />
        </span>
        <div className="min-w-0">
          <p className="font-semibold text-ink">{t("composio.promptTitle")}</p>
          <p className="mt-1 text-[0.8125rem] leading-relaxed text-ink-2">
            {t("composio.promptBody")}
            {!compact && t("composio.promptSuffix")}
          </p>
          <p className="mt-2.5 rounded-xl border border-line bg-surface/80 px-3 py-2 text-[0.8125rem] leading-relaxed text-ink-2">
            {t("composio.subscriptionNote")}
          </p>
        </div>
      </div>
      <div className="mt-4">
        <SignInFlow id="composio" label={t("composio.signInButton")} />
      </div>
      {revokeRow}
    </div>
  );
}
