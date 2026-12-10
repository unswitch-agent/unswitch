import type { ModelInfo, ModelRef, ProviderInfo } from "@shared/types";

/**
 * Providers whose `/providers/:id/models` endpoint enumerates the full cloud catalog
 * rather than installed/local-only runtime options.
 */
export function providerHasFullCatalog(provider: Pick<ProviderInfo, "id" | "localOnly">): boolean {
  return provider.id !== "local" && provider.id !== "claude-code" && !provider.localOnly;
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
    const haystack = `${m.name} ${m.id} ${pLower}`.toLowerCase();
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
