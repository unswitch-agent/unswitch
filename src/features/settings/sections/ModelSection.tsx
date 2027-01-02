import {
  BACKGROUND_MODEL_TIERS,
  clampEffortForModel,
  DEFAULT_THINKING_EFFORT,
  PROMPT_CACHE_RETENTIONS,
  THINKING_EFFORTS,
  type BackgroundModelTier,
  type ModelRef,
  type PromptCacheRetention,
  type ProviderInfo,
  type ThinkingEffort,
} from "@shared/types";
import { Check, ChevronDown, ExternalLink, Info, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/design/icons";
import { Button, Card, Modal, Notice, SectionTitle, Segmented, Select, SettingRow, StatusPill } from "@/design/ui";
import { EFFORT_LABEL_KEY } from "@/features/chat/ModelPicker";
import { groupProviders, type ProviderGroup } from "@/features/models/ProviderList";
import { SearchableModelMenu } from "@/features/models/SearchableModelMenu";
import { api, apiRequest } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { safeExternalUrl } from "@/lib/safeUrl";
import { attempt, findModel, useApp } from "@/lib/store";
import { Section } from "./SectionFrame";

export function ModelSection() {
  const t = useT();
  const [comparing,setComparing] = useState(false);
  const [results,setResults] = useState("");
  const providers = useApp((s) => s.providers);
  const providerCatalogs = useApp((s) => s.providerCatalogs);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const routing = useApp(s => s.settings.routing);
  const defaultModel = useApp((s) => s.settings.defaultModel);
  const defaultEffort = useApp((s) => s.settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT);
  const promptCacheRetention = useApp((s) => s.settings.promptCacheRetention ?? "short");
  const backgroundModelTier = useApp((s) => s.settings.backgroundModelTier ?? "same");
  const backgroundModel = useApp((s) => s.settings.backgroundModel);
  const [removing, setRemoving] = useState<ProviderInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const current = findModel(providers, defaultModel, providerCatalogs, openrouterFreeModels);
  const currentProvider = current ? providers.find((p) => p.id === current.provider) : undefined;
  const currentReady = Boolean(current && currentProvider?.status === "ready");
  const model = (ref: ModelRef | null | undefined) => findModel(providers, ref, providerCatalogs, openrouterFreeModels);
  const ownFaster = backgroundModel?.provider === currentProvider?.id ? model(backgroundModel) : null;
  const recommended = currentProvider?.fasterModel ? model({ provider: currentProvider.id, id: currentProvider.fasterModel }) : null;
  const recommendedLabel = recommended ? t("settings.model.backgroundRecommended", { name: recommended.name }) : t("settings.model.backgroundNone");
  const clampedForCurrent = current?.thinkingLevels?.length ? clampEffortForModel(defaultEffort, current.thinkingLevels) : undefined;

  const choose = (m: ModelRef) => void useApp.getState().patchSettings({ defaultModel: { provider: m.provider, id: m.id } });
  const chooseEffort = (effort: ThinkingEffort) => void useApp.getState().patchSettings({ defaultThinkingEffort: effort });
  const chooseCacheRetention = (retention: PromptCacheRetention) => void useApp.getState().patchSettings({ promptCacheRetention: retention });
  const chooseBackgroundTier = (tier: BackgroundModelTier) => void useApp.getState().patchSettings({ backgroundModelTier: tier });
  const chooseFaster = (ref: ModelRef | null) => void useApp.getState().patchSettings({ backgroundModel: ref && { provider: ref.provider, id: ref.id } });
  const openDialog = (id: string) => useApp.getState().set({ modelDialog: true, modelDialogProvider: id });

  const removeKey = async () => {
    if (!removing) return;
    setBusy(true);
    const res = await attempt(() => api.removeKey(removing.id));
    setBusy(false);
    if (!res) return;
    useApp.getState().setProviders(res.providers);
    useApp.getState().set({ settings: res.settings });
    useApp.getState().toast(t(removing.server ? "settings.model.removeServerToast" : "settings.model.removeKeyToast", { name: removing.name }), "ok");
    setRemoving(null);
  };

  return (
    <Section title={t("settings.nav.model")} description={t("settings.model.desc")} voice="ask">
      <div>
        <Card className="divide-y divide-line">
          <SettingRow title={t("settings.model.defaultTitle")} description={t("settings.model.defaultDesc")}>
            <SearchableModelMenu
              align="end"
              providers={providers}
              selectedRef={defaultModel}
              onSelect={(ref) => ref && choose(ref)}
              trigger={
                <Button className="max-w-[calc(100vw-4.75rem)] sm:max-w-xs">
                  {current ? <ProviderMark id={current.provider} size="xs" /> : null}
                  <span className="min-w-0 truncate">{current ? current.name : t("models.choose")}</span>
                  <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />
                </Button>
              }
            />
          </SettingRow>

          <SettingRow title={t("watch.route")} description={t("watch.routeHelp")}>
            <Select aria-label={t("watch.route")}
              value={routing?.autoRoutingEnabled ? routing.preference : "off"}
              onChange={chosen => {
                const value = chosen;
                void useApp.getState().patchSettings({routing: {
                  ...routing, autoRoutingEnabled: value !== "off",
                  preference: value === "private" || value === "best-quality" ? value : "balanced",
                }});
              }} className="max-w-full">
              <option value="off">{t("watch.off")}</option>
              <option value="private">{t("watch.private")}</option>
              <option value="balanced">{t("watch.balanced")}</option>
              <option value="best-quality">{t("watch.quality")}</option>
            </Select>
          </SettingRow>
          {providers.some(p => p.id === "local" && p.status === "ready" && p.models.length >= 2) &&
            <SettingRow stack title={t("watch.compare")} description={t("watch.compareHelp")}>
              <Button loading={comparing} onClick={async () => {
                setComparing(true);
                setResults("");
                try {
                  const scores = await apiRequest<{name:string;passed:number;trials:number;medianMs:number}[]>(
                    "POST","/settings/compare-local-drafts",{});
                  setResults(scores.map(score => t("watch.score", score)).join("\n"));
                } catch {
                  setResults(t("watch.compareFailed"));
                } finally { setComparing(false); }
              }}>{t("watch.run")}</Button>
              <p className="whitespace-pre-wrap text-sm" role="status">{results}</p>
            </SettingRow>}
          <SettingRow stack title={t("settings.model.thinkingTitle")} description={t("settings.model.thinkingDesc")}>
            <Segmented
              label={t("settings.model.thinkingTitle")}
              value={defaultEffort}
              onChange={chooseEffort}
              options={THINKING_EFFORTS.map((level) => ({
                value: level,
                label: t(EFFORT_LABEL_KEY[level]),
              }))}
            />
            {current && clampedForCurrent && clampedForCurrent !== defaultEffort && (
              <p className="mt-2 text-xs text-ink-3">
                {t("settings.model.thinkingClampedNote", {
                  name: current.name,
                  effective: t(EFFORT_LABEL_KEY[clampedForCurrent]),
                })}
              </p>
            )}
          </SettingRow>

          <SettingRow stack title={t("settings.model.cacheTitle")} description={t("settings.model.cacheDesc")}>
            <Segmented
              label={t("settings.model.cacheTitle")}
              value={promptCacheRetention}
              onChange={chooseCacheRetention}
              options={PROMPT_CACHE_RETENTIONS.map((retention) => ({
                value: retention,
                label: t(retention === "long" ? "settings.model.cacheLong" : "settings.model.cacheShort"),
              }))}
            />
          </SettingRow>

          <SettingRow stack title={t("settings.model.backgroundTitle")} description={t("settings.model.backgroundDesc")}>
            <Segmented
              label={t("settings.model.backgroundTitle")}
              value={backgroundModelTier}
              onChange={chooseBackgroundTier}
              options={BACKGROUND_MODEL_TIERS.map((tier) => ({
                value: tier,
                label: t(tier === "fast" ? "settings.model.backgroundFast" : "settings.model.backgroundSame"),
              }))}
            />
            {backgroundModelTier === "fast" && currentProvider && (
              <div className="mt-3 space-y-2">
                <SearchableModelMenu
                  providers={[currentProvider]}
                  selectedRef={ownFaster}
                  onSelect={chooseFaster}
                  defaultOption={{ label: recommendedLabel, checked: !ownFaster, onSelect: () => chooseFaster(null) }}
                  trigger={
                    <Button className="max-w-full" aria-label={`${t("settings.model.backgroundModel")} · ${ownFaster?.name ?? recommendedLabel}`}>
                      <ProviderMark id={currentProvider.id} size="xs" />
                      <span className="min-w-0 truncate">{ownFaster?.name ?? recommendedLabel}</span>
                      <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />
                    </Button>
                  }
                />
                <p className="text-xs text-ink-3">{t("settings.model.backgroundNote", { provider: currentProvider.name })}</p>
              </div>
            )}
          </SettingRow>
        </Card>
        {current && !currentReady && (
          <Notice className="mt-3" tone="warn" title={t("settings.model.notConnectedTitle", { name: current.name })}>
            {t("settings.model.notConnectedBody")}
          </Notice>
        )}
      </div>

      <div>
        <SectionTitle hint={t("settings.model.providersHint")}>{t("settings.model.providersTitle")}</SectionTitle>
        <Card className="divide-y divide-line">
          {groupProviders(providers).map((g) => {
            const keyMember = g.members.find((m) => Boolean(m.keyHint || m.server));
            return (
              <ProviderRow
                key={g.id}
                group={g}
                keyMember={keyMember}
                onConnect={() => openDialog(g.id)}
                onRemove={() => keyMember && setRemoving(keyMember)}
              />
            );
          })}
        </Card>
      </div>

      <Notice icon={<Info className="size-4" aria-hidden />} title={t("settings.model.billingTitle")}>
        {t("settings.model.billingBody")}
      </Notice>

      <Modal
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null);
        }}
        size="sm"
        title={t(removing?.server ? "settings.model.removeServerTitle" : "settings.model.removeKeyTitle")}
        description={removing ? t(removing.server ? "settings.model.removeServerDesc" : "settings.model.removeKeyDesc", { name: removing.name, product: removing.product }) : undefined}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)} disabled={busy}>
              {t("common.keepIt")}
            </Button>
            <Button variant="danger" onClick={() => void removeKey()} loading={busy}>
              {t(removing?.server ? "settings.model.removeServer" : "settings.model.removeKey")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-2">{t(removing?.server ? "settings.model.removeServerNote" : "settings.model.removeKeyNote")}</p>
      </Modal>
    </Section>
  );
}

