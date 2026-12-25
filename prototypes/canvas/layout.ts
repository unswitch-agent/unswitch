// Unswitch's own layout tree. Dockview draws it on a desktop and the phone view reads it directly.
// Nothing Dockview saves is ever stored.
import type { SerializedDockview } from "dockview-react";

export interface Group { kind: "group"; id: string; panels: string[]; active: string }
export interface Split { kind: "split"; direction: "row" | "column"; children: LayoutNode[]; sizes: number[] }
export type LayoutNode = Group | Split;
export type Side = "left" | "right" | "above" | "below" | "tabs";

export function groupsOf(node: LayoutNode): Group[] {
  return node.kind === "group" ? [node] : node.children.flatMap(groupsOf);
}
export const panelsOf = (node: LayoutNode) => groupsOf(node).flatMap(group => group.panels);

const share = (sizes: number[]) => {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return sizes.map(size => total > 0 ? size / total : 1 / sizes.length);
};

/** Drops empty groups, unwraps splits with one child and joins a split inside another of the same direction. */
function tidy(node: LayoutNode): LayoutNode | undefined {
  if (node.kind === "group") return node.panels.length ? node : undefined;
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, index) => {
    const kept = tidy(child);
    const size = node.sizes[index] ?? 0;
    if (!kept) return;
    if (kept.kind === "split" && kept.direction === node.direction) {
      children.push(...kept.children);
      sizes.push(...kept.sizes.map(inner => inner * size));
    } else {
      children.push(kept);
      sizes.push(size);
    }
  });
  const [only] = children;
  return children.length > 1 ? { ...node, children, sizes: share(sizes) } : only;
}

const mapGroups = (node: LayoutNode, change: (group: Group) => LayoutNode): LayoutNode =>
  node.kind === "group" ? change(node) : { ...node, children: node.children.map(child => mapGroups(child, change)) };

export function activate(root: LayoutNode, panelId: string): LayoutNode {
  return mapGroups(root, group => group.panels.includes(panelId) ? { ...group, active: panelId } : group);
}

/** Puts a panel beside another one or into its tabs. Every arrangement can be reached with this one operation. */
export function movePanel(root: LayoutNode, panelId: string, side: Side, targetPanelId: string): LayoutNode {
  const panels = panelsOf(root);
  if (!panels.includes(panelId) || !panels.includes(targetPanelId)) throw new Error("That panel is not in this dock.");
  if (panelId === targetPanelId) return root;
  const ids = new Set(groupsOf(root).map(group => group.id));
  let next = 1;
  while (ids.has(`group-${next}`)) next++;
  const moved = mapGroups(root, group => {
    const rest = group.panels.filter(id => id !== panelId);
    const active = group.active === panelId ? rest[Math.max(0, group.panels.indexOf(panelId) - 1)] ?? "" : group.active;
    const target: Group = { ...group, panels: rest, active };
    if (!rest.includes(targetPanelId)) return target;
    if (side === "tabs") return { ...target, panels: [...rest, panelId], active: panelId };
    const added: Group = { kind: "group", id: `group-${next}`, panels: [panelId], active: panelId };
    const first = side === "left" || side === "above";
    return { kind: "split", direction: side === "left" || side === "right" ? "row" : "column",
      children: first ? [added, target] : [target, added], sizes: [0.5, 0.5] };
  });
  return tidy(moved) ?? root;
}

/** True when only the open tabs differ, which is not a rearrangement and has nothing to undo. */
export function sameArrangement(a: LayoutNode, b: LayoutNode): boolean {
  if (a.kind === "group") return b.kind === "group" && a.panels.join("\n") === b.panels.join("\n");
  return b.kind === "split" && a.direction === b.direction && a.children.length === b.children.length &&
    a.children.every((child, index) => sameArrangement(child, b.children[index] ?? child) && Math.abs((a.sizes[index] ?? 0) - (b.sizes[index] ?? 0)) < 0.01);
}

type GridNode = SerializedDockview["grid"]["root"];
type Titles = Record<string, string>;

/** Dockview alternates directions at each level, which is what a tidy tree already does. */
export function toDockview(root: LayoutNode, width: number, height: number, titles: Titles, active?: string): SerializedDockview {
  const direction = root.kind === "split" ? root.direction : "row";
  const draw = (node: LayoutNode, w: number, h: number, parent: "row" | "column"): GridNode => {
    const size = Math.round(parent === "row" ? w : h);
    if (node.kind === "group") return { type: "leaf", size, data: { id: node.id, views: [...node.panels], activeView: node.active } };
    return { type: "branch", size, data: node.children.map((child, index) => {
      const part = node.sizes[index] ?? 0;
      return draw(child, node.direction === "row" ? w * part : w, node.direction === "column" ? h * part : h, node.direction);
    }) };
  };
  const drawn = draw(root, width, height, direction === "row" ? "column" : "row");
  const activeGroup = active ? groupsOf(root).find(group => group.panels.includes(active))?.id : undefined;
  return {
    grid: {
      root: drawn.type === "branch" ? drawn : { type: "branch", size: Math.round(height), data: [{ ...drawn, size: Math.round(width) }] },
      width, height, orientation: (direction === "row" ? "HORIZONTAL" : "VERTICAL") as SerializedDockview["grid"]["orientation"],
    },
    panels: Object.fromEntries(panelsOf(root).map(id => [id, { id, contentComponent: "panel", title: titles[id] ?? id }])),
    ...(activeGroup ? { activeGroup } : {}),
  };
}

/** Reads back only groups, tabs and proportions. Anything else Dockview reports is dropped. */
export function fromDockview(saved: SerializedDockview): LayoutNode | undefined {
  const read = (node: GridNode, direction: "row" | "column"): LayoutNode => {
    if (node.type === "leaf") {
      const { id, views, activeView } = node.data as { id: string; views: string[]; activeView?: string };
      return { kind: "group", id, panels: [...views], active: activeView ?? views[0] ?? "" };
    }
    const nodes = node.data as GridNode[];
    return { kind: "split", direction, children: nodes.map(child => read(child, direction === "row" ? "column" : "row")),
      sizes: share(nodes.map(child => child.size ?? 0)) };
  };
  return tidy(read(saved.grid.root, saved.grid.orientation === "HORIZONTAL" ? "row" : "column"));
}
