import { ProviderMark } from "@/design/icons";
import { cn, Menu, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator } from "@/design/ui";
import { ModelMenuList } from "@/features/models/ModelMenuList";
import { api } from "@/lib/api";
import { type MessageKey, useT } from "@/lib/i18n";
import { attempt, findModel, useApp } from "@/lib/store";
import { clampEffortForModel, DEFAULT_THINKING_EFFORT, THINKING_EFFORTS, type Chat, type ModelRef, type ThinkingEffort } from "@shared/types";
import { Brain, ChevronDown, Plus, Star, TriangleAlert, Undo2 } from "lucide-react";
import { memo } from "react";

const same = (a: ModelRef | null | undefined, b: ModelRef | null | undefined) => Boolean(a && b && a.provider === b.provider && a.id === b.id);

export const EFFORT_LABEL_KEY: Record<ThinkingEffort, MessageKey> = {
  off: "models.thinking.off",
  low: "models.thinking.low",
  medium: "models.thinking.medium",
  high: "models.thinking.high",
  max: "models.thinking.max",
};

const EFFORT_SHORT_KEY: Record<ThinkingEffort, MessageKey> = {
  off: "models.thinking.short.off",
  low: "models.thinking.short.low",
  medium: "models.thinking.short.medium",
  high: "models.thinking.short.high",
  max: "models.thinking.short.max",
};

/**
 * Shows the model and thinking effort that will answer the next message, and lets the person
 * change either for this chat or set a new default. `pending` / `pendingEffort` hold choices
 * for a chat that has not been created yet. A streaming reply draws the page around it many times a
 * second, and the model list is too long to go through each time.
 */
