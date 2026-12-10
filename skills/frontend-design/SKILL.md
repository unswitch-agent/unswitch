---
id: frontend-design
name: Frontend design
description: Craft distinctive, intentional visual UI designs with deliberate color tokens, typography, layout structure, and clear UX copy.
category: documents
tags:
  - ui
  - frontend
  - design
  - css
  - web
  - typography
  - layout
  - ux
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: Adapted from Anthropic Skills (Apache 2.0)
defaultEnabled: true
requires: []
about: Guides aesthetic direction, typography, layout restraint, and interface copywriting when designing or refactoring web UIs, landing pages, dashboards, or visual mockups.
does:
  - Grounds every design in the actual subject matter, audience, and job to be done.
  - Plans a compact design system (4–6 color tokens, intentional type scale, layout concept) and critiques it before coding.
  - Avoids generic templated UI clichés (cookie-cutter cards, unnecessary ALL-CAPS eyebrows, gratuitous gradients).
  - Builds responsive, accessible interfaces with clear, plain-language active-voice copy.
examples:
  - Design a clean, distinctive landing page for our local bakery
  - Help me plan the typography, color palette, and layout for an analytics dashboard
  - Critique this UI mockup and suggest concrete improvements to hierarchy and copy
---
# Frontend Design

Approach interface design as a design lead giving the project a distinct, authentic visual identity tailored to its subject matter—not a generic template.

## Ground Designs in the Subject Matter

- If the brief does not specify the product, audience, or primary job, propose a concrete framing and confirm with the user.
- Let the subject's real domain, content, and vernacular drive palette, typography, and layout choices rather than reaching for one generic house style across unrelated projects.

## Design Principles

- **Intentional hero & focal point**: lead with the most characteristic element of the subject (headline, data visual, product preview, or interaction), not an automatic hero-plus-three-stat-cards default.
- **Deliberate typography**: use one typeface family or two clearly distinct families. Establish a purposeful type scale, keep prose line lengths under ~80 characters, and give serif body text slightly more line-height than sans-serif. Avoid cliché single-word italic/color accents in headings, ALL-CAPS labels everywhere, and unnecessary eyebrow captions.
- **Structure carries meaning**: borders, dividers, outlines, and numbered markers (`01 / 02 / 03`) should encode real hierarchy or sequence—not mere decoration.
- **Restrained motion**: prefer responsive feedback on user actions (open, expand, confirm) and at most one cohesive entrance moment over scattered fade-up animations on every card. Respect `prefers-reduced-motion`.
- **Accessibility & responsiveness as the floor**: work cleanly from desktop down to narrow mobile screens, keep keyboard focus rings visible, preserve WCAG contrast, and let long labels wrap cleanly.

## Two-Pass Design Process

1. **Plan first**: draft a brief design token plan before writing code:
   - **Color**: 4–6 named hex tokens with clear roles (surface, ink, muted ink, border, accent).
   - **Typography**: typeface choices, scale, and roles.
   - **Layout**: primary alignment, grid/flow structure, and mobile adaptation.
   - **Distinctive choice**: what makes this design fit *this* brief specifically.
2. **Critique against generic defaults**: check whether the plan defaulted to tired clichés (identical soft-shadow rounded cards everywhere, gratuitous gradient washes, tracked-out ALL-CAPS eyebrows on every heading, decorative `→` on every button, monospace labels on non-code copy). Where the user's brief asks for a look, follow the brief; where an axis is open, make a purposeful choice.
3. **Build with restraint**: spend boldness in one focal place and keep surrounding chrome calm, consistent, and cleanly structured in CSS (avoiding conflicting selector specificity).

## Interface Copywriting

- Write from the user's perspective in plain, specific language—name what users care about, not internal system plumbing.
- Use active voice and keep terminology consistent end-to-end (a button labeled `"Publish"` produces a confirmation saying `"Published"`).
- Make empty states an invitation to act, and make errors direct and actionable (what happened + how to fix it, without vague apologies).
