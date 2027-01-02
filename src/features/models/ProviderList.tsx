import { isOwnServer } from "@shared/own-server-ids";
import type { ProviderInfo, ProviderRoute, ProviderStatus } from "@shared/types";
import { ChevronRight } from "lucide-react";
import { ProviderMark } from "@/design/icons";
import { StatusPill } from "@/design/ui";
import { type MessageKey, t, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";

const TITLE: Record<string, string> = { anthropic: "Claude API", "claude-code": "Claude", google: "Gemini" };
const SUBTITLE_KEY: Record<string, MessageKey> = {
  "claude-code": "models.sub.claudeCode",
  anthropic: "models.sub.anthropic",
  openai: "models.sub.openai",
  google: "models.sub.google",
  mistral: "models.sub.mistral",
  azure: "models.sub.azure",
  openrouter: "models.sub.openrouter",
  trustedrouter: "models.sub.trustedrouter",
  local: "models.sub.local",
};

export const providerTitle = (p: ProviderInfo) => TITLE[p.id] ?? p.name;

function localizedProvider(p: ProviderInfo): ProviderInfo {
  if (isOwnServer(p.id)) {
    return {
      ...p,
      // A connected one goes by its address, so several can be told apart.
      name: p.server ? p.name : t("models.server.name"),
      product: t(p.server ? "models.server.name" : "models.server.routeLabel"),
      tagline: t("models.sub.ownServer"),
      routes: p.routes.map(r => ({ ...r, label: t("models.server.routeLabel"), detail: t("models.server.route") })),
      privacyNote: t("models.server.privacy"),
    };
  }
  const id = p.id === "mistral" || p.id === "azure" || p.id === "trustedrouter" ? p.id : undefined;
  if (!id) return p;
  return {
    ...p,
    tagline: t(`models.sub.${id}`),
    routes: p.routes.map(r => r.kind === "api-key"
      ? { ...r, label: t("models.methodApiKey"), detail: t(`models.${id}.route`) }
      : r),
    keyHelp: t(`models.${id}.keyHelp`),
    billingNote: t(`models.${id}.billing`),
    ...(id === "azure" ? { privacyNote: t("models.azure.privacy"), privacyUrlLabel: t("models.azure.privacyLink"), keyUrlLabel: t("models.azure.open") } : {}),
    ...(id === "trustedrouter" ? { privacyNote: t("models.trustedrouter.privacy"), privacyUrlLabel: t("models.trustedrouter.privacyLink"), keyUrlLabel: t("models.trustedrouter.open") } : {}),
  };
}

export interface ProviderGroup {
  id: string;
  iconId: string;
  title: string;
  product: string;
  subtitleKey?: MessageKey;
  tagline: string;
  taglineKey?: MessageKey;
  billingNote?: string;
  billingNoteKey?: MessageKey;
  privacyNote?: string;
  privacyUrl?: string;
  privacyUrlLabel?: string;
  recommended?: boolean;
  localOnly?: boolean;
  status: ProviderStatus;
  attention?: string;
  routes: ProviderRoute[];
  members: ProviderInfo[];
  /** Distinct backend providers when subscription and API key run on separate engines (Claude). */
  subscriptionProvider?: ProviderInfo;
  apiProvider?: ProviderInfo;
}

/**
 * Groups Claude subscription (`claude-code`) and Claude API key (`anthropic`) into one
 * unified Claude entry so every provider has a single card where you pick Subscription vs API key.
 */
export function groupProviders(providers: ProviderInfo[]): ProviderGroup[] {
  const claudeCode = providers.find((p) => p.id === "claude-code");
  const anthropic = providers.find((p) => p.id === "anthropic");
  const mergeClaude = Boolean(claudeCode && anthropic);
  let emittedClaude = false;

  const groups: ProviderGroup[] = [];
  for (const provider of providers) {
    const p = localizedProvider(provider);
    if (mergeClaude && (p.id === "claude-code" || p.id === "anthropic")) {
      if (emittedClaude) continue;
      emittedClaude = true;
      const ready = claudeCode!.status === "ready" || anthropic!.status === "ready";
      groups.push({
        id: "claude",
        iconId: "claude",
        title: "Claude",
        product: "Anthropic",
        subtitleKey: "models.sub.claude",
        tagline: claudeCode!.tagline,
        taglineKey: "models.tagline.claude",
        billingNote: anthropic!.billingNote,
        billingNoteKey: "models.billing.claude",
        status: ready ? "ready" : "needs-setup",
        attention: ready ? undefined : (claudeCode!.attention ?? anthropic!.attention),
        routes: [...claudeCode!.routes, ...anthropic!.routes],
        members: [claudeCode!, anthropic!],
        subscriptionProvider: claudeCode!,
        apiProvider: anthropic!,
      });
      continue;
    }

    groups.push({
      id: p.id,
      iconId: p.id,
      title: providerTitle(p),
      product: p.product,
      subtitleKey: SUBTITLE_KEY[p.id],
      tagline: p.tagline,
      billingNote: p.billingNote,
      privacyNote: p.privacyNote,
      privacyUrl: p.privacyUrl,
      privacyUrlLabel: p.privacyUrlLabel,
      recommended: p.recommended,
      localOnly: p.localOnly,
      status: p.status,
      attention: p.attention,
      routes: p.routes,
      members: [p],
    });
  }
  return groups;
}

export function findProviderGroup(providers: ProviderInfo[], id: string): ProviderGroup | undefined {
  return groupProviders(providers).find((g) => g.id === id || g.members.some((m) => m.id === id));
}

export function ProviderList({ onPick }: { onPick: (id: string) => void }) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const groups = groupProviders(providers);

  return (
    <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
      {groups.map((g) => (
        <li key={g.id}>
          <button
            type="button"
            onClick={() => onPick(g.id)}
            className="group flex w-full items-center gap-3.5 rounded-2xl bg-surface p-3.5 text-left transition-colors hover:bg-bg"
          >
            <ProviderMark id={g.iconId} />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-ink">{g.title}</span>
                {g.recommended && (
                  <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[0.75rem] font-semibold text-accent">
                    {t("common.recommended")}
                  </span>
                )}
              </span>
              <span className="block text-[0.875rem] text-ink-3">{g.subtitleKey ? t(g.subtitleKey) : g.tagline}</span>
            </span>
            {g.status === "ready" ? (
              <StatusPill tone="ok">{t("models.connected")}</StatusPill>
            ) : g.attention ? (
              <StatusPill tone="warn">{t("models.signInAgain")}</StatusPill>
            ) : (
              <ChevronRight className="size-4.5 shrink-0 text-ink-3 transition-transform group-hover:translate-x-0.5" aria-hidden />
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
