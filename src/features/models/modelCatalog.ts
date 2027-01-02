import { isOwnServer } from "@shared/own-server-ids";
import type { ModelInfo, ModelRef, ProviderInfo } from "@shared/types";

/**
 * Providers whose `/providers/:id/models` endpoint enumerates the full cloud catalog
 * rather than installed/local-only runtime options. On Azure only the models someone has deployed
 * can answer, and those are already in `models`. The same goes for what a server of someone's own listed.
 */
export function providerHasFullCatalog(provider: Pick<ProviderInfo, "id" | "localOnly">): boolean {
  return provider.id !== "local" && provider.id !== "claude-code" && provider.id !== "azure" && !isOwnServer(provider.id) && !provider.localOnly;
}

/**
 * Merges a provider's curated models first (preserving `recommended` flags and curated notes)
 * with any additional models returned by the full catalog endpoint.
 */
export function mergeProviderModels(curated: readonly ModelInfo[], catalog?: readonly ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const m of curated) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  if (!catalog) return out;
  for (const m of catalog) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/**
 * Matches models where every whitespace-separated token in `query` appears in the model's
 * display name, model ID, or provider name (case-insensitively).
 */
export function filterCatalogModels(models: readonly ModelInfo[], query: string, providerName?: string): ModelInfo[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [...models];
  const pLower = (providerName ?? "").toLowerCase();
  return models.filter((m) => {
    const haystack = `${m.name} ${m.id} ${pLower} ${m.free ? "free" : ""}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

/**
 * Computes the list of models to render for a provider in dropdowns and switchers:
 * - active non-empty query: filtered across merged curated + full catalog models
 * - `showAll` enabled: full merged catalog
 * - default compact mode: curated models plus `selectedRef` if it belongs to this provider
 */
export function modelsForProviderDisplay({
  provider,
  catalog,
  query,
  showAll,
  selectedRef,
}: {
  provider: ProviderInfo;
  catalog?: readonly ModelInfo[];
  query: string;
  showAll: boolean;
  selectedRef?: ModelRef | null;
}): ModelInfo[] {
  const all = mergeProviderModels(provider.models, catalog);
  if (query.trim()) {
    return filterCatalogModels(all, query, provider.name);
  }
  if (showAll) {
    return all;
  }
  const base = [...provider.models];
  if (selectedRef && selectedRef.provider === provider.id && !base.some((m) => m.id === selectedRef.id)) {
    const match = all.find((m) => m.id === selectedRef.id);
    base.push(match ?? { provider: provider.id, id: selectedRef.id, name: selectedRef.id });
  }
  return base;
}

/**
 * Splits a provider's displayed models into regular (ZDR/paid) entries and OpenRouter's live
 * top-3 `:free` models so selectors can render the free testing disclaimer subsection cleanly.
 */
export function splitProviderModelsForDisplay({
  provider,
  catalog,
  freeModels,
  query,
  showAll,
  selectedRef,
}: {
  provider: ProviderInfo;
  catalog?: readonly ModelInfo[];
  freeModels?: readonly ModelInfo[];
  query: string;
  showAll: boolean;
  selectedRef?: ModelRef | null;
}): { regular: ModelInfo[]; free: ModelInfo[] } {
  const isOpenRouter = provider.id === "openrouter";
  const freePool: ModelInfo[] = [];
  const seenFree = new Set<string>();
  if (isOpenRouter) {
    const candidates = [
      ...(catalog?.filter((m) => m.free) ?? []),
      ...(freeModels ?? []),
    ];
    for (const m of candidates) {
      if (seenFree.has(m.id)) continue;
      seenFree.add(m.id);
      freePool.push(m.free ? m : { ...m, free: true });
      if (freePool.length >= 3) break;
    }
    if (selectedRef && selectedRef.provider === provider.id && !seenFree.has(selectedRef.id)) {
      const lower = selectedRef.id.trim().toLowerCase();
      const catalogMatch = catalog?.find((m) => m.id === selectedRef.id);
      const freeMatch = freeModels?.find((m) => m.id === selectedRef.id);
      if (lower.endsWith(":free") || lower === "openrouter/free" || catalogMatch?.free || freeMatch) {
        const chosen = freeMatch ?? catalogMatch;
        freePool.push(chosen ? (chosen.free ? chosen : { ...chosen, free: true }) : { provider: provider.id, id: selectedRef.id, name: selectedRef.id, free: true });
        seenFree.add(selectedRef.id);
      }
    }
  }

  const regularProvider: ProviderInfo = isOpenRouter
    ? { ...provider, models: provider.models.filter((m) => !m.free) }
    : provider;
  const regularCatalog = isOpenRouter ? catalog?.filter((m) => !m.free) : catalog;
  const selectedInFree = Boolean(selectedRef && selectedRef.provider === provider.id && seenFree.has(selectedRef.id));

  const regular = modelsForProviderDisplay({
    provider: regularProvider,
    catalog: regularCatalog,
    query,
    showAll,
    selectedRef: selectedInFree ? null : selectedRef,
  });
  const free = query.trim() ? filterCatalogModels(freePool, query, provider.name) : freePool;
  return { regular, free };
}
