// What this window draws from the saved layout. Dockview gets its input from here, and only groups, tabs and
// proportions are ever read back from it.
import { groupsOf, panelsOf, parseLayout, tabsLayout, type DockGroup, type DockLayout } from "@shared/dock-layout";
import type { SerializedDockview } from "dockview-react";

function filterPanels(node: DockLayout, keep: (id: string) => boolean): DockLayout | undefined {
  if (node.kind === "group") {
    const panels = node.panels.filter(keep);
    return panels.length ? { ...node, panels, active: panels.includes(node.active) ? node.active : panels[0] ?? "" } : undefined;
  }
  const kept = node.children.map((child, index) => ({ child: filterPanels(child, keep), size: node.sizes[index] ?? 0 }))
    .filter((entry): entry is { child: DockLayout; size: number } => !!entry.child);
  return kept.length < 2 ? kept[0]?.child : { ...node, children: kept.map(({ child }) => child), sizes: kept.map(({ size }) => size) };
}

/** Collapsing the chat takes it out of the drawing only. */
export const withoutChat = (layout: DockLayout, chat: string) => filterPanels(layout, id => id !== chat) ?? layout;

/** A tablet has room for two groups: the chat's own and one with everything else as tabs, showing the panel last used. */
export function twoGroups(layout: DockLayout, chat: string, focused: string | null): DockLayout {
  const groups = groupsOf(layout);
  if (groups.length <= 2) return layout;
  const first = groups.find(group => group.panels.includes(chat));
  if (!first) return tabsLayout(panelsOf(layout));
  const others = groups.filter(group => group !== first);
  const panels = others.flatMap(group => group.panels);
  return { kind: "split", direction: "row", sizes: [0.45, 0.55], children: [first, { kind: "group", id: "others", panels, active: focused && panels.includes(focused) ? focused : others[0]?.active ?? "" }] };
}

/** Puts a collapsed chat back beside panels that were rearranged without it. */
export function withChat(tree: DockLayout, layout: DockLayout, chat: string): DockLayout {
  const group: DockGroup = { kind: "group", id: groupsOf(layout).find(({ panels }) => panels.includes(chat))?.id ?? "group-chat", panels: [chat], active: chat };
  const taken = groupsOf(tree).some(({ id }) => id === group.id);
  return parseLayout({ kind: "split", direction: "row", sizes: [0.35, 0.65], children: [taken ? { ...group, id: "group-chat" } : group, tree] }, panelsOf(layout));
}

type GridNode = SerializedDockview["grid"]["root"];

/** Dockview alternates directions at each level, which is what a saved tree already does. */
export function toDockview(root: DockLayout, width: number, height: number, focused: string | null): SerializedDockview {
  const direction = root.kind === "split" ? root.direction : "row";
  const draw = (node: DockLayout, w: number, h: number, parent: "row" | "column"): GridNode => {
    const size = Math.round(parent === "row" ? w : h);
    if (node.kind === "group") return { type: "leaf", size, data: { id: node.id, views: [...node.panels], activeView: node.active } };
    const total = node.sizes.reduce((sum, part) => sum + part, 0) || 1;
    return { type: "branch", size, data: node.children.map((child, index) => {
      const part = (node.sizes[index] ?? 0) / total;
      return draw(child, node.direction === "row" ? w * part : w, node.direction === "column" ? h * part : h, node.direction);
    }) };
  };
  const drawn = draw(root, width, height, direction === "row" ? "column" : "row");
  const activeGroup = focused ? groupsOf(root).find(group => group.panels.includes(focused))?.id : undefined;
  return {
    grid: {
      root: drawn.type === "branch" ? drawn : { type: "branch", size: Math.round(height), data: [{ ...drawn, size: Math.round(width) }] },
      width, height, orientation: (direction === "row" ? "HORIZONTAL" : "VERTICAL") as SerializedDockview["grid"]["orientation"],
    },
    panels: Object.fromEntries(panelsOf(root).map(id => [id, { id, contentComponent: "panel", title: id }])),
    ...(activeGroup ? { activeGroup } : {}),
  };
}

export function fromDockview(saved: SerializedDockview, panels: readonly string[]): DockLayout | undefined {
  const read = (node: GridNode, direction: "row" | "column"): unknown => {
    if (node.type === "leaf") {
      const { id, views, activeView } = node.data as { id: string; views: string[]; activeView?: string };
      return { kind: "group", id, panels: views, active: activeView ?? views[0] };
    }
    const nodes = (node.data as GridNode[]).filter(child => child.type !== "leaf" || (child.data as { views: string[] }).views.length > 0);
    if (nodes.length === 1 && nodes[0]) return read(nodes[0], direction === "row" ? "column" : "row");
    return { kind: "split", direction, children: nodes.map(child => read(child, direction === "row" ? "column" : "row")), sizes: nodes.map(child => Math.max(1, child.size ?? 1)) };
  };
  try {
    return parseLayout(read(saved.grid.root, saved.grid.orientation === "HORIZONTAL" ? "row" : "column"), panels);
  } catch {
    // Dockview can report a half-finished arrangement while it is redrawing. The next one replaces it.
    return undefined;
  }
}