function ProviderRow({
  group: g,
  keyMember,
  onConnect,
  onRemove,
}: {
  group: ProviderGroup;
  keyMember?: ProviderInfo;
  onConnect: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const ready = g.status === "ready";
  const readyMembers = g.members.filter((m) => m.status === "ready");
  const credential = readyMembers
    .map((m) => [m.source, m.keyHint].filter(Boolean).join(" "))
    .filter(Boolean)
    .join(" · ");
  const onlyKeyAuth = readyMembers.length === 1 && readyMembers[0].auth === "key" && g.members.length === 1;
  const tagline = g.taglineKey ? t(g.taglineKey) : g.tagline;
  const billingNote = g.billingNoteKey ? t(g.billingNoteKey) : g.billingNote;
  const privacyNote = g.id === "openrouter" ? t("models.privacy.openrouter") : g.id === "local" ? t("models.privacy.local") : g.privacyNote;
  const privacyUrl = safeExternalUrl(g.privacyUrl);
  const privacyLabel = g.id === "openrouter" ? t("models.privacy.openrouterDocs") : g.privacyUrlLabel;

  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <ProviderMark id={g.iconId} />
        <div className="min-w-0 flex-1 basis-52">
          <div className="flex flex-wrap items-center gap-2">
            <p className="row-title">
              {g.title}
              <span className="font-normal text-ink-3"> · {g.product}</span>
            </p>
            {g.recommended && (
              <span className="rounded-md bg-accent-soft px-2 py-0.5 text-[0.75rem] font-semibold text-accent">
                {t("common.recommended")}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[0.875rem] text-ink-3">{tagline}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            {ready ? (
              <StatusPill tone="ok">{t("skills.ready")}</StatusPill>
            ) : g.attention ? (
              <StatusPill tone="warn">{t("models.signInAgain")}</StatusPill>
            ) : (
              <StatusPill>{t("settings.model.notConnected")}</StatusPill>
            )}
            {!ready && g.attention && <span className="text-[0.875rem] text-ink-3">{g.attention}</span>}
            {ready && credential && <span className="text-[0.875rem] text-ink-3">{credential}</span>}
          </div>
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {keyMember && (
            <Button variant="ghost" onClick={onRemove}>
              {t(keyMember.server ? "settings.model.removeServer" : "settings.model.removeKey")}
            </Button>
          )}
          <Button variant={ready ? "secondary" : "primary"} onClick={onConnect}>
            {ready ? (onlyKeyAuth && !readyMembers[0].server ? t(g.id === "azure" ? "settings.model.modelsAndKey" : "settings.model.changeKey") : t("settings.model.manage")) : t("connections.connect")}
          </Button>
        </div>
      </div>

      <ul className="mt-4 space-y-2.5 sm:pl-14">
        {g.routes.map((r) => (
          <li key={`${r.kind}-${r.label}`} className="text-[0.875rem] leading-relaxed">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-medium text-ink-2">{r.label}</span>
              {r.available ? (
                <span className="inline-flex items-center gap-1 text-ok">
                  <Check className="size-3.5" aria-hidden />
                  {t("common.available")}
                </span>
              ) : (
                <span className="text-ink-3">{t("common.notAvailableYet")}</span>
              )}
            </p>
            <p className="text-ink-3">{r.detail}</p>
          </li>
        ))}
      </ul>
      {privacyNote && (
        <div className="mt-3 flex flex-wrap items-start gap-2 rounded-xl bg-accent-soft/50 px-3 py-2 text-[0.875rem] leading-relaxed text-ink-2 sm:ml-14">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <p className="min-w-0 flex-1">
            {privacyNote}
            {privacyUrl && (
              <>
                {" "}
                <a href={privacyUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-accent underline underline-offset-2 hover:text-ink">
                  {privacyLabel ?? privacyUrl}
                  <ExternalLink className="size-3 shrink-0" aria-hidden />
                </a>
              </>
            )}
          </p>
        </div>
      )}
      {billingNote && <p className="mt-2.5 text-[0.875rem] text-ink-3 sm:pl-14">{billingNote}</p>}
    </div>
  );
}
