import { isOwnServer } from "@shared/own-server-ids";
import type { ModelInfo, VerifyResult } from "@shared/types";
import { ArrowLeft, CircleAlert, CircleCheck, ExternalLink, KeyRound, LogIn, Search, ShieldCheck, TriangleAlert, X } from "lucide-react";
import { RadioGroup } from "radix-ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ProviderMark } from "@/design/icons";
import { Button, cn, Field, IconButton, Notice, RadioCard, SecretInput, Segmented, Spinner, StatusPill, TextInput } from "@/design/ui";
import { AzureAddressField, AzureDeploymentField, type AzureDraft, azureSetup } from "./AzureFields";
import { filterCatalogModels, mergeProviderModels } from "./modelCatalog";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { attempt, useApp } from "@/lib/store";
import { findProviderGroup, type ProviderGroup } from "./ProviderList";
import { LocalModelSetup } from "./LocalModelSetup";
import { OwnServerSetup } from "./OwnServerSetup";
import { SignInFlow } from "./SignInFlow";

type Phase = { name: "idle" } | { name: "verifying" } | { name: "failed"; result: VerifyResult } | { name: "ready"; model: ModelInfo };
type AuthMethod = "sign-in" | "key";

function defaultMethod(group: ProviderGroup | undefined, requestedId: string): AuthMethod {
  if (!group) return "sign-in";
  if (group.subscriptionProvider && group.apiProvider) {
    if (requestedId === group.apiProvider.id) return "key";
    if (requestedId === group.subscriptionProvider.id) return "sign-in";
    if (group.apiProvider.status === "ready" && group.subscriptionProvider.status !== "ready") return "key";
    return "sign-in";
  }
  return "sign-in";
}

