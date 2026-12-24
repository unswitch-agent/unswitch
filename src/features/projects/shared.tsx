import type { Project } from "@shared/types";
import { Folder } from "lucide-react";
import type { CSSProperties } from "react";
import { cn } from "@/design/ui";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";

const HUE: Record<Project["tint"], string> = {
  indigo: "#4a55a8",
  clay: "#a94a26",
  sage: "#2a7a4c",
  sand: "#8f5a10",
  plum: "#7b3f86",
};

/** A project's own tile color. White text is readable on each one, in both themes. */
export const projectTile = (tint: Project["tint"]): CSSProperties => ({ "--uc-fill": HUE[tint] ?? HUE.indigo, "--uc-on": "#fff" }) as CSSProperties;

function tintStyle(tint: Project["tint"]): CSSProperties {
  const hue = HUE[tint] ?? HUE.indigo;
  return {
    background: `color-mix(in oklab, ${hue} 13%, var(--surface))`,
    color: `color-mix(in oklab, ${hue} 72%, var(--ink))`,
  };
}

const MARK = {
  xs: { box: "size-5 rounded-md", icon: "size-3" },
  sm: { box: "size-8 rounded-lg", icon: "size-4" },
  md: { box: "size-10 rounded-xl", icon: "size-5" },
  lg: { box: "size-12 rounded-2xl", icon: "size-6" },
};

export function ProjectMark({ tint, size = "md", className }: { tint: Project["tint"]; size?: keyof typeof MARK; className?: string }) {
  return (
    <span className={cn("grid shrink-0 place-items-center", MARK[size].box, className)} style={tintStyle(tint)} aria-hidden>
      <Folder className={MARK[size].icon} strokeWidth={1.9} />
    </span>
  );
}

export async function saveProject(id: string, patch: Partial<Project>): Promise<Project | undefined> {
  const updated = await attempt(() => api.patchProject(id, patch), t("projects.saveFailed"));
  if (updated) useApp.getState().upsertProject(updated);
  return updated;
}
