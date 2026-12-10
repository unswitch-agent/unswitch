import type { GraphBlock, VisualHue } from "@shared/types";
import { useId, useMemo } from "react";
import { computeGraphLayout, edgeLabelPill, graphViewBox, truncateGraphText } from "./graphLayout";
import { resolveSwatch } from "./palette";

export function NodeGraph({ block, theme }: { block: GraphBlock; theme?: VisualHue }) {
  const uid = useId().replace(/:/g, "");
  const markerId = `vgraph-arrow-${uid}`;
  const layout = useMemo(() => computeGraphLayout(block), [block]);
  const { viewX, viewY, viewW, viewH } = graphViewBox(block.direction, layout);

  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-sunken/60 p-2">
      <svg
        viewBox={`${viewX} ${viewY} ${viewW} ${viewH}`}
        width={viewW}
        height={viewH}
        className="mx-auto block h-auto max-w-full"
        style={{ minWidth: `${Math.min(viewW, 320)}px` }}
        role="img"
        aria-label={block.title || "Flow graph"}
      >
        <defs>
          <marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
            <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--ink-3)" />
          </marker>
        </defs>

        {/* Directed edges */}
        {layout.edges.map((e, i) => (
          <g key={`${i}:${e.edge.from}->${e.edge.to}`}>
            <path
              d={e.path}
              fill="none"
              stroke="var(--ink-3)"
              strokeWidth={1.6}
              strokeDasharray={e.isBackEdge ? "4 3" : undefined}
              markerEnd={`url(#${markerId})`}
            />
            {e.edge.label && (() => {
              const pill = edgeLabelPill(e, e.edge.label);
              return (
                <g>
                  <rect x={pill.x} y={pill.y} width={pill.width} height={18} rx={9} fill="var(--surface)" stroke="var(--line)" strokeWidth={1} />
                  <text x={e.labelX} y={e.labelY + 3.5} textAnchor="middle" fontSize="10" fontWeight="500" fill="var(--ink-2)">
                    {pill.text}
                  </text>
                </g>
              );
            })()}
          </g>
        ))}

        {/* Nodes */}
        {layout.nodes.map((item) => {
          const { node, x, y, width, height } = item;
          const hasTint = Boolean(node.hue || (node.tone && node.tone !== "neutral"));
          const swatch = resolveSwatch({ hue: node.hue, tone: node.tone, fallbackHue: theme });
          const centerX = x + width / 2;

          return (
            <g key={node.id}>
              <rect
                x={x}
                y={y}
                width={width}
                height={height}
                rx={12}
                fill={hasTint ? swatch.soft : "var(--surface)"}
                stroke={hasTint ? swatch.border : "var(--line-strong)"}
                strokeWidth={1.4}
              />
              {/* Subtle top/left accent pill */}
              <rect x={x + 1} y={y + 8} width={3.5} height={height - 16} rx={2} fill={hasTint ? swatch.solid : "var(--accent)"} />
              <text
                x={centerX + 2}
                y={node.detail ? y + 23 : y + height / 2 + 4.5}
                textAnchor="middle"
                fontSize="12"
                fontWeight="600"
                fill="var(--ink)"
              >
                {truncateGraphText(node.label, 21)}
              </text>
              {node.detail && (
                <text x={centerX + 2} y={y + 42} textAnchor="middle" fontSize="10.5" fill="var(--ink-2)">
                  {truncateGraphText(node.detail, 24)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