export function ProviderSetup({ providerId, onBack, onDone }: { providerId: string; onBack?: () => void; onDone: (model: ModelInfo) => void }) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const openrouterFreeModelsLoading = useApp((s) => s.openrouterFreeModelsLoading);
  const group = findProviderGroup(providers, providerId);
  const [method, setMethod] = useState<AuthMethod>(() => defaultMethod(group, providerId));
  const [key, setKey] = useState("");
  const [azureDraft, setAzureDraft] = useState<AzureDraft>({ deployment: "" });
  const [replace, setReplace] = useState(false);
  const [modelId, setModelId] = useState("");
  const [allModels, setAllModels] = useState<ModelInfo[] | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [loadingAll, setLoadingAll] = useState(false);
  const [phase, setPhase] = useState<Phase>({ name: "idle" });
  const [showDetail, setShowDetail] = useState(false);
  const keyId = useId();
  /** Goes up when the person leaves this provider or way of signing in. Answers asked for before then change nothing here. */
  const visit = useRef(0);
  const finishing = useRef<number | undefined>(undefined);
  const leave = useCallback(() => {
    visit.current++;
    window.clearTimeout(finishing.current);
  }, []);

  useEffect(() => {
    setKey("");
    setAzureDraft({ deployment: "" });
    setReplace(false);
    setAllModels(null);
    setModelQuery("");
    setLoadingAll(false);
    setPhase({ name: "idle" });
    setShowDetail(false);
    setModelId("");
    const currentGroup = findProviderGroup(useApp.getState().providers, providerId);
    setMethod(defaultMethod(currentGroup, providerId));
    if (currentGroup?.id === "openrouter" || providerId === "openrouter") {
      void useApp.getState().loadOpenRouterFreeModels();
    }
    return leave;
  }, [providerId, leave]);

  if (!group) return null;

  const isSplitProvider = Boolean(group.subscriptionProvider && group.apiProvider);
  const provider = isSplitProvider ? (method === "key" ? group.apiProvider! : group.subscriptionProvider!) : group.members[0];
  if (!provider) return null;

  const selectMethod = (next: AuthMethod) => {
    if (next === method) return;
    leave();
    setMethod(next);
    setReplace(false);
    setModelId("");
    setAllModels(null);
    setModelQuery("");
    setLoadingAll(false);
    setPhase({ name: "idle" });
    setShowDetail(false);
  };

  const viaApp = provider.id === "claude-code";
  const canSignIn = Boolean(provider.signInLabel) && provider.routes.some((r) => (r.kind === "sign-in" || r.kind === "claude-code") && r.available);
  const canUseKey = provider.routes.some((r) => r.kind === "api-key" && r.available);
  const connected = provider.status === "ready" && !replace;
  const useKey = !connected && canUseKey && (isSplitProvider ? method === "key" : !canSignIn || method === "key");
  const useSignIn = !connected && canSignIn && !useKey;
  const showMethodSwitch = isSplitProvider || (!connected && canSignIn && canUseKey);
  const isSubscriptionProvider = group.id === "claude" || group.id === "openai";
  const isOpenRouter = provider.id === "openrouter";
  const regularModels = isOpenRouter ? provider.models.filter((m) => !m.free) : provider.models;
  const liveFreeModels = isOpenRouter
    ? mergeProviderModels(openrouterFreeModels, (allModels ?? []).filter((m) => m.free)).slice(0, 3)
    : [];
  const choices = allModels
    ? mergeProviderModels(allModels.filter((m) => !m.free), liveFreeModels)
    : mergeProviderModels(regularModels, liveFreeModels);
  const filteredRegularChoices = allModels
    ? filterCatalogModels(allModels.filter((m) => !m.free), modelQuery, provider.name)
    : regularModels;
  const filteredFreeChoices = allModels
    ? filterCatalogModels(liveFreeModels, modelQuery, provider.name)
    : liveFreeModels;
  const selectedId = modelId || provider.models.find((m) => m.recommended)?.id || provider.models[0]?.id || "";
  const chosen = choices.find((m) => m.id === selectedId) ?? provider.models[0];
  const isAzure = provider.id === "azure";
  const azure = isAzure ? azureSetup(azureDraft, provider.azure, chosen?.id ?? "", useKey) : undefined;
  const canVerify = Boolean(chosen) && (connected || (useKey && key.trim().length > 8)) && (!isAzure || Boolean(azure)) && phase.name !== "verifying";
  const changeAzure = (draft: AzureDraft) => {
    setAzureDraft(draft);
    if (phase.name === "failed") setPhase({ name: "idle" });
  };
  const chooseModel = (id: string) => {
    setModelId(id);
    // A deployment name belongs to one model.
    setAzureDraft((draft) => ({ ...draft, deployment: "" }));
  };

  const renderFreeModelsSection = (items: ModelInfo[], showLoading: boolean, showSlug: boolean) => {
    if (!isOpenRouter || (items.length === 0 && !showLoading)) return null;
    return (
      <div className="mt-2 space-y-2 border-t border-line pt-3">
        <p className="text-xs font-semibold text-ink-2">{t("models.freeSectionTitle")}</p>
        <div className="flex items-start gap-2 rounded-xl border border-warn/30 bg-warn-soft px-3 py-2 text-xs leading-relaxed text-ink-2">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
          <p className="min-w-0 flex-1">{t("models.freeDisclaimer")}</p>
        </div>
        {showLoading && items.length === 0 ? (
          <p className="flex items-center gap-2 px-1 py-1 text-xs text-ink-3" role="status">
            <Spinner className="size-3.5 text-ink-3" />
            {t("models.freeLoading")}
          </p>
        ) : (
          items.map((m) => (
            <RadioCard
              key={m.id}
              value={m.id}
              title={m.name}
              badge={
                <span className="rounded-md bg-sunken px-2 py-0.5 text-xs font-semibold text-ink-2 group-data-[state=checked]:bg-surface">
                  {t("models.freeBadge")}
                </span>
              }
              description={showSlug && m.id !== m.name ? `${m.id}${m.note ? ` · ${m.note}` : ""}` : m.note}
            />
          ))
        )}
      </div>
    );
  };

  const verify = async () => {
    if (!chosen) return;
    const here = visit.current;
    setPhase({ name: "verifying" });
    setShowDetail(false);
    try {
      const { result, providers: nextProviders } = await api.verify(provider.id, { key: useKey ? key.trim() : undefined, modelId: chosen.id, ...(azure ? { azure } : {}) });
      useApp.getState().setProviders(nextProviders, result.ok && allModels ? { [provider.id]: allModels } : undefined);
      if (here !== visit.current) return;
      if (result.ok && result.model) {
        setKey("");
        setAzureDraft({ deployment: "" });
        setReplace(false);
        setPhase({ name: "ready", model: result.model });
        finishing.current = window.setTimeout(() => onDone(result.model!), 650);
      } else {
        setPhase({ name: "failed", result });
      }
    } catch (err) {
      if (here !== visit.current) return;
      setPhase({
        name: "failed",
        result: { ok: false, problem: t("models.runtimeNoAnswer"), hint: err instanceof Error ? err.message : t("models.tryAgainMoment") },
      });
    }
  };

  const loadAll = async () => {
    const here = visit.current;
    setLoadingAll(true);
    try {
      const loaded = await api.providerModels(provider.id);
      if (here === visit.current) setAllModels(mergeProviderModels(provider.models, loaded));
    } catch {
      if (here === visit.current) useApp.getState().toast(t("models.allModelsError"), "bad");
    } finally {
      if (here === visit.current) setLoadingAll(false);
    }
  };

  const forget = async () => {
    const here = visit.current;
    const res = await attempt(() => api.removeKey(provider.id));
    if (res) {
      useApp.getState().setProviders(res.providers);
      useApp.getState().set({ settings: res.settings });
    }
    if (here === visit.current) setReplace(true);
  };

  const connectedText =
    provider.auth === "sign-in"
      ? t("models.signedInTo", { name: provider.name })
      : provider.auth === "claude-code"
        ? t("models.signedInClaudeCode")
        : provider.keyHint
          ? t(provider.azure ? "models.azure.usingSavedKey" : "models.usingSavedKey", {
              hint: provider.keyHint.replace(/•/g, ""),
              resource: provider.azure?.resource ?? "",
            })
          : t("models.methodApiKey");

  const billingNote = group.billingNoteKey ? t(group.billingNoteKey) : provider.billingNote;

  return (
    <div>
      <div className="flex items-center gap-3">
        {onBack && (
          <IconButton label={t("models.backToProviders")} onClick={onBack} className="-ml-2">
            <ArrowLeft className="size-5" />
          </IconButton>
        )}
        <ProviderMark id={group.iconId} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold text-ink">{group.title}</p>
            {group.recommended && (
              <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[0.75rem] font-semibold text-accent">
                {t("common.recommended")}
              </span>
            )}
          </div>
          <p className="text-[0.875rem] text-ink-3">{group.taglineKey ? t(group.taglineKey) : group.tagline}</p>
        </div>
      </div>

      <section className="mt-5" aria-label={t("models.waysToConnect")}>
        <ul className="divide-y divide-line rounded-2xl bg-surface">
          {group.routes.map((r) => (
            <li key={`${r.kind}-${r.label}`} className="flex items-start gap-3 px-4 py-3">
              <span className={cn("mt-0.5 shrink-0", r.available ? "text-ink-2" : "text-ink-3")}>
                {r.kind === "sign-in" || r.kind === "claude-code" ? <LogIn className="size-4" /> : <KeyRound className="size-4" />}
              </span>
              <div className="min-w-0 flex-1">
                <p className={cn("text-sm font-semibold", r.available ? "text-ink" : "text-ink-2")}>{r.label}</p>
                <p className="mt-0.5 text-[0.875rem] leading-relaxed text-ink-3">{r.detail}</p>
              </div>
              <StatusPill tone={r.available ? "ok" : "neutral"} dot={false} className="mt-0.5">
                {r.available ? t("common.available") : t("common.notYet")}
              </StatusPill>
            </li>
          ))}
        </ul>
      </section>

      {(provider.id === "openrouter" || group.id === "local" || group.privacyNote) && (
        <Notice
          className="mt-4"
          icon={<ShieldCheck className="size-4" aria-hidden />}
          title={group.id === "local" ? t("models.privacy.localTitle") : t(isAzure ? "models.azure.privacyTitle" : isOwnServer(provider.id) ? "models.server.privacyTitle" : "models.privacy.openrouterTitle")}
        >
          <p>{provider.id === "openrouter" ? t("models.privacy.openrouter") : group.id === "local" ? t("models.privacy.local") : group.privacyNote}</p>
          {(() => {
            const safePrivacyUrl = safeExternalUrl(group.privacyUrl ?? provider.privacyUrl);
            if (!safePrivacyUrl) return null;
            return (
              <a
                href={safePrivacyUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1.5 text-[0.875rem] font-semibold text-accent underline underline-offset-2 hover:text-ink"
              >
                {provider.id === "openrouter" ? t("models.privacy.openrouterDocs") : (group.privacyUrlLabel ?? safePrivacyUrl)}
                <ExternalLink className="size-3.5 shrink-0" aria-hidden />
              </a>
            );
          })()}
        </Notice>
      )}

      {group.id === "local" ? (
        <LocalModelSetup onDone={onDone} />
      ) : isOwnServer(provider.id) ? (
        <OwnServerSetup key={provider.id} provider={provider} onDone={onDone} />
      ) : (
        <>
          {showMethodSwitch && (
        <div className="mt-5">
          <Segmented
            label={t("models.howToConnect")}
            value={method}
            onChange={selectMethod}
            options={[
              { value: "sign-in", label: isSubscriptionProvider ? t("models.methodSubscription") : t("models.signIn") },
              { value: "key", label: t("models.methodApiKey") },
            ]}
          />
        </div>
      )}

      {viaApp && (
        <Notice className="mt-4" title={t("models.subscriptionBoundaryTitle")}>
          {t("models.subscriptionBoundaryBody")}
        </Notice>
      )}

      {viaApp && provider.installed === false && (
        <Notice className="mt-4" tone="warn" icon={<CircleAlert className="size-4" />} title={t("models.claudeNotFoundTitle")}>
          <p>{t("models.claudeNotFoundBody")}</p>
          <Button
            size="sm"
            className="mt-2.5"
            onClick={async () => {
              const nextProviders = await attempt(() => api.providers());
              if (nextProviders) useApp.getState().setProviders(nextProviders);
            }}
          >
            {t("common.checkAgain")}
          </Button>
        </Notice>
      )}

      {!(viaApp && provider.installed === false) && (
        <div className="mt-5 space-y-5">
          {provider.attention && !connected && (
            <Notice tone="warn" icon={<CircleAlert className="size-4" />} title={t("models.signInExpiredTitle")}>
              {provider.attention} {t("models.signInExpiredSuffix")}
            </Notice>
          )}

          {connected && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-ok-soft px-4 py-3">
              <p className="flex min-w-0 items-center gap-2 text-sm font-medium text-ink">
                <CircleCheck className="size-4 shrink-0 text-ok" aria-hidden />
                <span className="min-w-0 wrap-anywhere">{connectedText}</span>
              </p>
              <Button size="sm" variant="ghost" onClick={provider.auth === "key" ? () => setReplace(true) : forget}>
                {provider.auth === "sign-in" || provider.auth === "claude-code" ? t("models.signOut") : t("models.useDifferentKey")}
              </Button>
            </div>
          )}

          {useSignIn && <SignInFlow id={provider.id} label={provider.signInLabel ?? t("models.signIn")} viaApp={viaApp} />}

          {isAzure && useKey && <AzureAddressField draft={azureDraft} saved={provider.azure} onChange={changeAzure} />}

          {useKey && (
            <div className="space-y-2.5">
              <Field label={t("models.apiKeyLabel", { name: provider.name })} htmlFor={keyId} hint={provider.keyHelp}>
                <SecretInput
                  id={keyId}
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    if (phase.name === "failed") setPhase({ name: "idle" });
                  }}
                  onKeyDown={(e) => e.key === "Enter" && canVerify && void verify()}
                  placeholder={provider.keyPlaceholder}
                />
              </Field>
              {(() => {
                const safeKeyUrl = safeExternalUrl(provider.keyUrl);
                if (!safeKeyUrl) return null;
                return (
                  <a
                    href={safeKeyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-accent-line bg-accent-soft px-3 py-2 text-[0.875rem] font-semibold text-accent transition hover:brightness-95"
                  >
                    {provider.id === "google" ? t("models.getKeyAiStudio") : (provider.keyUrlLabel ?? t("models.getKeyLink"))}
                    <ExternalLink className="size-3.5 shrink-0" aria-hidden />
                  </a>
                );
              })()}
            </div>
          )}

          {(connected || useKey) && choices.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <p className="text-sm font-medium text-ink">{t("models.modelLabel")}</p>
                {!allModels && !viaApp && (
                  <button
                    type="button"
                    disabled={loadingAll}
                    onClick={loadAll}
                    className="rounded-md text-[0.875rem] text-ink-3 underline decoration-line-strong underline-offset-4 hover:text-ink disabled:opacity-50"
                  >
                    {loadingAll ? t("models.loadingAll") : t(isAzure && connected ? "models.azure.addModel" : "models.showAllModels")}
                  </button>
                )}
              </div>
              {allModels ? (
                <div className="space-y-2.5">
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
                    <TextInput
                      type="search"
                      value={modelQuery}
                      onChange={(e) => setModelQuery(e.target.value)}
                      placeholder={t("models.searchPlaceholder")}
                      aria-label={t("models.searchAria")}
                      className="pr-10 pl-10 [&::-webkit-search-cancel-button]:hidden"
                    />
                    {modelQuery && (
                      <button
                        type="button"
                        aria-label={t("models.clearSearch")}
                        onClick={() => setModelQuery("")}
                        className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-ink-3 hover:bg-sunken hover:text-ink"
                      >
                        <X className="size-4" aria-hidden />
                      </button>
                    )}
                  </div>
                  {filteredRegularChoices.length > 0 || filteredFreeChoices.length > 0 ? (
                    <RadioGroup.Root
                      value={selectedId}
                      onValueChange={chooseModel}
                      aria-label={t("models.modelLabel")}
                      className="grid max-h-72 gap-2 overflow-y-auto overscroll-contain pr-1"
                    >
                      {filteredRegularChoices.map((m) => (
                        <RadioCard
                          key={m.id}
                          value={m.id}
                          title={m.name}
                          badge={
                            m.recommended ? (
                              <span className="rounded-md bg-accent-soft px-2 py-0.5 text-xs font-semibold text-accent group-data-[state=checked]:bg-surface">
                                {t("common.recommended")}
                              </span>
                            ) : undefined
                          }
                          description={m.id !== m.name ? `${m.id}${m.note ? ` · ${m.note}` : ""}` : m.note}
                        />
                      ))}
                      {renderFreeModelsSection(filteredFreeChoices, false, true)}
                    </RadioGroup.Root>
                  ) : (
                    <p className="rounded-2xl bg-sunken px-4 py-3 text-sm text-ink-3">
                      {t("models.noMatches", { query: modelQuery.trim() })}
                    </p>
                  )}
                </div>
              ) : (
                <RadioGroup.Root value={selectedId} onValueChange={chooseModel} aria-label={t("models.modelLabel")} className="grid gap-2">
                  {regularModels.map((m) => (
                    <RadioCard
                      key={m.id}
                      value={m.id}
                      title={m.name}
                      badge={
                        m.recommended ? (
                          <span className="rounded-md bg-accent-soft px-2 py-0.5 text-xs font-semibold text-accent group-data-[state=checked]:bg-surface">
                            {t("common.recommended")}
                          </span>
                        ) : undefined
                      }
                      description={m.note}
                    />
                  ))}
                  {renderFreeModelsSection(liveFreeModels, openrouterFreeModelsLoading, false)}
                </RadioGroup.Root>
              )}
            </div>
          )}

          {isAzure && chosen && (connected || useKey) && (
            <AzureDeploymentField draft={azureDraft} saved={provider.azure} modelId={chosen.id} onChange={changeAzure} onEnter={() => canVerify && void verify()} />
          )}

          {(connected || useKey) && (
            <div aria-live="polite">
              {phase.name === "failed" && (
                <Notice tone="bad" icon={<CircleAlert className="size-4" />} title={phase.result.problem ?? t("common.actionFailed")} className="mb-4">
                  <p>{phase.result.hint}</p>
                  {phase.result.detail && (
                    <>
                      <button type="button" onClick={() => setShowDetail((v) => !v)} className="mt-1.5 rounded text-xs text-ink-3 underline underline-offset-4">
                        {showDetail ? t("models.hideTechnical") : t("models.showTechnical")}
                      </button>
                      {showDetail && <pre className="mt-2 max-h-32 overflow-auto rounded-lg bg-surface p-2.5 font-mono text-xs whitespace-pre-wrap text-ink-2">{phase.result.detail}</pre>}
                    </>
                  )}
                </Notice>
              )}
              {phase.name === "ready" ? (
                <div className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-ok-soft px-3 py-2 text-center text-[0.9375rem] font-semibold text-ok">
                  <CircleCheck className="size-4.5 shrink-0" aria-hidden />
                  {t("models.readyAnswered", { name: phase.model.name })}
                </div>
              ) : (
                <Button variant="primary" size="lg" block className="h-auto! min-h-12 py-2 whitespace-normal!" disabled={!canVerify} onClick={verify}>
                  {phase.name === "verifying" ? (
                    <>
                      <Spinner className="shrink-0 text-white" />
                      {t("models.verifying", { name: chosen?.name ?? t("models.theModel") })}
                    </>
                  ) : phase.name === "failed" ? (
                    t("common.tryAgain")
                  ) : (
                    t("models.verifyAndUse", { name: chosen?.name ?? t("models.thisModelOption") })
                  )}
                </Button>
              )}
            </div>
          )}

          {billingNote && (
            <p className="text-center text-[0.875rem] text-ink-3">
              {billingNote} {useKey || provider.auth === "key" ? t("models.keyStaysLocal") : ""}
            </p>
          )}
        </div>
      )}
        </>
      )}
    </div>
  );
}
