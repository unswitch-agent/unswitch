import { cn, IconButton } from "@/design/ui";
import { useT } from "@/lib/i18n";
import {
  compilePresentation,
  isNumericCell,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  type CompiledPresentation,
  type SlideElement,
  type SlideScene,
  type SlideTextElement,
} from "@shared/presentation.mjs";
import type { Artifact } from "@shared/types";
import { ChevronLeft, ChevronRight, Maximize2, StickyNote, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

const PX_PER_IN = 96;
const PT_TO_PX = 96 / 72;
const CANVAS_W = SLIDE_WIDTH * PX_PER_IN;
const CANVAS_H = SLIDE_HEIGHT * PX_PER_IN;

const inToPx = (inches: number) => inches * PX_PER_IN;
const ptToPx = (pt: number) => pt * PT_TO_PX;

const FONT_STACKS: Record<string, string> = {
  georgia: 'Georgia, Cambria, "Times New Roman", serif',
  cambria: "Cambria, Georgia, serif",
  "times new roman": '"Times New Roman", Georgia, serif',
  calibri: 'Calibri, "Inter Variable", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  arial: 'Arial, Helvetica, "Inter Variable", sans-serif',
  helvetica: 'Helvetica, Arial, sans-serif',
  verdana: "Verdana, Geneva, sans-serif",
  "trebuchet ms": '"Trebuchet MS", Helvetica, sans-serif',
  "courier new": '"Courier New", ui-monospace, monospace',
  inter: '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
};

function fontStack(face: string): string {
  return FONT_STACKS[face.trim().toLowerCase()] ?? FONT_STACKS.calibri;
}

function hexColor(hex: string): string {
  return `#${hex}`;
}

function fillCss(hex?: string, opacity?: number): string | undefined {
  if (!hex) return undefined;
  if (typeof opacity !== "number" || opacity >= 1) return `#${hex}`;
  const n = parseInt(hex, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, opacity))})`;
}

interface TextParagraph {
  bullet: boolean;
  runs: SlideTextElement["runs"];
}

function groupParagraphs(runs: SlideTextElement["runs"]): TextParagraph[] {
  const paragraphs: TextParagraph[] = [];
  let current: TextParagraph = { bullet: false, runs: [] };

  for (const run of runs) {
    if (run.bullet && current.runs.length > 0) {
      paragraphs.push(current);
      current = { bullet: true, runs: [] };
    } else if (run.bullet) {
      current.bullet = true;
    }
    current.runs.push(run);
    if (run.breakLine) {
      paragraphs.push(current);
      current = { bullet: false, runs: [] };
    }
  }
  if (current.runs.length > 0) paragraphs.push(current);
  return paragraphs;
}

function SlideTextView({ el }: { el: SlideTextElement }) {
  const paragraphs = groupParagraphs(el.runs);
  const fontSizePx = ptToPx(el.fontSize);
  const padPx = typeof el.margin === "number" ? ptToPx(el.margin) : 0;
  const paraGapPx = typeof el.paraSpaceAfter === "number" ? ptToPx(el.paraSpaceAfter) : 0;
  const lineHeight = el.lineSpacing ?? 1.18;
  const justify = el.valign === "middle" ? "center" : el.valign === "bottom" ? "flex-end" : "flex-start";
  const textAlign = el.align ?? "left";

  return (
    <div
      style={{
        position: "absolute",
        left: inToPx(el.x),
        top: inToPx(el.y),
        width: inToPx(el.w),
        height: inToPx(el.h),
        display: "flex",
        flexDirection: "column",
        justifyContent: justify,
        padding: padPx,
        boxSizing: "border-box",
        overflow: "hidden",
        fontFamily: fontStack(el.fontFace),
        fontSize: fontSizePx,
        lineHeight,
        color: hexColor(el.color),
        textAlign,
        textTransform: el.uppercase ? "uppercase" : undefined,
        letterSpacing: el.uppercase ? "0.06em" : undefined,
        overflowWrap: "anywhere",
      }}
    >
      {paragraphs.map((para, pIdx) => {
        const isLast = pIdx === paragraphs.length - 1;
        const bulletColor = para.runs[0]?.color ?? el.color;
        const content = para.runs.map((r, rIdx) => (
          <span
            key={rIdx}
            style={{
              fontWeight: (r.bold ?? el.bold) ? 700 : 400,
              fontStyle: (r.italic ?? el.italic) ? "italic" : "normal",
              color: r.color ? hexColor(r.color) : undefined,
            }}
          >
            {r.text}
          </span>
        ));

        if (para.bullet) {
          return (
            <div
              key={pIdx}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: Math.max(8, fontSizePx * 0.48),
                marginBottom: isLast ? 0 : paraGapPx,
              }}
            >
              <span
                aria-hidden
                style={{
                  width: Math.max(5, fontSizePx * 0.28),
                  height: Math.max(5, fontSizePx * 0.28),
                  marginTop: fontSizePx * ((lineHeight - 0.28) / 2),
                  borderRadius: "9999px",
                  backgroundColor: hexColor(bulletColor),
                  opacity: 0.8,
                  flexShrink: 0,
                }}
              />
              <span style={{ minWidth: 0, flex: 1 }}>{content}</span>
            </div>
          );
        }

        return (
          <div key={pIdx} style={{ marginBottom: isLast ? 0 : paraGapPx }}>
            {content}
          </div>
        );
      })}
    </div>
  );
}

function SlideElementView({ el }: { el: SlideElement }) {
  if (el.type === "shape") {
    const strokePx = Math.max(1, ptToPx(el.lineWidth ?? 1));
    if (el.shape === "line") {
      const wPx = Math.max(0, inToPx(el.w));
      const hPx = Math.max(0, inToPx(el.h));
      const pad = Math.ceil(strokePx);
      const x1 = el.flipH ? wPx + pad : pad;
      const y1 = el.flipV ? hPx + pad : pad;
      const x2 = el.flipH ? pad : wPx + pad;
      const y2 = el.flipV ? pad : hPx + pad;
      return (
        <svg
          aria-hidden
          width={wPx + pad * 2}
          height={hPx + pad * 2}
          style={{
            position: "absolute",
            left: inToPx(el.x) - pad,
            top: inToPx(el.y) - pad,
            overflow: "visible",
            pointerEvents: "none",
          }}
        >
          <line
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke={hexColor(el.line ?? "94A3B8")}
            strokeWidth={strokePx}
            strokeLinecap="round"
          />
        </svg>
      );
    }

    const wPx = inToPx(el.w);
    const hPx = inToPx(el.h);
    const radius =
      el.shape === "ellipse"
        ? "9999px"
        : el.shape === "roundRect" && typeof el.rectRadius === "number"
          ? Math.round(el.rectRadius * Math.min(wPx, hPx) * 0.5)
          : 0;

    return (
      <div
        aria-hidden
        style={{
          position: "absolute",
          left: inToPx(el.x),
          top: inToPx(el.y),
          width: wPx,
          height: hPx,
          borderRadius: radius,
          backgroundColor: fillCss(el.fill, el.fillOpacity),
          border: el.line ? `${strokePx}px solid ${hexColor(el.line)}` : undefined,
          boxSizing: "border-box",
        }}
      />
    );
  }

  if (el.type === "text") {
    return <SlideTextView el={el} />;
  }

  // Table element
  const fontSizePx = ptToPx(el.fontSize);
  return (
    <div
      style={{
        position: "absolute",
        left: inToPx(el.x),
        top: inToPx(el.y),
        width: inToPx(el.w),
        maxHeight: inToPx(el.h),
        overflow: "hidden",
        borderRadius: 6,
        border: `1px solid ${hexColor(el.borderColor)}`,
        boxSizing: "border-box",
      }}
    >
      <table
        style={{
          width: "100%",
          tableLayout: "fixed",
          borderCollapse: "collapse",
          fontFamily: fontStack(el.fontFace),
          fontSize: fontSizePx,
          lineHeight: 1.25,
        }}
      >
        <colgroup>
          {el.colW.map((cw, idx) => (
            <col key={idx} style={{ width: `${(cw / el.w) * 100}%` }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {el.headers.map((h, idx) => (
              <th
                key={idx}
                scope="col"
                style={{
                  backgroundColor: hexColor(el.headerBg),
                  color: hexColor(el.headerColor),
                  fontWeight: 700,
                  textAlign: "left",
                  padding: "8px 12px",
                  borderBottom: `1px solid ${hexColor(el.borderColor)}`,
                  borderRight: idx < el.headers.length - 1 ? `1px solid ${hexColor(el.borderColor)}` : undefined,
                  overflowWrap: "anywhere",
                }}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {el.rows.map((row, rIdx) => (
            <tr key={rIdx}>
              {el.headers.map((_, cIdx) => {
                const cell = row[cIdx] ?? "";
                return (
                  <td
                    key={cIdx}
                    style={{
                      backgroundColor: hexColor(rIdx % 2 === 1 ? el.altRowBg : el.rowBg),
                      color: hexColor(el.textColor),
                      textAlign: isNumericCell(cell) ? "right" : "left",
                      fontVariantNumeric: isNumericCell(cell) ? "tabular-nums" : undefined,
                      padding: "7px 12px",
                      borderTop: `1px solid ${hexColor(el.borderColor)}`,
                      borderRight: cIdx < el.headers.length - 1 ? `1px solid ${hexColor(el.borderColor)}` : undefined,
                      overflowWrap: "anywhere",
                    }}
                  >
                    {cell}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Exact 16:9 PowerPoint canvas rendered at a given proportional scale factor. */
export function SlideCanvas({ scene, scale }: { scene: SlideScene; scale: number }) {
  const width = Math.max(1, Math.round(CANVAS_W * scale));
  const height = Math.max(1, Math.round(CANVAS_H * scale));
  return (
    <div
      style={{
        position: "relative",
        width,
        height,
        overflow: "hidden",
        backgroundColor: hexColor(scene.background),
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: CANVAS_W,
          height: CANVAS_H,
          transform: `scale(${scale})`,
          transformOrigin: "top left",
          userSelect: "none",
        }}
      >
        {scene.elements.map((el, idx) => (
          <SlideElementView key={idx} el={el} />
        ))}
      </div>
    </div>
  );
}

function useContainerFit(fallbackScale: number, paddingPx: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(fallbackScale);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth < 40 || el.clientHeight < 40) return;
      const w = Math.max(120, el.clientWidth - paddingPx * 2);
      const h = Math.max(80, el.clientHeight - paddingPx * 2);
      const next = Math.min(w / CANVAS_W, h / CANVAS_H);
      if (Number.isFinite(next) && next > 0) setScale(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [paddingPx]);

  return { ref, scale };
}

function useThumbWidth(compact?: boolean) {
  const ref = useRef<HTMLOListElement>(null);
  const [thumbScale, setThumbScale] = useState(compact ? 64 / CANVAS_W : 96 / CANVAS_W);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth < 40) return;
      const wide = el.clientWidth >= 480;
      const targetW = compact ? (wide ? 76 : 64) : wide ? 112 : 88;
      setThumbScale(targetW / CANVAS_W);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);

  return { ref, thumbScale };
}

interface StageProps {
  compiled: CompiledPresentation;
  index: number;
  setIndex: (next: number | ((prev: number) => number)) => void;
  compact?: boolean;
  fullscreen?: boolean;
  onExpand?: () => void;
  onCloseFullscreen?: () => void;
}

function DeckStage({
  compiled,
  index,
  setIndex,
  compact,
  fullscreen,
  onExpand,
  onCloseFullscreen,
}: StageProps) {
  const t = useT();
  const slides = compiled.slides;
  const safeIndex = Math.min(Math.max(0, index), slides.length - 1);
  const active = slides[safeIndex];
  const [notesOpen, setNotesOpen] = useState(false);
  const touchStartX = useRef<number | null>(null);

  const stagePad = fullscreen ? 20 : compact ? 8 : 14;
  const stage = useContainerFit(fullscreen ? 0.72 : compact ? 0.34 : 0.46, stagePad);
  const thumbs = useThumbWidth(compact);
  const activeThumbRef = useRef<HTMLButtonElement>(null);

  const go = (delta: number) =>
    setIndex((prev) => Math.max(0, Math.min(slides.length - 1, prev + delta)));

  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }, [safeIndex]);

  useEffect(() => {
    if (!active?.notes) setNotesOpen(false);
  }, [active?.notes]);

  return (
    <div
      className="flex h-full min-h-0 flex-col outline-none"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "PageDown") {
          e.preventDefault();
          go(1);
        } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
          e.preventDefault();
          go(-1);
        } else if (e.key === "Home") {
          e.preventDefault();
          setIndex(0);
        } else if (e.key === "End") {
          e.preventDefault();
          setIndex(slides.length - 1);
        }
      }}
      aria-label={t("artifact.slidesAria")}
    >
      {/* Top toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className="flex shrink-0 items-center overflow-hidden rounded-full border border-line"
          >
            <span className="size-2.5" style={{ backgroundColor: `#${compiled.theme.primary}` }} />
            <span className="size-2.5" style={{ backgroundColor: `#${compiled.theme.accent}` }} />
          </span>
          <span className="truncate text-xs font-medium text-ink-2">
            {fullscreen ? compiled.title : `${t("artifact.themeLabel")}: ${compiled.theme.name}`}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {active?.notes && (
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              aria-expanded={notesOpen}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors",
                notesOpen
                  ? "bg-accent-soft text-accent"
                  : "text-ink-2 hover:bg-hover hover:text-ink",
              )}
            >
              <StickyNote className="size-3.5" aria-hidden />
              <span>{notesOpen ? t("artifact.hideNotes") : t("artifact.showNotes")}</span>
            </button>
          )}
          {!fullscreen && onExpand && (
            <IconButton label={t("artifact.expandSlides")} size="sm" onClick={onExpand}>
              <Maximize2 className="size-4" />
            </IconButton>
          )}
          {fullscreen && onCloseFullscreen && (
            <IconButton label={t("artifact.closeFullscreen")} size="sm" onClick={onCloseFullscreen}>
              <X className="size-4.5" />
            </IconButton>
          )}
        </div>
      </div>

      {/* Main scaled 16:9 stage */}
      <div
        ref={stage.ref}
        onTouchStart={(e) => {
          touchStartX.current = e.changedTouches[0]?.clientX ?? null;
        }}
        onTouchEnd={(e) => {
          const start = touchStartX.current;
          touchStartX.current = null;
          if (start === null) return;
          const dx = (e.changedTouches[0]?.clientX ?? start) - start;
          if (dx <= -40) go(1);
          else if (dx >= 40) go(-1);
        }}
        className="relative grid min-h-0 flex-1 place-items-center overflow-hidden bg-sunken"
        style={{ padding: stagePad }}
      >
        <div
          className="overflow-hidden rounded-xl border border-line-strong shadow-float"
          role="region"
          aria-label={t("artifact.slideLabel", { number: safeIndex + 1, title: active.title })}
        >
          <SlideCanvas scene={active} scale={stage.scale} />
        </div>
      </div>

      {/* Collapsible presenter notes */}
      {notesOpen && active?.notes && (
        <div
          aria-label={t("artifact.speakerNotes")}
          className="max-h-28 shrink-0 overflow-y-auto border-t border-line bg-surface px-4 py-2.5 text-xs leading-relaxed text-ink-2 sm:max-h-36 sm:text-[0.8125rem]"
        >
          <p className="mb-1 text-[0.6875rem] font-semibold tracking-wide text-ink-3 uppercase">
            {t("artifact.speakerNotes")}
          </p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{active.notes}</p>
        </div>
      )}

      {/* Visual thumbnail filmstrip & controls */}
      <div className="flex shrink-0 items-center gap-1.5 border-t border-line bg-surface px-2 py-2 sm:gap-2 sm:px-3">
        <IconButton
          label={t("artifact.prevSlide")}
          size={compact ? "sm" : "md"}
          onClick={() => go(-1)}
          disabled={safeIndex === 0}
        >
          <ChevronLeft className="size-4.5 sm:size-5" />
        </IconButton>

        <ol ref={thumbs.ref} className="no-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto py-0.5">
          {slides.map((scene, i) => {
            const isActive = i === safeIndex;
            return (
              <li key={i} className="shrink-0">
                <button
                  ref={isActive ? activeThumbRef : undefined}
                  type="button"
                  onClick={() => setIndex(i)}
                  aria-label={t("artifact.slideLabel", { number: i + 1, title: scene.title })}
                  aria-current={isActive ? "step" : undefined}
                  className={cn(
                    "relative block overflow-hidden rounded-lg border transition-all focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
                    isActive
                      ? "border-accent ring-2 ring-accent/40"
                      : "border-line opacity-80 hover:border-line-strong hover:opacity-100",
                  )}
                >
                  <SlideCanvas scene={scene} scale={thumbs.thumbScale} />
                  <span
                    aria-hidden
                    className={cn(
                      "absolute right-1 bottom-1 rounded px-1 py-px text-[0.5625rem] font-semibold tabular-nums",
                      isActive ? "bg-accent text-accent-ink" : "bg-black/60 text-white",
                    )}
                  >
                    {i + 1}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>

        <span className="shrink-0 px-1 text-xs font-medium text-ink-3 tabular-nums">
          {safeIndex + 1} / {slides.length}
        </span>

        <IconButton
          label={t("artifact.nextSlide")}
          size={compact ? "sm" : "md"}
          onClick={() => go(1)}
          disabled={safeIndex === slides.length - 1}
        >
          <ChevronRight className="size-4.5 sm:size-5" />
        </IconButton>
      </div>
    </div>
  );
}

export function PresentationPreview({
  artifact,
  compact = false,
}: {
  artifact: Artifact;
  compact?: boolean;
}) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    setIndex(0);
    setFullscreen(false);
  }, [artifact.id]);

  const compiled = useMemo(() => {
    if (!artifact.slides?.length) return null;
    try {
      return compilePresentation({
        title: artifact.title || "Presentation",
        slides: artifact.slides,
        presentation: artifact.presentation,
      });
    } catch {
      return null;
    }
  }, [artifact.title, artifact.slides, artifact.presentation]);

  if (!compiled || !compiled.slides.length) {
    return <p className="p-8 text-sm text-ink-3">{t("artifact.noSlides")}</p>;
  }

  return (
    <>
      <DeckStage
        compiled={compiled}
        index={index}
        setIndex={setIndex}
        compact={compact}
        onExpand={() => setFullscreen(true)}
      />

      <Dialog.Root open={fullscreen} onOpenChange={setFullscreen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-scrim backdrop-blur-[2px]" />
          <Dialog.Content
            aria-describedby={undefined}
            className="safe-t safe-b fixed inset-2 z-50 flex flex-col overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-overlay outline-none sm:inset-5"
          >
            <Dialog.Title className="sr-only">
              {t("artifact.previewLabel", { kind: t("artifact.presentation"), title: compiled.title })}
            </Dialog.Title>
            <DeckStage
              compiled={compiled}
              index={index}
              setIndex={setIndex}
              fullscreen
              onCloseFullscreen={() => setFullscreen(false)}
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
