// Canvas docks: named workspaces that show a conversation beside notes, files and calculators.
import type { CostCalculator } from "./cost-calculator.ts";
import type { DockLayout, DockSide } from "./dock-layout.ts";

export const MAX_DOCKS = 100;
export const MAX_DOCK_PANELS = 8;
export const MAX_DOCK_BYTES = 64 * 1024;
export const MAX_DOCK_NAME = 80;
/** How long an unfinished edit holds off the assistant. The page renews it while the edit lasts. */
export const DOCK_EDIT_MS = 15_000;

export type DockPanelContent =
  | { type: "chat" }
  | { type: "note"; path: string | null }
  | { type: "file"; artifactId: string | null }
  | { type: "calculator"; calculator: CostCalculator };
export type NewDockPanel = Exclude<DockPanelContent, { type: "chat" }>;
/**
 * `hidden` keeps a panel from the assistant. Only the person can change it.
 * `previous` is the file a file panel showed before this one, so a change can be taken back.
 */
export type DockPanel = DockPanelContent & { id: string; revision: number; hidden?: true; previous?: string };

/** What the list needs. The panels are in the dock's own file. */
export interface DockSummary {
  id: string;
  name: string;
  projectId: string | null;
  /** The linked conversation, or null when there is none yet, it was deleted or it moved to another project. */
  chatId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Dock extends DockSummary {
  revision: number;
  layoutRevision: number;
  layout: DockLayout;
  panels: DockPanel[];
  /** The saved arrangement could not be read, so the panels are shown as tabs. */
  layoutLost?: true;
}

export type DockChange =
  | { op: "rename"; name: string }
  | { op: "open"; panel: NewDockPanel; side?: DockSide; beside?: string }
  | { op: "move"; panelId: string; side: DockSide; beside: string }
  | { op: "focus"; panelId: string }
  | { op: "close"; panelId: string }
  | { op: "set"; panelId: string; revision: number; quantity?: number; selected?: string; calculator?: CostCalculator }
  | { op: "point"; panelId: string; path?: string; artifactId?: string }
  // The rest are for the person only.
  | { op: "arrange"; layout: DockLayout }
  | { op: "hide"; panelId: string; hidden: boolean }
  | { op: "link"; chatId: string };

export type DockFailure = "denied" | "stale" | "busy" | "unavailable" | "invalid";

/** The panel the person used since their last message, if any. It is only a hint about what "this" means. */
export interface DockFocus { dockId: string; panelId?: string }
