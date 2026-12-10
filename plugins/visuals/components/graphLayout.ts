// Deterministic, cycle-safe layered graph layout for GraphBlock (TB and LR directions).
// Pure TypeScript with zero DOM/React dependencies so it is directly unit-testable.

import type { GraphBlock, GraphEdge, GraphNode } from "../../../shared/types/visual.ts";

export interface PositionedNode {
  node: GraphNode;
  layer: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PositionedEdge {
  edge: GraphEdge;
  path: string;
  labelX: number;
  labelY: number;
  isBackEdge: boolean;
}

export interface GraphLayout {
  width: number;
  height: number;
  nodes: PositionedNode[];
  edges: PositionedEdge[];
}

const NODE_W_TB = 168;
const NODE_W_LR = 164;
const NODE_H_SINGLE = 46;
const NODE_H_DETAIL = 62;
const GAP_X = 28;
const GAP_Y = 42;
const GAP_LAYER_LR = 54;
const PAD = 18;

/** Assigns every node a finite layer >= 0, safely breaking any cycles in O(V + E). */
function assignLayers(nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
  const out = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const n of nodes) {
    out.set(n.id, []);
    inDeg.set(n.id, 0);
  }
  for (const e of edges) {
    if (e.from === e.to) continue;
    out.get(e.from)?.push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const remaining = new Set(nodes.map((n) => n.id));
  const queue: string[] = [];

  for (const n of nodes) {
    if ((inDeg.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
      layer.set(n.id, 0);
    }
  }

  const drain = () => {
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (!remaining.has(curr)) continue;
      remaining.delete(curr);
      const currLayer = layer.get(curr) ?? 0;
      for (const next of out.get(curr) ?? []) {
        if (!remaining.has(next)) continue;
        const nextLayer = Math.max(layer.get(next) ?? 0, currLayer + 1);
        layer.set(next, nextLayer);
        const deg = (inDeg.get(next) ?? 1) - 1;
        inDeg.set(next, deg);
        if (deg <= 0) queue.push(next);
      }
    }
  };

  drain();

  // Break remaining cycles deterministically in node declaration order.
  while (remaining.size > 0) {
    let pick: string | undefined;
    for (const n of nodes) {
      if (remaining.has(n.id)) {
        pick = n.id;
        break;
      }
    }
    if (!pick) break;
    const assigned = layer.get(pick) ?? 0;
    layer.set(pick, assigned);
    queue.push(pick);
    drain();
  }

  return layer;
}

export function truncateGraphText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function graphViewBox(direction: GraphBlock["direction"] | undefined, layout: GraphLayout): {
  viewX: number;
  viewY: number;
  viewW: number;
  viewH: number;
} {
  const dir = direction ?? "TB";
  const hasBackEdge = layout.edges.some((e) => e.isBackEdge);
  return {
    viewX: 0,
    viewY: hasBackEdge && dir === "LR" ? -20 : 0,
    viewW: layout.width + (hasBackEdge && dir === "TB" ? 42 : 0),
    viewH: layout.height + (hasBackEdge && dir === "LR" ? 20 : 0),
  };
}

export function edgeLabelPill(edge: PositionedEdge, label: string): {
  x: number;
  y: number;
  width: number;
  text: string;
} {
  return {
    x: edge.labelX - Math.min(54, label.length * 3.3 + 8),
    y: edge.labelY - 9,
    width: Math.min(108, label.length * 6.6 + 16),
    text: truncateGraphText(label, 16),
  };
}

export function computeGraphLayout(block: Pick<GraphBlock, "direction" | "nodes" | "edges">): GraphLayout {
  const { direction, nodes, edges } = block;
  if (!nodes.length) return { width: 240, height: 100, nodes: [], edges: [] };

  const layers = assignLayers(nodes, edges);
  const byLayer = new Map<number, GraphNode[]>();
  let maxLayer = 0;

  for (const n of nodes) {
    const l = layers.get(n.id) ?? 0;
    maxLayer = Math.max(maxLayer, l);
    const bucket = byLayer.get(l) ?? [];
    bucket.push(n);
    byLayer.set(l, bucket);
  }

  const isLR = direction === "LR";
  const nodeW = isLR ? NODE_W_LR : NODE_W_TB;
  const positioned: PositionedNode[] = [];
  const byId = new Map<string, PositionedNode>();

  if (!isLR) {
    // Top-to-Bottom: each layer is a horizontal row centered against the widest row.
    const rowWidths: number[] = [];
    const rowHeights: number[] = [];
    for (let l = 0; l <= maxLayer; l++) {
      const row = byLayer.get(l) ?? [];
      rowWidths[l] = row.length ? row.length * nodeW + (row.length - 1) * GAP_X : 0;
      rowHeights[l] = row.reduce((h, n) => Math.max(h, n.detail ? NODE_H_DETAIL : NODE_H_SINGLE), NODE_H_SINGLE);
    }
    const maxW = Math.max(nodeW, ...rowWidths);
    let yCursor = PAD;

    for (let l = 0; l <= maxLayer; l++) {
      const row = byLayer.get(l) ?? [];
      if (!row.length) continue;
      const startX = PAD + (maxW - rowWidths[l]) / 2;
      const rowH = rowHeights[l];
      row.forEach((node, idx) => {
        const h = node.detail ? NODE_H_DETAIL : NODE_H_SINGLE;
        const item: PositionedNode = {
          node,
          layer: l,
          order: idx,
          x: startX + idx * (nodeW + GAP_X),
          y: yCursor + (rowH - h) / 2,
          width: nodeW,
          height: h,
        };
        positioned.push(item);
        byId.set(node.id, item);
      });
      yCursor += rowH + GAP_Y;
    }

    const totalW = Math.round(maxW + PAD * 2);
    const totalH = Math.round(Math.max(100, yCursor - GAP_Y + PAD));
    const laidEdges = buildEdges(edges, byId, false);
    return { width: totalW, height: totalH, nodes: positioned, edges: laidEdges };
  }

  // Left-to-Right: each layer is a vertical column centered against the tallest column.
  const colHeights: number[] = [];
  for (let l = 0; l <= maxLayer; l++) {
    const col = byLayer.get(l) ?? [];
    const h = col.reduce((sum, n, i) => sum + (n.detail ? NODE_H_DETAIL : NODE_H_SINGLE) + (i > 0 ? 18 : 0), 0);
    colHeights[l] = h;
  }
  const maxH = Math.max(NODE_H_DETAIL, ...colHeights);
  let xCursor = PAD;

  for (let l = 0; l <= maxLayer; l++) {
    const col = byLayer.get(l) ?? [];
    if (!col.length) continue;
    let yCursor = PAD + (maxH - colHeights[l]) / 2;
    col.forEach((node, idx) => {
      const h = node.detail ? NODE_H_DETAIL : NODE_H_SINGLE;
      const item: PositionedNode = {
        node,
        layer: l,
        order: idx,
        x: xCursor,
        y: yCursor,
        width: nodeW,
        height: h,
      };
      positioned.push(item);
      byId.set(node.id, item);
      yCursor += h + 18;
    });
    xCursor += nodeW + GAP_LAYER_LR;
  }

  const totalW = Math.round(Math.max(240, xCursor - GAP_LAYER_LR + PAD));
  const totalH = Math.round(maxH + PAD * 2);
  const laidEdges = buildEdges(edges, byId, true);
  return { width: totalW, height: totalH, nodes: positioned, edges: laidEdges };
}

function buildEdges(edges: GraphEdge[], byId: Map<string, PositionedNode>, isLR: boolean): PositionedEdge[] {
  const out: PositionedEdge[] = [];
  for (const edge of edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b) continue;

    if (edge.from === edge.to) {
      // Self-loop on the right side of the node.
      const x = a.x + a.width;
      const y1 = a.y + a.height * 0.3;
      const y2 = a.y + a.height * 0.72;
      out.push({
        edge,
        path: `M ${x} ${y1} C ${x + 34} ${y1 - 14}, ${x + 34} ${y2 + 14}, ${x} ${y2}`,
        labelX: x + 28,
        labelY: (y1 + y2) / 2,
        isBackEdge: true,
      });
      continue;
    }

    const isBackEdge = b.layer <= a.layer;

    if (!isLR) {
      if (isBackEdge) {
        // Curve gracefully around the right edge for cycles / lateral jumps.
        const x1 = a.x + a.width;
        const y1 = a.y + a.height / 2;
        const x2 = b.x + b.width;
        const y2 = b.y + b.height / 2;
        const cx = Math.max(x1, x2) + 34;
        out.push({
          edge,
          path: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
          labelX: cx - 4,
          labelY: (y1 + y2) / 2,
          isBackEdge: true,
        });
      } else {
        const x1 = a.x + a.width / 2;
        const y1 = a.y + a.height;
        const x2 = b.x + b.width / 2;
        const y2 = b.y;
        const midY = (y1 + y2) / 2;
        out.push({
          edge,
          path: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: midY,
          isBackEdge: false,
        });
      }
    } else if (isBackEdge) {
      // Curve gently over the top edge for cycles in LR mode.
      const x1 = a.x + a.width / 2;
      const y1 = a.y;
      const x2 = b.x + b.width / 2;
      const y2 = b.y;
      const cy = Math.min(y1, y2) - 26;
      out.push({
        edge,
        path: `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`,
        labelX: (x1 + x2) / 2,
        labelY: cy + 2,
        isBackEdge: true,
      });
    } else {
      const x1 = a.x + a.width;
      const y1 = a.y + a.height / 2;
      const x2 = b.x;
      const y2 = b.y + b.height / 2;
      const midX = (x1 + x2) / 2;
      out.push({
        edge,
        path: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
        labelX: midX,
        labelY: (y1 + y2) / 2 - 6,
        isBackEdge: false,
      });
    }
  }
  return out;
}
