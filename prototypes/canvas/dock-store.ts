import { create } from "zustand";
import { activate, movePanel, panelsOf, sameArrangement, type LayoutNode, type Side } from "./layout.ts";
import type { CalculatorState } from "./note-quote.ts";
import { defaultValues, setValue, VENUE_COST } from "./recipe.ts";

export type Panel =
  | { id: string; kind: "chat"; title: string; chatId: string }
  | { id: string; kind: "note"; title: string; path: string }
  | { id: string; kind: "calculator"; title: string };

export const CHAT = "chat";
const START: LayoutNode = { kind: "split", direction: "row", sizes: [0.4, 0.6], children: [
  { kind: "group", id: "group-1", panels: [CHAT], active: CHAT },
  { kind: "split", direction: "column", sizes: [0.55, 0.45], children: [
    { kind: "group", id: "group-2", panels: ["plan", "ideas"], active: "plan" },
    { kind: "group", id: "group-3", panels: ["cost"], active: "cost" },
  ] },
] };

interface DockState {
  panels: Record<string, Panel>;
  layout: LayoutNode;
  /** The arrangement before the last one, valid only while the layout is still `after`. */
  undo: { before: LayoutNode; after: LayoutNode } | null;
  focused: string;
  phonePanel: string;
  chatCollapsed: boolean;
  /** The panel filling the desktop dock, if any. It is never saved with the layout. */
  maximized: string | null;
  calculators: Record<string, CalculatorState>;
  arrange: (layout: LayoutNode) => void;
  move: (panelId: string, side: Side, target: string) => void;
  show: (panelId: string) => void;
  undoLayout: () => void;
  collapseChat: (collapsed: boolean) => void;
  setControl: (panelId: string, control: string, value: number) => void;
}

export const useDock = create<DockState>((set, get) => ({
  panels: {
    chat: { id: CHAT, kind: "chat", title: "Chat", chatId: "chat_lisbon" },
    plan: { id: "plan", kind: "note", title: "Lisbon plan", path: "Lisbon plan.md" },
    ideas: { id: "ideas", kind: "note", title: "Ideas", path: "Ideas.md" },
    cost: { id: "cost", kind: "calculator", title: "Venue cost" },
  },
  layout: START,
  undo: null,
  focused: "plan",
  phonePanel: "plan",
  chatCollapsed: false,
  maximized: null,
  calculators: { cost: { recipe: VENUE_COST, values: defaultValues(VENUE_COST), revision: 1 } },
  arrange: layout => set(state => sameArrangement(state.layout, layout)
    ? { layout, undo: state.undo && { ...state.undo, after: layout } }
    : { layout, undo: { before: state.layout, after: layout } }),
  move: (panelId, side, target) => get().arrange(movePanel(get().layout, panelId, side, target)),
  show: panelId => {
    get().arrange(activate(get().layout, panelId));
    set(state => ({ focused: panelId, phonePanel: panelId, maximized: state.maximized === panelId ? panelId : null, chatCollapsed: panelId === CHAT ? false : state.chatCollapsed }));
  },
  undoLayout: () => set(state => state.undo && state.undo.after === state.layout ? { layout: state.undo.before, undo: null } : {}),
  collapseChat: chatCollapsed => set({ chatCollapsed }),
  setControl: (panelId, control, value) => set(state => {
    const calculator = state.calculators[panelId];
    if (!calculator) throw new Error("That calculator is not in this dock.");
    if (calculator.values[control] === value) return {};
    return { calculators: { ...state.calculators, [panelId]: { ...calculator, revision: calculator.revision + 1,
      values: setValue(calculator.recipe, calculator.values, control, value) } } };
  }),
}));

/** Collapsing the chat takes it out of the drawn layout only. The saved layout keeps its place. */
export function visibleLayout(layout: LayoutNode, chatCollapsed: boolean): LayoutNode {
  if (!chatCollapsed || panelsOf(layout).length < 2) return layout;
  const without = (node: LayoutNode): LayoutNode | undefined => {
    if (node.kind === "group") {
      const panels = node.panels.filter(id => id !== CHAT);
      return panels.length ? { ...node, panels, active: panels.includes(node.active) ? node.active : panels[0] ?? "" } : undefined;
    }
    const kept = node.children.map((child, index) => ({ child: without(child), size: node.sizes[index] ?? 0 }))
      .filter((entry): entry is { child: LayoutNode; size: number } => !!entry.child);
    const [only] = kept;
    if (kept.length < 2) return only?.child;
    const total = kept.reduce((sum, { size }) => sum + size, 0);
    return { ...node, children: kept.map(({ child }) => child), sizes: kept.map(({ size }) => size / total) };
  };
  return without(layout) ?? layout;
}
