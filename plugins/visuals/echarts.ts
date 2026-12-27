// The chart library, with only the parts our charts use. It is large, so import this file on demand:
// building chart options and Markdown tables doesn't need it. Works in the browser and in Node.

import { BarChart, CandlestickChart, LineChart, PieChart } from "echarts/charts";
import { GridComponent, LegendComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { SVGRenderer } from "echarts/renderers";

echarts.use([LineChart, BarChart, PieChart, CandlestickChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, SVGRenderer]);

export { echarts };

/** Renders an ECharts option synchronously to a standalone vector SVG string (zero DOM required). */
export function renderEChartToSvg(option: echarts.EChartsCoreOption, width = 720, height = 320): string {
  const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width, height });
  try {
    chart.setOption(option);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}
