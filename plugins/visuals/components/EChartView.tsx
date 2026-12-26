import { useEffect, useRef, useState } from "react";
import type { ECharts, EChartsCoreOption } from "echarts/core";

let library: typeof import("../echarts") | undefined;

/** The chart library is only downloaded for a card that has a chart. Printing waits for it, because it can't draw later. */
export const loadCharts = async () => (library ??= await import("../echarts"));

/** Tracks the document's active light/dark theme reactively so ECharts SVGs stay in sync. */
export function useIsDarkTheme(forceLight = false): boolean {
  const [dark, setDark] = useState(() => !forceLight && typeof document !== "undefined" && document.documentElement.dataset.theme === "dark");

  useEffect(() => {
    if (forceLight) {
      setDark(false);
      return;
    }
    const check = () => setDark(document.documentElement.dataset.theme === "dark");
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, [forceLight]);

  return forceLight ? false : dark;
}

export function EChartView({
  option,
  height = 260,
  label,
  printMode = false,
}: {
  option: EChartsCoreOption;
  height?: number;
  label?: string;
  printMode?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<ECharts | null>(null);
  const optionRef = useRef(option);
  const [, fail] = useState<never>();

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let closed = false;
    let ro: ResizeObserver | null = null;
    const draw = ({ echarts }: NonNullable<typeof library>) => {
      if (closed) return;
      const chart = echarts.init(el, undefined, { renderer: "svg" });
      chart.setOption(optionRef.current, true);
      instanceRef.current = chart;
      if (typeof ResizeObserver === "undefined" || printMode) return;
      ro = new ResizeObserver(() => chart.resize());
      ro.observe(el);
    };
    if (library) draw(library);
    // A failed download goes to the error boundary around the card, which offers to load it again.
    else loadCharts().then(draw).catch((error: unknown) => fail(() => { throw error; }));

    return () => {
      closed = true;
      ro?.disconnect();
      instanceRef.current?.dispose();
      instanceRef.current = null;
    };
  }, [printMode]);

  useEffect(() => {
    optionRef.current = option;
    instanceRef.current?.setOption(option, true);
  }, [option]);

  return (
    <div
      ref={containerRef}
      style={{ height: `${height}px` }}
      className="visual-print-avoid-break w-full min-w-0 select-none"
      role="img"
      aria-label={label || "Chart"}
    />
  );
}
