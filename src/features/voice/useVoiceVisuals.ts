import { hasArtifactRenderer } from "@/lib/pluginUi";
import type { Artifact, ChatMessage } from "@shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export function useVoiceVisuals(messages: ChatMessage[], artifacts: Artifact[]) {
  const [activeVisualId, setActiveVisualId] = useState<string | null>(null);
  const [visualHidden, setVisualHidden] = useState(true);
  const [visualExpanded, setVisualExpanded] = useState(false);
  const seenVisualIds = useRef<Set<string> | null>(null);

  // Voice-renderable visual artifacts belonging to this conversation, in chronological order.
  const visuals = useMemo(() => {
    const byId = new Map(artifacts.map((a) => [a.id, a]));
    const list: Artifact[] = [];
    const seen = new Set<string>();
    for (const msg of messages) {
      for (const part of msg.parts ?? []) {
        if (part.type !== "artifact" || seen.has(part.artifactId)) continue;
        if (!hasArtifactRenderer(part.kind, "Voice")) continue;
        const art = byId.get(part.artifactId);
        if (art) {
          seen.add(art.id);
          list.push(art);
        }
      }
    }
    return list;
  }, [messages, artifacts]);

  // Auto-surface newly generated visuals during the active voice session without disrupting existing history on open.
  useEffect(() => {
    if (seenVisualIds.current === null) {
      seenVisualIds.current = new Set(visuals.map((v) => v.id));
      return;
    }
    let newest: Artifact | null = null;
    for (const v of visuals) {
      if (!seenVisualIds.current.has(v.id)) {
        seenVisualIds.current.add(v.id);
        newest = v;
      }
    }
    if (newest) {
      setActiveVisualId(newest.id);
      setVisualHidden(false);
      setVisualExpanded(false);
    }
  }, [visuals]);

  const activeVisualIndex = useMemo(() => {
    if (!visuals.length) return -1;
    if (activeVisualId) {
      const idx = visuals.findIndex((v) => v.id === activeVisualId);
      if (idx >= 0) return idx;
    }
    return visuals.length - 1;
  }, [visuals, activeVisualId]);

  const activeVisual = activeVisualIndex >= 0 ? visuals[activeVisualIndex] : null;

  const hideVisual = useCallback(() => {
    setVisualHidden(true);
    setVisualExpanded(false);
  }, []);

  const showVisual = useCallback(() => {
    if (!visuals.length) return;
    setActiveVisualId((curr) => (curr && visuals.some((v) => v.id === curr) ? curr : visuals[visuals.length - 1].id));
    setVisualHidden(false);
  }, [visuals]);

  const toggleVisualExpanded = useCallback(() => {
    setVisualExpanded((v) => !v);
  }, []);

  const stepVisual = useCallback(
    (delta: number) => {
      if (visuals.length <= 1) return;
      const next = Math.max(0, Math.min(visuals.length - 1, activeVisualIndex + delta));
      setActiveVisualId(visuals[next].id);
      setVisualHidden(false);
    },
    [visuals, activeVisualIndex],
  );

  return {
    visuals,
    activeVisual,
    activeVisualIndex,
    visualHidden,
    visualExpanded,
    hideVisual,
    showVisual,
    toggleVisualExpanded,
    stepVisual,
  };
}
