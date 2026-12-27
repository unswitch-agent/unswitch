import { Button, cn, EmptyState } from "@/design/ui";
import { api } from "@/lib/api";
import { shortDate } from "@/lib/format";
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { attempt, useApp } from "@/lib/store";
import type { EntityType, Memory, MemoryEntity, MemoryGraph } from "@shared/types";
import { Share2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";

const W = 820;
const H = 540;

const TYPE: Record<EntityType, { labelKey: MessageKey; hue: string }> = {
  person: { labelKey: "memory.map.type.person", hue: "#1f6feb" },
  organization: { labelKey: "memory.map.type.organization", hue: "#7b3f86" },
  project: { labelKey: "memory.map.type.project", hue: "#b9562f" },
  place: { labelKey: "memory.map.type.place", hue: "#2a7a4c" },
  event: { labelKey: "memory.map.type.event", hue: "#b06a12" },
  topic: { labelKey: "memory.map.type.topic", hue: "#3d7f8f" },
  thing: { labelKey: "memory.map.type.thing", hue: "#5c6a82" },
};

interface Point {
  x: number;
  y: number;
}

/** Each round compares every pair of entries, so a large map gets fewer of them. */
const rounds = (entries: number) => Math.max(40, Math.min(260, Math.round(4_000_000 / (entries * entries))));

function layout({ entities, relations }: MemoryGraph): Map<string, Point> {
  const n = entities.length;
  const x = new Float64Array(n), y = new Float64Array(n), moveX = new Float64Array(n), moveY = new Float64Array(n);
  const place = new Map(entities.map((entity, i) => [entity.id, i]));
  const self = place.get("self");
  entities.forEach(({ id }, i) => {
    let seed = 0;
    for (const ch of id) seed = (seed * 31 + ch.charCodeAt(0)) % 9973;
    const angle = (i / Math.max(n, 1)) * Math.PI * 2 + (seed % 100) / 100;
    const radius = i === self ? 0 : 120 + (seed % 140);
    x[i] = W / 2 + Math.cos(angle) * radius;
    y[i] = H / 2 + Math.sin(angle) * radius * 0.7;
  });
  const links = relations.flatMap(({ from, to }) => {
    const a = place.get(from), b = place.get(to);
    return a === undefined || b === undefined ? [] : [[a, b] as const];
  });
  const k = Math.sqrt((W * H) / Math.max(n, 1)) * 0.62;
  const steps = rounds(n);
  for (let step = 0; step < steps; step++) {
    const heat = 14 * (1 - step / steps) + 0.4;
    moveX.fill(0);
    moveY.fill(0);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = x[i] - x[j] || 0.01;
        const dy = y[i] - y[j] || 0.01;
        const f = (k * k) / Math.max(dx * dx + dy * dy, 64);
        moveX[i] += dx * f;
        moveY[i] += dy * f;
        moveX[j] -= dx * f;
        moveY[j] -= dy * f;
      }
    }
    for (const [a, b] of links) {
      const dx = x[a] - x[b];
      const dy = y[a] - y[b];
      const f = (Math.max(Math.hypot(dx, dy), 1) / k / 2.2) * 0.5;
      moveX[a] -= dx * f;
      moveY[a] -= dy * f;
      moveX[b] += dx * f;
      moveY[b] += dy * f;
    }
    for (let i = 0; i < n; i++) {
      if (i === self) continue;
      const mx = moveX[i] + (W / 2 - x[i]) * 0.012;
      const my = moveY[i] + (H / 2 - y[i]) * 0.02;
      const len = Math.max(Math.hypot(mx, my), 0.01);
      x[i] = Math.min(W - 70, Math.max(70, x[i] + (mx / len) * Math.min(len, heat)));
      y[i] = Math.min(H - 44, Math.max(36, y[i] + (my / len) * Math.min(len, heat)));
    }
  }
  return new Map(entities.map(({ id }, i) => [id, { x: x[i], y: y[i] }]));
}

/** The map is sent again with every change to a memory. Its places are worked out anew only when what it joins has changed. */
function useLayout(graph: MemoryGraph): Map<string, Point> {
  const kept = useRef<{ graph: MemoryGraph; shape: string; places: Map<string, Point> } | null>(null);
  if (kept.current?.graph !== graph) {
    const shape = JSON.stringify([graph.entities.map((e) => e.id), graph.relations.map((r) => [r.from, r.to])]);
    kept.current = { graph, shape, places: kept.current?.shape === shape ? kept.current.places : layout(graph) };
  }
  return kept.current.places;
}

