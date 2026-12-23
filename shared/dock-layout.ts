// How panels are arranged in a Canvas dock. This tree is what gets saved. The desktop view draws it
// with Dockview and the phone view reads it directly, so nothing Dockview produces is ever stored.
import { isRecord } from "./record.ts";

export interface DockGroup { kind: "group"; id: string; panels: string[]; active: string }
export interface DockSplit { kind: "split"; direction: "row" | "column"; children: DockLayout[]; sizes: number[] }
export type DockLayout = DockGroup | DockSplit;
export const DOCK_SIDES = ["left", "right", "above", "below", "tabs"] as const;
export type DockSide = (typeof DOCK_SIDES)[number];

export function groupsOf(node: DockLayout): DockGroup[] {
  return node.kind === "group" ? [node] : node.children.flatMap(groupsOf);
}
export const panelsOf = (node: DockLayout) => groupsOf(node).flatMap(group => group.panels);

const share = (sizes: number[]) => {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return sizes.map(size => total > 0 ? size / total : 1 / sizes.length);
};

/** Drops empty groups, unwraps splits with one child and joins a split inside another of the same direction. */
function tidy(node: DockLayout): DockLayout | undefined {
  if (node.kind === "group") return node.panels.length ? node : undefined;
  const children: DockLayout[] = [];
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

const mapGroups = (node: DockLayout, change: (group: DockGroup) => DockLayout): DockLayout =>
  node.kind === "group" ? change(node) : { ...node, children: node.children.map(child => mapGroups(child, change)) };

export function activatePanel(root: DockLayout, panelId: string): DockLayout {
  return mapGroups(root, group => group.panels.includes(panelId) ? { ...group, active: panelId } : group);
}

function without(group: DockGroup, panelId: string): DockGroup {
  const at = group.panels.indexOf(panelId);
  if (at < 0) return group;
  const panels = group.panels.filter(id => id !== panelId);
  return { ...group, panels, active: group.active === panelId ? panels[Math.max(0, at - 1)] ?? "" : group.active };
}

function newGroupId(root: DockLayout): string {
  const ids = new Set(groupsOf(root).map(group => group.id));
  let next = 1;
  while (ids.has(`group-${next}`)) next++;
  return `group-${next}`;
}

/** Gives a new group as much room as the average of its row or column, taken from all of them and not just its neighbor. */
function fairShare(node: DockLayout, groupId: string, neighbor: 1 | -1): DockLayout {
  if (node.kind === "group") return node;
  const at = node.children.findIndex(child => child.kind === "group" && child.id === groupId);
  if (at < 0) return { ...node, children: node.children.map(child => fairShare(child, groupId, neighbor)) };
  const part = 1 / node.children.length;
  const added = node.sizes[at] ?? 0;
  return { ...node, sizes: node.sizes.map((size, index) => index === at ? part : (index === at + neighbor ? size + added : size) * (1 - part)) };
}

/** Puts a panel, new or already here, beside another one or into its tabs. */
export function placePanel(root: DockLayout, panelId: string, side: DockSide, targetPanelId: string): DockLayout {
  const here = panelsOf(root);
  if (!here.includes(targetPanelId)) throw new Error("That panel is not in this dock.");
  if (panelId === targetPanelId) return root;
  const id = newGroupId(root);
  const placed = mapGroups(root, group => {
    const target = without(group, panelId);
    if (!target.panels.includes(targetPanelId)) return target;
    if (side === "tabs") return { ...target, panels: [...target.panels, panelId], active: panelId };
    const added: DockGroup = { kind: "group", id, panels: [panelId], active: panelId };
    const first = side === "left" || side === "above";
    return { kind: "split", direction: side === "left" || side === "right" ? "row" : "column",
      children: first ? [added, target] : [target, added], sizes: [0.5, 0.5] };
  });
  const next = tidy(placed) ?? root;
  return here.includes(panelId) || side === "tabs" ? next : fairShare(next, id, side === "left" || side === "above" ? 1 : -1);
}

export function removePanel(root: DockLayout, panelId: string): DockLayout {
  return tidy(mapGroups(root, group => without(group, panelId))) ?? root;
}

/** True when only the open tabs differ, which is not a rearrangement and has nothing to undo. */
export function sameArrangement(a: DockLayout, b: DockLayout): boolean {
  if (a.kind === "group") return b.kind === "group" && a.panels.join("\n") === b.panels.join("\n");
  return b.kind === "split" && a.direction === b.direction && a.children.length === b.children.length &&
    a.children.every((child, index) => sameArrangement(child, b.children[index] ?? child) && Math.abs((a.sizes[index] ?? 0) - (b.sizes[index] ?? 0)) < 0.01);
}

export function renamePanels(root: DockLayout, ids: ReadonlyMap<string, string>): DockLayout {
  const to = (id: string) => ids.get(id) ?? id;
  return mapGroups(root, group => ({ ...group, panels: group.panels.map(to), active: to(group.active) }));
}

/** One group of tabs, for a saved arrangement that cannot be read. */
export const tabsLayout = (panels: string[]): DockLayout => ({ kind: "group", id: "group-1", panels, active: panels[0] ?? "" });

const MAX_DEPTH = 8;

/** Accepts only a tree that shows each of these panels exactly once. */
export function parseLayout(value: unknown, panels: readonly string[]): DockLayout {
  const wrong = () => new Error("That layout is not valid.");
  const groupIds = new Set<string>();
  const read = (node: unknown, depth: number): DockLayout => {
    if (!isRecord(node) || depth > MAX_DEPTH) throw wrong();
    if (node.kind === "group") {
      const { id, panels: list, active, ...rest } = node;
      if (Object.keys(rest).join() !== "kind" || typeof id !== "string" || !/^[\w-]{1,40}$/.test(id) || groupIds.has(id) ||
        !Array.isArray(list) || !list.length || !list.every((item): item is string => typeof item === "string") ||
        typeof active !== "string" || !list.includes(active)) throw wrong();
      groupIds.add(id);
      return { kind: "group", id, panels: list, active };
    }
    const { kind, direction, children, sizes, ...rest } = node;
    if (kind !== "split" || Object.keys(rest).length || (direction !== "row" && direction !== "column") ||
      !Array.isArray(children) || children.length < 2 || !Array.isArray(sizes) || sizes.length !== children.length ||
      !sizes.every((size): size is number => typeof size === "number" && Number.isFinite(size) && size > 0)) throw wrong();
    return { kind, direction, children: children.map(child => read(child, depth + 1)), sizes: share(sizes) };
  };
  const tree = read(value, 0);
  const shown = panelsOf(tree);
  if (shown.length !== panels.length || new Set(shown).size !== shown.length || !shown.every(id => panels.includes(id))) throw wrong();
  return tidy(tree) ?? tree;
}
