---
id: theme-factory
name: Theme factory
description: Apply 10 curated professional color palettes and font pairings (or generate a custom theme) to slides, documents, visuals, and HTML artifacts.
category: documents
tags:
  - theme
  - colors
  - palette
  - typography
  - fonts
  - styling
  - design
  - slides
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: Adapted from Anthropic Skills (Apache 2.0)
defaultEnabled: true
requires: []
about: Provides 10 ready-to-use visual themes—each with hex color palettes, typography pairings, and audience guidance—plus a workflow to craft a bespoke theme for any deck, report, chart, or web page.
does:
  - Presents 10 curated themes with clear mood descriptions and ideal use cases.
  - Supplies exact hex color tokens and complementary header/body font pairings via its bundled themes reference.
  - Applies the chosen theme consistently across presentations, documents, visuals, or HTML/CSS layouts with strong contrast.
  - Generates a custom named theme on demand when none of the 10 presets fit.
examples:
  - Suggest three visual themes for our executive Q4 deck and apply the one I pick
  - Style this HTML landing page with the Ocean Depths theme
  - Create a custom color palette and font pairing for a sustainable coffee brand
---
# Theme Factory

Style presentations (`create_presentation`), reports, visual charts (`show_visual`), and HTML/CSS artifacts with cohesive color palettes and typography pairings.

When building PowerPoint decks via `create_presentation`, pass any preset theme slug directly in `theme` (`ocean-depths`, `sunset-boulevard`, `forest-canopy`, `modern-minimalist`, `golden-hour`, `arctic-frost`, `desert-rose`, `tech-innovation`, `botanical-garden`, `midnight-galaxy`) or pass `custom_theme` with explicit hex tokens and Office-safe fonts.

## Available Preset Themes

1. **Ocean Depths** — Deep Navy (`#1a2332`), Teal (`#2d8b8b`), Seafoam (`#a8dadc`), Cream (`#f1faee`). Corporate presentations, consulting decks, financial reports.
2. **Sunset Boulevard** — Burnt Orange (`#e76f51`), Coral (`#f4a261`), Warm Sand (`#e9c46a`), Deep Slate (`#264653`). Creative pitches, marketing decks, lifestyle brands.
3. **Forest Canopy** — Forest Green (`#2d4a2b`), Sage (`#7d8471`), Olive (`#a4ac86`), Ivory (`#faf9f6`). Sustainability reports, wellness, outdoor/organic brands.
4. **Modern Minimalist** — Charcoal (`#36454f`), Slate Gray (`#708090`), Light Gray (`#d3d3d3`), White (`#ffffff`). Architecture, design portfolios, modern proposals, data viz.
5. **Golden Hour** — Mustard (`#f4a900`), Terracotta (`#c1666b`), Warm Beige (`#d4b896`), Chocolate (`#4a403a`). Hospitality, culinary, artisan, autumn campaigns.
6. **Arctic Frost** — Ice Blue (`#d4e4f7`), Steel Blue (`#4a6fa5`), Silver (`#c0c0c0`), Crisp White (`#fafafa`). Healthcare, clean tech, precision engineering.
7. **Desert Rose** — Dusty Rose (`#d4a5a5`), Clay (`#b87d6d`), Sand (`#e8d5c4`), Deep Burgundy (`#5d2e46`). Fashion, beauty, interior design, boutique brands.
8. **Tech Innovation** — Electric Blue (`#0066ff`), Cyan (`#00ffff`), Dark Gray (`#1e1e1e`), White (`#ffffff`). Software launches, AI/ML showcases, startups.
9. **Botanical Garden** — Fern Green (`#4a7c59`), Marigold (`#f9a620`), Terracotta (`#b7472a`), Cream (`#f5f3ed`). Food/farm-to-table, botanical and natural products.
10. **Midnight Galaxy** — Deep Purple (`#2b1e3e`), Cosmic Blue (`#4a4e8f`), Lavender (`#a490c2`), Silver (`#e6e6fa`). Entertainment, gaming, luxury, creative agencies.

Load `themes.md` via `load_skill` for complete hex roles, typography pairings, and Office/web font fallbacks for all 10 themes.

## Workflow

1. **Recommend 2–3 fitting themes** based on the user's subject and audience (or list all 10 concisely if they want to browse). If the user already named a theme, proceed directly.
2. **Confirm the selection** (unless the user already asked you to apply a specific theme immediately).
3. **Apply consistently**:
   - Assign clear roles: dominant background (60–70%), surface/secondary (20–30%), sharp accent (≤10%), and high-contrast body text (WCAG AA ≥ 4.5:1).
   - Pair header and body typography consistently across all slides, sections, charts, or UI components.
4. **Custom theme option**: if none of the 10 presets fit, propose a named custom theme (4–5 hex tokens with explicit roles + heading/body fonts + rationale), confirm with the user, and apply it consistently.