const tint = (hue: string, strength: number) => `color-mix(in oklab, ${hue} ${strength}%, var(--surface))`;

function AboutPanel({ entity, graph, memories, onPick }: { entity: MemoryEntity; graph: MemoryGraph; memories: Memory[]; onPick: (id: string) => void }) {
  const t = useT();
  const locale = useLocale();
  const chats = useApp((s) => s.chats);
  const name = (id: string) => graph.entities.find((e) => e.id === id)?.name ?? t("memory.map.something");
  const notes = memories.filter((m) => m.entities?.includes(entity.id));
  const links = graph.relations.filter((r) => r.from === entity.id || r.to === entity.id);

  return (
    <section aria-label={t("memory.map.aboutAria", { name: entity.name })} className="rounded-2xl bg-surface p-4 sm:p-5">
      <p className="kicker">{t((TYPE[entity.type] ?? TYPE.thing).labelKey)}</p>
      <h3 className="mt-1 text-lg font-bold tracking-tight text-ink">{entity.name}</h3>

      {links.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {links.map((r) => {
            const other = r.from === entity.id ? r.to : r.from;
            return (
              <li key={r.id}>
                <button type="button" onClick={() => onPick(other)} className="min-h-8 rounded-md bg-sunken px-3 py-1 text-left text-[0.875rem] text-ink-2 hover:bg-hover hover:text-ink">
                  {r.from === entity.id ? (
                    <>
                      {r.label} <span className="font-semibold text-ink">{name(other)}</span>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-ink">{name(other)}</span> {r.label}
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <h4 className="mt-4 text-[0.875rem] font-semibold text-ink-2">
        {entity.id === "self" ? t("memory.map.notesAboutYou") : t("memory.map.notesAbout", { name: entity.name })}
      </h4>
      <ul className="mt-2 divide-y divide-line">
        {notes.map((m) => (
          <li key={m.id} className="flex items-start gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className={cn("text-[0.9375rem] leading-relaxed", m.outdated ? "text-ink-3 line-through decoration-line-strong" : "text-ink")}>{m.text}</p>
              <p className="mt-0.5 text-xs text-ink-3">
                {m.origin === "stated" ? t("memory.row.youSaid") : t("memory.row.inferred")} · {shortDate(m.updatedAt, locale)}
                {m.sourceChatId && chats.some((c) => c.id === m.sourceChatId) && (
                  <>
                    {" · "}
                    <Link to={`/chat/${m.sourceChatId}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                      {m.sourceLabel.replace(/^Chat: /, "")}
                    </Link>
                  </>
                )}
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void attempt(() => api.deleteMemory(m.id))}>
              {t("memory.row.forget")}
            </Button>
          </li>
        ))}
        {notes.length === 0 && <li className="py-2.5 text-sm text-ink-3">{t("memory.map.noDirectNotes")}</li>}
      </ul>
    </section>
  );
}

export function MemoryMap() {
  const t = useT();
  const graph = useApp((s) => s.graph);
  const memories = useApp((s) => s.memories);
  const [picked, setPicked] = useState<string | null>(null);
  const pos = useLayout(graph);
  const outdated = useMemo(() => new Set(memories.filter((m) => m.outdated).map((m) => m.id)), [memories]);
  const degree = useMemo(() => {
    const d = new Map<string, number>();
    for (const r of graph.relations) {
      d.set(r.from, (d.get(r.from) ?? 0) + 1);
      d.set(r.to, (d.get(r.to) ?? 0) + 1);
    }
    return d;
  }, [graph]);

  if (graph.entities.length === 0) {
    return (
      <EmptyState icon={<Share2 className="size-5" />} title={t("memory.map.emptyTitle")}>
        {t("memory.map.emptyBody")}
      </EmptyState>
    );
  }

  const selected = graph.entities.find((e) => e.id === picked) ?? null;
  const near = new Set<string>(selected ? [selected.id, ...graph.relations.filter((r) => r.from === selected.id || r.to === selected.id).flatMap((r) => [r.from, r.to])] : []);
  const showAllLabels = graph.relations.length <= 14;
  const types = [...new Set(graph.entities.map((e) => e.type))];

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-2xl bg-surface">
        <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full select-none" role="group" aria-label={t("memory.map.svgAria")}>
          {graph.relations.map((r) => {
            const a = pos.get(r.from);
            const b = pos.get(r.to);
            if (!a || !b) return null;
            const active = selected ? r.from === selected.id || r.to === selected.id : false;
            const faded = selected && !active;
            return (
              <g key={r.id} opacity={faded ? 0.18 : 1}>
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={active ? "var(--accent)" : "var(--line-strong)"} strokeWidth={active ? 1.8 : 1.2} strokeDasharray={outdated.has(r.memoryId) ? "4 4" : undefined} />
                {(showAllLabels || active) && (
                  <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 4} textAnchor="middle" fontSize="11" fill="var(--ink-3)" stroke="var(--surface)" strokeWidth="4" paintOrder="stroke">
                    {r.label.length > 26 ? `${r.label.slice(0, 25)}…` : r.label}
                  </text>
                )}
              </g>
            );
          })}
          {graph.entities.map((e) => {
            const p = pos.get(e.id);
            if (!p) return null;
            const isSelf = e.id === "self";
            const radius = isSelf ? 24 : 11 + Math.min(degree.get(e.id) ?? 0, 6) * 1.6;
            const info = TYPE[e.type] ?? TYPE.thing;
            const hue = info.hue;
            const faded = selected && !near.has(e.id);
            const isPicked = picked === e.id;
            return (
              <g
                key={e.id}
                transform={`translate(${p.x} ${p.y})`}
                opacity={faded ? 0.3 : 1}
                role="button"
                tabIndex={0}
                aria-label={`${e.name}, ${t(info.labelKey).toLowerCase()}`}
                aria-pressed={isPicked}
                onClick={() => setPicked(isPicked ? null : e.id)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    setPicked(isPicked ? null : e.id);
                  }
                }}
                className="cursor-pointer outline-none [&:focus-visible>circle]:stroke-[3px]"
              >
                <circle r={radius} fill={isSelf ? "var(--accent)" : tint(hue, 22)} stroke={isPicked ? "var(--accent)" : isSelf ? "var(--accent)" : tint(hue, 70)} strokeWidth={isPicked ? 3 : 1.5} />
                <text y={isSelf ? 4 : radius + 14} textAnchor="middle" fontSize={isSelf ? 12 : 12.5} fontWeight={isSelf || isPicked ? 700 : 550} fill={isSelf ? "var(--accent-ink)" : "var(--ink)"} stroke={isSelf ? "none" : "var(--surface)"} strokeWidth="4" paintOrder="stroke">
                  {e.name.length > 22 ? `${e.name.slice(0, 21)}…` : e.name}
                </text>
              </g>
            );
          })}
        </svg>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line px-4 py-2.5 text-xs text-ink-3">
          {types.map((typeKey) => {
            const info = TYPE[typeKey] ?? TYPE.thing;
            return (
              <span key={typeKey} className="inline-flex items-center gap-1.5">
                <span className="size-2.5 rounded-full border" style={{ background: tint(info.hue, 22), borderColor: tint(info.hue, 70) }} aria-hidden />
                {t(info.labelKey)}
              </span>
            );
          })}
          <span className="inline-flex items-center gap-1.5">
            <span className="w-5 border-t border-dashed border-line-strong" aria-hidden /> {t("memory.map.outdatedLegend")}
          </span>
        </div>
      </div>

      {selected ? (
        <AboutPanel entity={selected} graph={graph} memories={memories} onPick={setPicked} />
      ) : (
        <p className="text-[0.875rem] text-ink-3">{t("memory.map.selectHint")}</p>
      )}

      <details className="rounded-2xl bg-surface">
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-ink">
          {t("memory.map.listTitle")} <span className="font-normal text-ink-3">({graph.entities.length})</span>
        </summary>
        <ul className="flex flex-wrap gap-1.5 border-t border-line p-3">
          {[...graph.entities]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => setPicked(e.id)}
                  aria-pressed={picked === e.id}
                  className={cn("min-h-9 rounded-md border px-3 text-[0.875rem] transition-colors", picked === e.id ? "border-accent bg-accent-soft text-accent" : "border-line-strong text-ink-2 hover:bg-hover hover:text-ink")}
                >
                  {e.name}
                </button>
              </li>
            ))}
        </ul>
      </details>
    </div>
  );
}
