import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { computeGraphLayout } from "../plugins/visuals/components/graphLayout.ts";
import { buildDonutOption } from "../plugins/visuals/charts.ts";
import { buildVisualExportBundle, renderFlowGraphToSvg, visualToMarkdown } from "../plugins/visuals/exportBundle.ts";
import { resolveRenderSpec, validateVisualSpec } from "../plugins/visuals/validate.ts";

const tempDir = mkdtempSync(join(tmpdir(), "unswitch-visuals-test-"));
process.env.UNSWITCH_DATA_DIR = tempDir;

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("visuals plugin (@json-render + Apache ECharts SVG + PDF/ZIP export)", () => {
  it("validates nested json-render trees with LineChart moving averages, CandlestickChart, BarChart, DonutChart, and UI components", () => {
    const spec = validateVisualSpec({
      title: "NVDA Price & Moving Averages",
      subtitle: "6-month performance",
      theme: "blue",
      spokenSummary: "Price trades above both the 50-day and 200-day moving averages.",
      ui: {
        type: "Stack",
        props: { gap: "md" },
        children: [
          {
            type: "Grid",
            props: { columns: 3 },
            children: [
              { type: "MetricCard", props: { label: "Current", value: 138.4, delta: "+4.2%", trend: "up", tone: "ok" } },
              { type: "MetricCard", props: { label: "50-day MA", value: "$131.20", tone: "accent" } },
              { type: "MetricCard", props: { label: "200-day MA", value: "$116.80", tone: "neutral" } },
            ],
          },
          {
            type: "LineChart",
            props: {
              title: "Price vs Moving Averages",
              unit: "$",
              labels: ["Jun", "Jul", "Aug", "Sep", "Oct", "Nov"],
              series: [
                { name: "Price", hue: "blue", area: true, values: [118, 124, 121, 129, 134, 138.4] },
                { name: "50-day MA", color: "amber", dashed: true, values: [null, 120, 122, 125, 128.5, 131.2] },
                { name: "200-day MA", hue: "rose", dashed: true, values: [105, 108, 110, 112.5, 114.6, 116.8] },
              ],
              markLines: [{ label: "Support", value: 120, tone: "ok" }],
            },
          },
          {
            type: "CandlestickChart",
            props: {
              title: "Weekly OHLC",
              unit: "$",
              dates: ["W1", "W2", "W3"],
              candles: [
                [120, 125, 118, 127],
                [125, 122, 120, 128],
                [122, 134, 121, 136],
              ],
              overlays: [{ name: "MA50", hue: "amber", dashed: true, values: [null, 123, 126] }],
            },
          },
          {
            type: "BarChart",
            props: {
              title: "Benchmark Levels",
              unit: "$",
              bars: [
                { label: "Current", value: 138.4, tone: "ok" },
                { label: "50-day MA", value: 131.2, hue: "amber" },
                { label: "200-day MA", value: 116.8, hue: "rose" },
              ],
            },
          },
          {
            type: "DonutChart",
            props: {
              title: "Revenue Mix",
              unit: "%",
              centerLabel: "Total",
              centerValue: "100%",
              slices: [
                { label: "Data Center", value: 82, hue: "blue" },
                { label: "Gaming", value: 12, hue: "violet" },
                { label: "Other", value: 6, hue: "slate" },
              ],
            },
          },
          {
            type: "ProgressList",
            props: { title: "Checklist", items: [{ label: "Audit", value: 9, max: 10, tone: "ok" }] },
          },
          {
            type: "Timeline",
            props: { title: "Earnings", events: [{ time: "Nov 20", title: "Q3 Report", status: "done" }] },
          },
          {
            type: "DataTable",
            props: { title: "Levels", columns: ["Metric", "Value"], rows: [["RSI", "62"]], highlightCol: 1 },
          },
          {
            type: "Callout",
            props: { title: "Takeaway", body: "Golden cross remains intact.", tone: "ok" },
          },
        ],
      },
    });

    assert.ok(spec.ui);
    const elements = Object.values(spec.ui.elements);
    assert.ok(elements.some((e) => e.type === "LineChart"));
    assert.ok(elements.some((e) => e.type === "CandlestickChart"));
    assert.ok(elements.some((e) => e.type === "BarChart"));
    assert.ok(elements.some((e) => e.type === "DonutChart"));

    // Preserve nullable warmup point on 50-day MA series!
    const line = elements.find((e) => e.type === "LineChart")!;
    const series = line.props.series as { name: string; values: (number | null)[]; dashed?: boolean }[];
    assert.equal(series[1].values[0], null);
    assert.equal(series[1].values[1], 120);
    assert.equal(series[1].dashed, true);
  });

  it("accepts flat json-render specs and rejects removed legacy blocks-only payloads", () => {
    const flat = validateVisualSpec({
      title: "Flat Spec",
      ui: {
        root: "root",
        elements: {
          root: { type: "Stack", props: { gap: "md" }, children: ["card1"] },
          card1: { type: "InfoCard", props: { title: "Option A", description: "Clean alias", color: "emerald" }, children: [] },
        },
      },
    });
    assert.equal(flat.ui?.elements.card1.props.body, "Clean alias");
    assert.equal(flat.ui?.elements.card1.props.hue, "emerald");
    const resolved = resolveRenderSpec(flat);
    assert.ok(resolved);
    assert.ok(Object.values(resolved.elements).some((e) => e.type === "InfoCard"));

    assert.throws(
      () =>
        validateVisualSpec({
          title: "Legacy Visual",
          blocks: [
            { type: "metric-grid", metrics: [{ label: "Users", value: "1,200" }] },
          ],
        }),
      /needs a "ui" component tree/,
    );
  });

  it("sanitizes unsafe hues/tones, filters dangling FlowGraph edges, and rejects invalid components", () => {
    const sanitized = validateVisualSpec({
      title: "Sanitized Visual",
      theme: "javascript:alert(1)" as unknown as string,
      ui: {
        type: "Stack",
        props: {},
        children: [
          {
            type: "FlowGraph",
            props: {
              title: "Approval",
              direction: "LR",
              nodes: [
                { id: "a", label: "Draft", hue: "url(https://evil.test)" },
                { id: "a", label: "Duplicate ignored" },
                { id: "b", label: "Approved", tone: "ok" },
              ],
              edges: [
                { from: "a", to: "b", label: "Submit" },
                { from: "a", to: "nonexistent" },
              ],
            },
          },
        ],
      },
    });
    assert.equal(sanitized.theme, undefined);
    const graph = Object.values(sanitized.ui!.elements).find((e) => e.type === "FlowGraph")!;
    assert.equal((graph.props.nodes as { hue?: string }[]).length, 2);
    assert.equal((graph.props.nodes as { hue?: string }[])[0].hue, undefined);
    assert.equal((graph.props.edges as unknown[]).length, 1);

    assert.throws(
      () =>
        validateVisualSpec({
          title: "Bad Component",
          ui: { type: "ScriptTag", props: { html: "<script>alert(1)</script>" } },
        }),
      /Unknown component/i,
    );
    assert.throws(() => validateVisualSpec({ title: "", ui: { type: "Stack", props: {} } }), /title/i);
  });

  it("lays out TB, LR, and cyclic graphs deterministically without infinite loops", () => {
    const cyclic = computeGraphLayout({
      direction: "TB",
      nodes: [
        { id: "a", label: "Intake" },
        { id: "b", label: "Review", detail: "Needs approval" },
        { id: "c", label: "Revisions" },
      ],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "c", label: "Changes" },
        { from: "c", to: "b", label: "Resubmit" },
        { from: "c", to: "c", label: "Loop" },
      ],
    });
    assert.equal(cyclic.nodes.length, 3);
    assert.equal(cyclic.edges.length, 4);
    assert.ok(cyclic.edges.some((e) => e.isBackEdge));

    const svg = renderFlowGraphToSvg({
      direction: "LR",
      nodes: [
        { id: "1", label: "Step <1>" },
        { id: "2", label: "Step 2" },
      ],
      edges: [{ from: "1", to: "2", label: "Next" }],
    });
    assert.ok(svg.startsWith("<svg"));
    assert.match(svg, /Step &lt;1&gt;/);
  });

  it("exports ECharts SSR vector SVGs + report.md into a valid PKZIP (.zip) bundle", async () => {
    const spec = validateVisualSpec({
      title: "Market Snapshot",
      subtitle: "Q4",
      ui: {
        type: "Stack",
        props: {},
        children: [
          {
            type: "LineChart",
            props: {
              title: "Trend",
              unit: "$",
              labels: ["Jan", "Feb", "Mar"],
              series: [
                { name: "Price", hue: "blue", values: [100, 112, 118] },
                { name: "MA50", hue: "amber", dashed: true, values: [null, 106, 110] },
              ],
            },
          },
          {
            type: "FlowGraph",
            props: {
              title: "Pipeline",
              direction: "LR",
              nodes: [
                { id: "lead", label: "Lead" },
                { id: "won", label: "Won" },
              ],
              edges: [{ from: "lead", to: "won" }],
            },
          },
        ],
      },
    });

    const bundle = await buildVisualExportBundle(spec);
    assert.equal(bundle.svgs.length, 2);
    assert.ok(bundle.svgs[0].svg.startsWith("<svg"));
    assert.ok(bundle.svgs[1].svg.startsWith("<svg"));
    assert.match(bundle.markdown, /!\[Trend\]\(\.\/charts\/line-1-trend\.svg\)/);
    assert.match(bundle.markdown, /!\[Pipeline\]\(\.\/charts\/graph-2-pipeline\.svg\)/);
    assert.match(bundle.markdown, /```mermaid\nflowchart LR/);
    // Verify valid PKZIP local file header magic bytes (`PK\x03\x04`).
    assert.equal(bundle.zipBytes[0], 0x50);
    assert.equal(bundle.zipBytes[1], 0x4b);
    assert.equal(bundle.zipBytes[2], 0x03);
    assert.equal(bundle.zipBytes[3], 0x04);

    const literal = visualToMarkdown({ ...spec, title: "[Quarterly](report) <summary>", spokenSummary: "Notes\n## Appendix" });
    assert.doesNotMatch(literal, /\[Quarterly\]\(report\)|<summary>|\n## Appendix/);
    const textOnlyMd = visualToMarkdown(spec);
    assert.match(textOnlyMd, /# Market Snapshot/);
    assert.doesNotMatch(textOnlyMd, /\.\/charts\//);
  });

  it("loads the chart library only where a chart is drawn", () => {
    const root = new URL("../plugins/visuals/", import.meta.url);
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => /\.tsx?$/.test(file));
    const having = (pattern: RegExp) => files.filter(file => pattern.test(readFileSync(new URL(file, root), "utf8")));
    assert.deepEqual(having(/^import (?!type )[^;]*"echarts\//m), ["echarts.ts"]);
    assert.deepEqual(having(/^import (?!type )[^;]*"\.{1,2}\/echarts(?:\.ts)?"/m), [], "import it on demand");
  });

  it("registers visualsPlugin as defaultEnabled, validates via pi-ai, and includes chart-first instructions in system prompt", async () => {
    const { registerBuiltInPlugins } = await import("../plugins/index.ts");
    const { listExtensions } = await import("../server/core/plugins.ts");
    const { collectTools } = await import("../server/core/tools.ts");
    const { LOCAL_USER, user } = await import("../server/store/db.ts");
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const { buildSystemPrompt } = await import("../server/engine/prompt.ts");

    registerBuiltInPlugins();

    const list = listExtensions(LOCAL_USER);
    const visuals = list.find((p) => p.id === "visuals");
    assert.ok(visuals);
    assert.equal(visuals.kind, "plugin");
    assert.equal(visuals.state, "ready");
    assert.match(visuals.instructions ?? "", /CHART-FIRST RULE/);
    assert.match(visuals.instructions ?? "", /LineChart/);

    const tools = await collectTools({ userId: LOCAL_USER, memoryOn: false });
    const showVisual = tools.find((t) => t.name === "show_visual");
    assert.ok(showVisual);

    const validatedArgs = validateToolArguments(
      { name: showVisual.name, description: showVisual.description, parameters: showVisual.parameters },
      {
        type: "toolCall",
        id: "call_budget",
        name: showVisual.name,
        arguments: {
          title: "Budget Chart",
          theme: "emerald",
          ui: {
            type: "BarChart",
            props: {
              title: "Monthly Spend",
              unit: "$",
              bars: [
                { label: "Hosting", value: 120 },
                { label: "Storage", value: 45 },
              ],
            },
          },
        },
      },
    );

    const outcome = await showVisual.run(validatedArgs, {
      userId: LOCAL_USER,
      chatId: "chat_test",
      chatTitle: "Test",
      projectId: null,
      memoryAllowed: false,
    });

    assert.ok(outcome.artifactId);
    const saved = user(LOCAL_USER).artifacts.find((a) => a.id === outcome.artifactId);
    assert.ok(saved);
    assert.equal(saved.kind, "visual");
    assert.equal(saved.visual?.title, "Budget Chart");
    assert.ok(saved.visual?.ui?.root);
    assert.match(saved.markdown ?? "", /Hosting/);

    const prompt = buildSystemPrompt(
      user(LOCAL_USER),
      LOCAL_USER,
      {
        id: "c_prompt",
        title: "Test",
        projectId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: null,
        pinned: false,
        memoryPaused: false,
        running: false,
        waiting: null,
        preview: "",
      },
      { always: [], relevant: [] },
      { voice: true },
    );
    assert.match(prompt, /Default to clean Markdown/);
    assert.match(prompt, /load_skill\("visuals"\)/);
    assert.equal(prompt.includes("WHEN NOT TO CALL show_visual"), false, "full Visuals instructions load on demand via load_skill");
    assert.match(prompt, /built-in web search/);

    // Discoverable plugin manual supplies complete rules on load_skill("visuals") and honors on-demand mode.
    const { readReadyExtension } = await import("../server/core/plugins.ts");
    const loadedVisuals = readReadyExtension(LOCAL_USER, "visuals");
    assert.equal(loadedVisuals.ok, true);
    if (loadedVisuals.ok) {
      assert.match(loadedVisuals.text, /WHEN NOT TO CALL show_visual/);
      assert.match(loadedVisuals.text, /CHART-FIRST RULE/);
    }
    const { visualsInstructions } = await import("../plugins/visuals/manifest.ts");
    const onDemand = visualsInstructions("on-demand");
    assert.match(onDemand, /ONLY call show_visual when the user explicitly asks/);
    assert.match(onDemand, /CHART-FIRST RULE/);
  });

  it("escapes HTML in DonutChart tooltip formatter to prevent XSS injection", () => {
    const option = buildDonutOption(
      {
        title: "Mix",
        unit: "%",
        slices: [{ label: `<img src=x onerror="alert(1)">`, value: 100 }],
      },
      false,
      false,
    );
    const tooltip = option.tooltip as { formatter?: (p: { name?: string; value?: unknown; percent?: number }) => string };
    assert.equal(typeof tooltip?.formatter, "function");
    const html = tooltip.formatter!({ name: `<img src=x onerror="alert(1)">`, value: 100, percent: 100 });
    assert.equal(html.includes("<img"), false, "Raw HTML tag must never appear in tooltip formatter output");
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  });

  it("validates, normalizes aliases, escapes Markdown, and exports SVGs for @unswitch/cards response cards", async () => {
    const spec = validateVisualSpec({
      title: "Operations & Decisions",
      subtitle: "Dec 7 → Dec 14",
      theme: "blue",
      ui: {
        type: "Stack",
        props: { gap: "md" },
        children: [
          {
            type: "change-summary",
            props: {
              title: "Weekly Pulse",
              period: "Dec 7 → Dec 14",
              kpis: [
                { label: "Active Users", value: "14,820", numericValue: 14820, delta: "+18.4%", trend: "up", tone: "ok" },
                { label: "P95 Latency", value: "218", numericValue: 218, unit: "ms", delta: "−142 ms", trend: "down", tone: "ok" },
              ],
              goal: { label: "Revenue", current: 17000, target: 25000, currentLabel: "$17k", targetLabel: "$25k" },
              changes: [{ label: "Conversion", prev: "6.1%", curr: "7.4%", delta: "+1.3 pts", tone: "ok" }],
            },
          },
          {
            type: "smart-recommendation",
            props: {
              title: "DB Tier",
              options: [
                { id: "m20", label: "Dedicated M20", recommended: true, cost: "$195/mo", confidence: 92, summary: "Lower P95." },
                { id: "shared", label: "Shared", cost: "$120/mo", confidence: 55, summary: "Lower bill." },
              ],
            },
          },
          {
            type: "decision-input",
            props: {
              title: "Offsite",
              questions: [
                { type: "select", label: "City", options: ["Austin", "Lisbon"] },
                { type: "toggle", label: "Draft note", defaultValue: true },
              ],
            },
          },
          {
            type: "email-draft",
            props: {
              to: "alex.chen@example.com, finance-team@example.org",
              subject: "Q4 [Update](https://evil.example) <script>",
              content: "Hi team, ready for review.",
            },
          },
          {
            type: "progress-tracker",
            props: {
              title: "Launch Readiness",
              steps: [
                { label: "Dry run", status: "done" },
                { label: "Release notes", status: "pending" },
              ],
            },
          },
          {
            type: "CitedAnswer",
            props: {
              title: "Compliance",
              segments: [{ text: "Regional residency guaranteed", sourceIds: [1] }],
              sources: [{ id: 1, title: "Security Addendum", quote: "Stored in EU-Central.", url: "javascript:alert(1)" }],
            },
          },
          {
            type: "comment-thread",
            props: {
              title: "MSA §8.2",
              quote: "Liability capped at 3 months.",
              replies: [{ author: "Legal Review", role: "assistant", text: "Below 12-month floor." }],
            },
          },
          {
            type: "RadialGauge",
            props: { title: "Monthly Run Goal", value: 67.1, displayValue: "67.1%", summaryBadge: "312 of 465" },
          },
          {
            type: "ComparisonBars",
            props: {
              title: "Credits by Capability",
              headlineValue: "443",
              headlineUnit: "cr",
              bars: [
                { label: "Search", value: 98 },
                { label: "Docs", value: 190, highlight: true },
              ],
            },
          },
        ],
      },
    });

    const types = Object.values(spec.ui.elements).map((e) => e.type);
    for (const expected of [
      "ChangeSummary",
      "RecommendationCard",
      "DecisionCard",
      "DraftCard",
      "ProgressTracker",
      "CitedAnswer",
      "ReviewThread",
      "RadialGauge",
      "ComparisonBars",
    ]) {
      assert.ok(types.includes(expected), `Expected normalized type ${expected}`);
    }

    const cited = Object.values(spec.ui.elements).find((e) => e.type === "CitedAnswer")!;
    const sources = cited.props.sources as { url?: string }[];
    assert.equal(sources[0].url, undefined, "Unsafe javascript: citation URLs must be stripped");

    const bundle = await buildVisualExportBundle(spec);
    assert.equal(bundle.svgs.length, 2, "Expected standalone SVGs for RadialGauge and ComparisonBars");
    assert.ok(bundle.svgs.every((f) => f.svg.startsWith("<svg")));
    assert.doesNotMatch(bundle.markdown, /\[Update\]\(https:\/\/evil\.example\)|<script>/, "Exported Markdown must escape untrusted model punctuation");

    const { visualsInstructions } = await import("../plugins/visuals/manifest.ts");
    const manual = visualsInstructions("smart");
    assert.match(manual, /ChangeSummary/);
    assert.match(manual, /RecommendationCard/);
    assert.match(manual, /DecisionCard/);
    assert.match(manual, /DraftCard/);
  });
});
