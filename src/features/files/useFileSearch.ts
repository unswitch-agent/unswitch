import { api } from "@/lib/api";
import { useApp } from "@/lib/store";
import type { Artifact, ArtifactSearchMatch } from "@shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

interface SearchResultState {
  key: string;
  mode: "semantic" | "lexical";
  matches: ArtifactSearchMatch[];
  totalSearched: number;
}

/**
 * Debounced server-backed hybrid lexical + local semantic file search hook.
 * Kept in a `.ts` module to avoid adding `useEffect` calls directly inside leaf `.tsx` views.
 */
export function useFileSearch({
  query,
  scope,
  artifacts,
}: {
  query: string;
  scope: string | null;
  artifacts: readonly Artifact[];
}) {
  const trimmed = query.trim();
  const searching = trimmed.length > 0;
  const semanticReady = useApp((s) => Boolean(s.memorySearch?.downloaded || s.memorySearch?.stage === "ready"));

  const librarySig = useMemo(
    () => artifacts.map((a) => `${a.id}:${a.projectId ?? ""}:${a.title}`).join("|"),
    [artifacts],
  );
  const requestKey = useMemo(
    () => `${scope ?? "__all__"}::${trimmed}::${semanticReady ? "sem" : "lex"}::${librarySig}`,
    [scope, trimmed, semanticReady, librarySig],
  );

  const [result, setResult] = useState<SearchResultState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const immediateRef = useRef(false);

  const runSearch = useCallback((immediate: boolean) => {
    immediateRef.current = immediate;
    setNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!searching) {
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    const delay = immediateRef.current ? 0 : 200;
    immediateRef.current = false;

    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      void api
        .searchArtifacts({ query: trimmed, scope, limit: 100 }, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setResult({
            key: requestKey,
            mode: res.mode,
            matches: res.matches,
            totalSearched: res.totalSearched,
          });
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setError(err instanceof Error ? err.message : "Search failed.");
          setLoading(false);
        });
    }, delay);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searching, trimmed, scope, requestKey, nonce]);

  const activeResult = useMemo(() => {
    if (!searching || !result) return null;
    // Keep displaying the latest response while a re-search for the same query/scope is in flight.
    const prefix = `${scope ?? "__all__"}::${trimmed}::`;
    return result.key.startsWith(prefix) ? result : null;
  }, [searching, result, scope, trimmed]);

  const { orderedArtifacts, matchById } = useMemo(() => {
    if (!searching) {
      return {
        orderedArtifacts: [...artifacts],
        matchById: new Map<string, ArtifactSearchMatch>(),
      };
    }
    if (!activeResult) {
      return {
        orderedArtifacts: [] as Artifact[],
        matchById: new Map<string, ArtifactSearchMatch>(),
      };
    }
    const byId = new Map(artifacts.map((a) => [a.id, a]));
    const ordered: Artifact[] = [];
    const matches = new Map<string, ArtifactSearchMatch>();
    for (const m of activeResult.matches) {
      const artifact = byId.get(m.id);
      if (!artifact) continue;
      ordered.push(artifact);
      matches.set(m.id, m);
    }
    return { orderedArtifacts: ordered, matchById: matches };
  }, [searching, artifacts, activeResult]);

  return {
    searching,
    loading: searching && (loading || (!activeResult && !error)),
    error: searching ? error : null,
    mode: activeResult?.mode ?? (semanticReady ? "semantic" : "lexical"),
    hasResult: Boolean(activeResult),
    totalSearched: activeResult?.totalSearched ?? artifacts.length,
    orderedArtifacts,
    matchById,
    retry: () => runSearch(true),
    submitNow: () => runSearch(true),
  };
}
