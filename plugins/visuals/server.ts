// Visuals plugin entrypoint: registers `show_visual` through HarnessPlugin.
// Uses a compact open tool schema validated strictly on the server against our Zod
// `@json-render/core` component catalog, storing both the validated `ui` spec and a
// Markdown summary on the artifact.

import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { VISUAL_HUES } from "../../shared/types/visual.ts";
import type { BuiltInHarnessPlugin } from "../../server/core/plugins.ts";
import { saveArtifact } from "../../server/core/tools.ts";
import { optionalJsonObject } from "../../server/routes/validation.ts";
import { LOCAL_USER } from "../../server/store/db.ts";
import { visualToMarkdown } from "./exportBundle.ts";
import { VISUALS_MANIFEST, visualsInstructions } from "./manifest.ts";
import { currentVisualMode, setVisualMode, visualSettingsStatus } from "./settings.ts";
import { validateVisualSpec } from "./validate.ts";

const quote = (s: unknown) => (typeof s === "string" && s.trim() ? `“${s.trim()}”` : "");

export const visualsPlugin: BuiltInHarnessPlugin = {
  manifest: VISUALS_MANIFEST,

  instructions: (ctx) => visualsInstructions(currentVisualMode(ctx)),

  formattingGuidance: ({ minimal, voice }) =>
    voice
      ? '- When asked for a visual or answering with quantitative trends, comparisons, or diagrams, call load_skill("visuals") first for the catalog and chart rules, then call show_visual while speaking a concise takeaway. Otherwise speak directly without calling show_visual.'
      : minimal
        ? '- Default to plain prose. Only when the user explicitly asks for a chart or diagram, call load_skill("visuals") first and then call show_visual.'
        : '- Default to clean Markdown for prose, summaries, and lists. Reserve show_visual for explicit visual requests, quantitative trends/comparisons, or structural diagrams (call load_skill("visuals") before your first show_visual call for the component catalog and chart-first rules).',

  tools: () => [
    {
      name: "show_visual",
      label: "Show visual",
      description:
        "Render an interactive vector chart, diagram, timeline, or structured data visual on screen (in chat and Voice Mode) from the json-render catalog. Use selectively: for explicit visual requests, quantitative data where charts reveal trends or comparisons, or structural diagrams — NOT for routine text summaries, qualitative lists, or incidental item counts. When visualizing numeric data, always include a chart component (LineChart, CandlestickChart, BarChart, or DonutChart) rather than cards alone.",
      parameters: obj(
        {
          title: str({ description: "Short clear title for the visual." }),
          subtitle: opt(str({ description: "Optional one-line context or timeframe." })),
          theme: opt(oneOf(VISUAL_HUES, { description: "Optional semantic accent hue." })),
          spokenSummary: opt(str({ description: "Optional concise 1–2 sentence takeaway." })),
          ui: obj(
            {},
            {
              open: true,
              description:
                "json-render component tree: either nested `{ type, props, children }` (e.g. Stack containing Grid + LineChart) or flat `{ root, elements }`.",
            },
          ),
        },
        { open: true },
      ),
      running: (a) => `Creating visual ${quote(a?.title) || ""}`.trim(),
      readsPrivateData: false,
      readsUntrustedExternal: false,
      run: (args, ctx) => {
        const spec = validateVisualSpec(args);
        const markdown = visualToMarkdown(spec);
        const art = saveArtifact(ctx, {
          kind: "visual",
          title: spec.title,
          visual: spec,
          markdown,
        });
        const count = Object.keys(spec.ui?.elements ?? {}).length;
        return {
          text: `Displayed visual "${spec.title}" (${count} elements, id ${art.id}). It is now visible live on screen (including in Voice Mode) and exportable as PDF or Markdown+SVG. Keep your reply to a concise 1–3 sentence takeaway instead of repeating raw numbers.`,
          summary: "Visual ready",
          artifactId: art.id,
        };
      },
    },
  ],

  routes: (runtime) => {
    const router = new Hono();
    router.get("/settings", (c) => c.json(visualSettingsStatus(runtime.contextFor(LOCAL_USER))));
    router.post("/settings", async (c) => {
      const body = await optionalJsonObject(c);
      if (!body) return c.json({ error: "Send a JSON object." }, 400);
      if (body.mode !== "smart" && body.mode !== "on-demand") {
        return c.json({ error: 'Choose "smart" or "on-demand" for visual mode.' }, 400);
      }
      return c.json(setVisualMode(runtime.contextFor(LOCAL_USER), body.mode));
    });
    return router;
  },
};
