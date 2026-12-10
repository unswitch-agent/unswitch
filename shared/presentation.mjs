// Shared declarative presentation schema, design-system themes, layout compiler, and Markdown export.
// Used identically by the browser SVG preview and the sandboxed pptxgenjs renderer.

import { addHeaderAndFooter, inferLayout, paletteForTone } from "./presentation/helpers.mjs";
import { compileChartSlide } from "./presentation/slides-charts.mjs";
import { CLOSING_ITEMS_PER_SLIDE, compileClosingSlide, compileQuoteSlide, compileTimelineSlide, extractClosingItems } from "./presentation/slides-closing.mjs";
import { compileColumnsSlide, compileContentSlide, compileMetricsSlide, compileSectionSlide, compileTableSlide, compileTitleSlide } from "./presentation/slides-content.mjs";
import { resolvePresentationTheme } from "./presentation/themes.mjs";
import { validatePresentationSource } from "./presentation/validate.mjs";

export {
  CHART_TYPES,
  MAX_BULLETS_PER_SLIDE,
  MAX_CHART_CATEGORIES,
  MAX_CHART_SERIES,
  MAX_COLUMNS,
  MAX_METRICS,
  MAX_NOTES_CHARS,
  MAX_SLIDES,
  MAX_STEPS,
  MAX_TABLE_COLS,
  MAX_TABLE_ROWS,
  PRESENTATION_THEMES,
  PRESENTATION_THEME_IDS,
  SAFE_OFFICE_FONTS,
  SLIDE_HEIGHT,
  SLIDE_LAYOUTS,
  SLIDE_WIDTH,
  resolvePresentationTheme,
} from "./presentation/themes.mjs";
export { validatePresentationSource } from "./presentation/validate.mjs";
export { isNumericCell, presentationToMarkdown } from "./presentation/markdown.mjs";

export function compilePresentation(source) {
  const { title, slides, presentation } = validatePresentationSource(source);
  const theme = resolvePresentationTheme(presentation.theme, presentation.customTheme);
  const rawTotalSlides = slides.length;
  const showSlideNumbers = presentation.showSlideNumbers !== false;

  const descriptors = [];
  slides.forEach((slide, rawIdx) => {
    const layout = inferLayout(slide, rawIdx, rawTotalSlides);
    const defaultTone =
      layout === "title" || layout === "section" || layout === "closing" || theme.defaultDark
        ? "dark"
        : "light";
    const tone = slide.tone ?? defaultTone;
    if (layout === "closing") {
      const items = extractClosingItems(slide);
      if (items.length <= CLOSING_ITEMS_PER_SLIDE) {
        descriptors.push({ slide, layout, tone, pageItems: items, itemOffset: 0 });
      } else {
        for (let offset = 0; offset < items.length; offset += CLOSING_ITEMS_PER_SLIDE) {
          descriptors.push({
            slide: offset === 0 ? slide : { ...slide, title: `${slide.title} (continued)` },
            layout,
            tone,
            pageItems: items.slice(offset, offset + CLOSING_ITEMS_PER_SLIDE),
            itemOffset: offset,
          });
        }
      }
      return;
    }
    descriptors.push({ slide, layout, tone });
  });

  const totalSlides = descriptors.length;
  const compiledSlides = descriptors.map(({ slide, layout, tone, pageItems, itemOffset }, index) => {
    const pal = paletteForTone(theme, tone);
    const elements = [];

    if (layout === "title") {
      compileTitleSlide(elements, { slide, theme, pal, presentation });
    } else if (layout === "section") {
      compileSectionSlide(elements, { slide, theme, pal, index });
    } else if (layout === "closing") {
      compileClosingSlide(elements, { slide, theme, pal, presentation, pageItems, itemOffset });
    } else if (layout === "quote") {
      compileQuoteSlide(elements, { slide, theme, pal });
    } else {
      const area = addHeaderAndFooter(elements, {
        theme,
        pal,
        slide,
        deckTitle: title,
        index,
        totalSlides,
        showSlideNumbers,
      });
      if (layout === "two-column") {
        compileColumnsSlide(elements, { slide, theme, pal, area, asCards: false });
      } else if (layout === "cards") {
        compileColumnsSlide(elements, { slide, theme, pal, area, asCards: true });
      } else if (layout === "metrics") {
        compileMetricsSlide(elements, { slide, theme, pal, area });
      } else if (layout === "table") {
        compileTableSlide(elements, { slide, theme, pal, area });
      } else if (layout === "chart") {
        compileChartSlide(elements, { slide, theme, pal, area });
      } else if (layout === "timeline") {
        compileTimelineSlide(elements, { slide, theme, pal, area });
      } else {
        compileContentSlide(elements, { slide, theme, pal, area });
      }
    }

    return {
      index,
      layout,
      tone,
      background: pal.bg,
      title: slide.title,
      ...(slide.notes?.trim() ? { notes: slide.notes.trim() } : {}),
      elements,
    };
  });

  return { title, theme, slides: compiledSlides };
}