export const ModelPicker = memo(function ModelPicker({
  chat,
  pending,
  onPending,
  pendingEffort,
  onPendingEffort,
}: {
  chat?: Chat | null;
  pending?: ModelRef | null;
  onPending?: (ref: ModelRef | null) => void;
  pendingEffort?: ThinkingEffort | null;
  onPendingEffort?: (effort: ThinkingEffort | null) => void;
}) {
  const t = useT();
  const providers = useApp((s) => s.providers);
  const providerCatalogs = useApp((s) => s.providerCatalogs);
  const openrouterFreeModels = useApp((s) => s.openrouterFreeModels);
  const fallback = useApp((s) => s.settings.defaultModel);
  const defaultEffort = useApp((s) => s.settings.defaultThinkingEffort ?? DEFAULT_THINKING_EFFORT);
  const override = chat ? chat.pinnedRoute ?? chat.model : (pending ?? null);
  const effortOverride = chat ? (chat.thinkingEffort ?? null) : (pendingEffort ?? null);
  const ref = override ?? fallback;
  const active = findModel(providers, ref, providerCatalogs, openrouterFreeModels);
  const ready = Boolean(active && providers.find((p) => p.id === active.provider)?.status === "ready");
  const defaultModel = findModel(providers, fallback, providerCatalogs, openrouterFreeModels);

  const activeProvider = active ? providers.find((p) => p.id === active.provider) : undefined;
  const knownInCatalog = Boolean(
    active &&
      (activeProvider?.models.some((m) => m.id === active.id) ||
        providerCatalogs[active.provider]?.some((m) => m.id === active.id) ||
        (active.provider === "openrouter" && openrouterFreeModels.some((m) => m.id === active.id))),
  );
  const supportedLevels = active ? (knownInCatalog ? active.thinkingLevels : THINKING_EFFORTS) : undefined;
  const desiredEffort = effortOverride ?? defaultEffort;
  const effectiveEffort = supportedLevels?.length ? clampEffortForModel(desiredEffort, supportedLevels) : undefined;
  const defaultEffectiveEffort = supportedLevels?.length ? clampEffortForModel(defaultEffort, supportedLevels) : undefined;

  const modelChanged = Boolean(override && !same(override, fallback));
  const effortChanged = Boolean(effectiveEffort && defaultEffectiveEffort && effectiveEffort !== defaultEffectiveEffort);
  const hasOverride = modelChanged || effortChanged;

  const chooseModel = (next: ModelRef | null) => {
    if (chat) void attempt(() => api.patchChat(chat.id, { model: next }));
    else onPending?.(next);
  };

  const chooseEffort = (next: ThinkingEffort) => {
    const normalized: ThinkingEffort | null = next === defaultEffort ? null : next;
    if (chat) void attempt(() => api.patchChat(chat.id, { thinkingEffort: normalized }));
    else onPendingEffort?.(normalized);
  };

  const resetToDefault = () => {
    if (chat) void attempt(() => api.patchChat(chat.id, { model: null, thinkingEffort: null }));
    else {
      onPending?.(null);
      onPendingEffort?.(null);
    }
  };

  const makeDefault = () => {
    const nextModel = override ?? fallback;
    const nextEffort = effectiveEffort ?? defaultEffort;
    void useApp.getState().patchSettings({
      ...(nextModel ? { defaultModel: { provider: nextModel.provider, id: nextModel.id } } : {}),
      defaultThinkingEffort: nextEffort,
    });
    resetToDefault();
  };

  const defaultHint =
    defaultModel && effectiveEffort
      ? `${defaultModel.name} · ${t(EFFORT_LABEL_KEY[defaultEffort])}`
      : defaultModel?.name;

  const label = t(chat ? "models.answerInChatWith" : "models.answerWith");

  return (
    <Menu
      side="top"
      contentClassName="flex flex-col w-72 sm:w-80"
      trigger={
        <button
          type="button"
          aria-label={active ? t("models.changeAria", { name: active.name }) : t("models.choose")}
          className={cn(
            "flex h-9 pointer-coarse:min-h-[44px] max-w-[min(14rem,100%)] min-w-0 items-center gap-1.5 rounded-md border pr-2.5 pl-1.5 text-[0.875rem] font-medium transition-colors duration-150",
            ready
              ? "border-transparent text-ink-2 hover:bg-hover hover:text-ink"
              : "border-transparent bg-warn-soft text-warn hover:brightness-95",
          )}
        >
          {ready && active ? <ProviderMark id={active.provider} size="xs" /> : <TriangleAlert className="ml-1 size-4" aria-hidden />}
          <span className="truncate">{ready && active ? active.name : active ? t("models.needsAttention", { name: active.name }) : t("models.choose")}</span>
          {ready && effectiveEffort && (
            <span className="hidden min-[400px]:inline shrink-0 rounded-md bg-surface/85 px-1.5 py-0.5 text-[0.75rem] leading-none font-medium text-ink-3">
              {t(EFFORT_SHORT_KEY[effectiveEffort])}
            </span>
          )}
          <ChevronDown className="size-3.5 shrink-0 opacity-70" aria-hidden />
        </button>
      }
    >
      <MenuLabel>{label}</MenuLabel>
      <ModelMenuList
        label={label}
        providers={providers}
        selectedRef={ref}
        onSelect={(next) => chooseModel(same(fallback, next) ? null : next)}
        compact
      />

      {ready && supportedLevels && supportedLevels.length > 0 && effectiveEffort && (
        <div className="shrink-0">
          <MenuSeparator />
          <div className="px-2 pt-1 pb-1.5">
            <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-xs font-medium text-ink-3">
              <Brain className="size-3.5" aria-hidden />
              <span>{t("models.thinkingLabel")}</span>
            </div>
            <MenuRadioGroup
              value={effectiveEffort}
              onValueChange={(v) => chooseEffort(v as ThinkingEffort)}
              aria-label={t("models.thinkingLabel")}
              className="grid auto-cols-fr grid-flow-col gap-0.5 rounded-xl bg-sunken p-0.5"
            >
              {supportedLevels.map((level) => (
                <MenuRadioItem
                  key={level}
                  value={level}
                  onSelect={(e) => e.preventDefault()}
                  className="flex h-8 min-w-0 items-center justify-center truncate rounded-lg px-1.5 text-center text-xs font-medium text-ink-3 transition-colors hover:text-ink data-[highlighted]:bg-hover data-[highlighted]:text-ink data-[highlighted]:ring-2 data-[highlighted]:ring-accent/40 data-[state=checked]:bg-surface data-[state=checked]:text-ink data-[state=checked]:shadow-soft"
                >
                  {t(EFFORT_SHORT_KEY[level])}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </div>
        </div>
      )}

      <div className="shrink-0">
        <MenuSeparator />
        {hasOverride && defaultModel && (
          <>
            <MenuItem icon={<Undo2 className="size-4" />} hint={defaultHint} onSelect={resetToDefault}>
              {t("models.backToDefault")}
            </MenuItem>
            <MenuItem
              icon={<Star className="size-4" />}
              hint={t("models.makeDefaultHint")}
              onSelect={makeDefault}
            >
              {t("models.makeDefault", {
                name:
                  active && effectiveEffort
                    ? `${active.name} (${t(EFFORT_LABEL_KEY[effectiveEffort])})`
                    : (active?.name ?? t("models.thisModel")),
              })}
            </MenuItem>
          </>
        )}
        <MenuItem icon={<Plus className="size-4" />} onSelect={() => useApp.getState().set({ modelDialog: true, modelDialogProvider: null })}>
          {t("models.connectAnother")}
        </MenuItem>
      </div>
    </Menu>
  );
});
