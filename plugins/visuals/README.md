# Visuals Plugin (`plugins/visuals/`)

Powered by **Vercel `@json-render`** (`@json-render/core` + `@json-render/react`), **Apache ECharts (`echarts/core` in SVG renderer mode)**, and **`@unswitch/cards`** (MIT open-source response cards & agent chrome), this plugin lets the assistant compose interactive vector charts, structured response cards, timelines, and flowcharts — in both regular chat and live **Voice Mode**.

Enabled by default (`defaultEnabled: true`), and toggleable anytime under **Skills & Plugins**.

## Component Catalog (`catalog.ts`)

Every `show_visual` call emits a declarative `@json-render` component tree (either nested `{ type, props, children }` or flat `{ root, elements }`) validated against Zod schemas in [`catalog.ts`](catalog.ts):

| Component | Engine / Purpose |
|---|---|
| `Stack`, `Grid`, `Section` | Container-query (`@container`) mobile-first layouts (`1–4` columns auto-collapsing cleanly on phones) |
| `LineChart` | **Apache ECharts SVG** multi-series line & area chart with dashed moving-average overlays, nullable warmup gaps, and horizontal `markLines` |
| `CandlestickChart` | **Apache ECharts SVG** OHLC candlesticks with overlaid moving-average lines |
| `BarChart` | **Apache ECharts SVG** horizontal/vertical single-series or multi-series grouped/stacked bar chart |
| `DonutChart` | **Apache ECharts SVG** ring breakdown with center readout and legend |
| `MetricCard` | Semantic KPI headline card with delta & trend arrow |
| `ProgressList` | Color-coded goal/budget completion meters |
| `InfoCard`, `Callout` | Color-accented summary cards (with metadata chips) and insight banners |
| `Timeline` | Vertical schedule/milestone timeline with status dots |
| `FlowGraph` | Cycle-safe layered SVG flowchart (`TB` or `LR`) |
| `DataTable` | Compact mobile-scrollable structured data table |
| `ChangeSummary` | **`@unswitch/cards`** period-over-period KPI strip, squared tick-meter goal bar, and filterable delta rows |
| `RecommendationCard` | **`@unswitch/cards`** ranked recommendation with fit bar, switchable alternatives, and chat-reply intent |
| `DecisionCard` | **`@unswitch/cards`** multi-field choices, dates, tags, rounded-square checkboxes, and switches |
| `DraftCard` | **`@unswitch/cards`** editable email/message draft with tone tabs and approval-gated handoff |
| `ProgressTracker` | **`@unswitch/cards`** precision segmented line rail and milestone checklist rows |
| `CitedAnswer` | **`@unswitch/cards`** source-linked findings prose with optical citation highlight and foldable quotes |
| `ReviewThread` | **`@unswitch/cards`** anchored excerpt annotation with status dissolve, source notes, and inline reply |
| `RadialGauge`, `ComparisonBars` | **`@unswitch/cards`** squared-segment semicircular goal gauge and compact comparison bars (with vector SVG export) |

## Preserving Visuals on Export

Every visual offers two visual-preserving export formats (available both inline in chat and in the preview panel header):

1. **Save as PDF:** Mounts an isolated crisp Light-theme print view with synchronous zero-animation vector SVG charts and prints to a true infinite-zoom vector PDF (`@media print` + `print-color-adjust: exact`).
2. **Save as Markdown + SVG (`.zip`):** Uses ECharts' SSR SVG renderer (`renderToSVGString()`) and our deterministic FlowGraph SVG serializer to package `report.md` + standalone `charts/*.svg` vector images into a portable `.zip` ready for Obsidian, GitHub, Notion, or VS Code.

## Security Model

- **Zero raw HTML / zero XSS:** Models emit only JSON conforming to the Zod component catalog; unknown components, unsafe CSS/color strings, non-finite numbers, and dangling graph edges are stripped or rejected before persisting or rendering.
- **No external requests:** All ECharts SVGs and components render locally with zero remote scripts or CDNs.
