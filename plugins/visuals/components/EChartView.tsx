import { useEffect, useRef, useState } from "react";
import { echarts } from "../charts";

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
  option: echarts.EChartsCoreOption;
  height?: number;
  label?: string;
  printMode?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: "svg" });
    instanceRef.current = chart;

    const ro =
      typeof ResizeObserver !== "undefined" && !printMode
        ? new ResizeObserver(() => {
            chart.resize();
          })
        : null;
    ro?.observe(el);

    return () => {
      ro?.disconnect();
      chart.dispose();
      instanceRef.current = null;
    };
  }, [printMode]);

  useEffect(() => {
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
