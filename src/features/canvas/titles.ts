import type { DockPanel } from "@shared/docks";
import { useCallback } from "react";
import { useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { useDock } from "./dock-store";

/** Names a panel the way the person knows it. Titles come from the note, file or calculator, never from the dock. */
export function usePanelTitle(): (panel: DockPanel | string) => string {
  const t = useT();
  const artifacts = useApp(s => s.artifacts);
  const panels = useDock(s => s.dock?.panels);
  return useCallback((value: DockPanel | string) => {
    const panel = typeof value === "string" ? panels?.find(({ id }) => id === value) : value;
    if (!panel) return "";
    switch (panel.type) {
      case "chat": return t("canvas.panel.chat");
      case "note": return panel.path?.split("/").pop()?.replace(/\.md$/i, "") ?? t("canvas.panel.note");
      case "file": return artifacts.find(({ id }) => id === panel.artifactId)?.title ?? t("canvas.panel.file");
      case "calculator": return panel.calculator.title;
    }
  }, [artifacts, panels, t]);
}
