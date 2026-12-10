---
id: json-canvas
name: Visual canvases & mind maps
description: Create and edit JSON Canvas (.canvas) boards for Obsidian vaults and shared folders, or structured visual mind maps and outlines for Built-in Notes.
category: notes
tags:
  - canvas
  - json-canvas
  - mind-map
  - flowchart
  - diagram
  - obsidian
  - notes
  - visual
version: 1.0.0
publisher: unswitch
license: MIT
attribution: Adapted from Obsidian Skills by Steph Ango (MIT)
defaultEnabled: true
requires: []
about: Authors valid JSON Canvas 1.0 (.canvas) files with nodes, groups, and edges when working in an Obsidian vault or writable shared folder, and adapts gracefully to structured Markdown mind maps or live visuals when using Built-in Notes.
does:
  - Builds valid JSON Canvas 1.0 (.canvas) files with unique 16-char hex IDs, clean spacing, groups, and verified edge references.
  - Strictly complies with Unswitch canvas safety rules (text, file, and group nodes only—no external link/url nodes or active scripts).
  - Generalizes for Built-in Notes users by creating structured Markdown mind-map/board notes via notes_write (and pairing with show_visual when enabled).
  - Validates JSON structure, escaping, and layout coordinates before writing.
examples:
  - Create a project mind map .canvas file in my Obsidian vault for the Q3 launch
  - Map out our product onboarding flow visually and save an outline in my Built-in Notes
  - Add a new milestone group and connected nodes to my Roadmap.canvas file
---
# Visual Canvases & Mind Maps (JSON Canvas + Built-in Notes)

## Adapt to the User's Workspace

1. **Obsidian vault or writable shared folder (`.canvas` supported)**:
   - Use `files_read` / `files_write` (inside a shared vault folder) to create or edit `.canvas` JSON files following the JSON Canvas 1.0 spec below.
   - Note that `notes_write` manages `.md` notes only; `.canvas` files in a shared Obsidian vault are written through `files_write` and validated by Unswitch's safe canvas rules.
2. **Unswitch Built-in Notes (when not using Obsidian or a shared `.canvas` folder)**:
   - Do not fail or ask the user to install Obsidian. Instead:
     - Save a clean, visual-first Markdown board or mind-map note via `notes_write` (using grouped `##` sections, hierarchical bullets, status tables, and ASCII/Mermaid flow diagrams).
     - When the Visuals plugin is enabled (`show_visual`), render an interactive diagram or flowchart on screen alongside the saved note.

Load `examples.md` via `load_skill` (`id: "json-canvas"`) for complete project board, mind map, and flowchart templates.

## JSON Canvas 1.0 Format (Safe Unswitch Subset)

```json
{
  "nodes": [],
  "edges": []
}
```

### Allowed Node Types (Security Rules)

Unswitch validates `.canvas` files at the host boundary. Follow these rules strictly:
- **Allowed `type` values**: `"text"`, `"file"`, `"group"`.
- **Forbidden**: NEVER emit `"type": "link"` nodes or any `"url"` field in a `.canvas` file—Unswitch refuses external URL/iframe embeds in canvases. To reference a website, put an ordinary Markdown link `[Label](https://...)` inside a `"text"` node instead.
- **No active note syntax**: never include `dataviewjs`, `templater`, `<%`, active HTML tags, or remote `![](https://...)` embeds inside `text` nodes.
- **Safe `file` paths**: relative paths inside the vault only (no leading `/`, no `..`, no dotfiles like `.obsidian/`), targeting supported note/media extensions (`.md`, `.txt`, `.png`, `.jpg`, `.pdf`, etc.).

### Node Attributes

| Attribute | Required | Details |
|---|---|---|
| `id` | Yes | Unique 16-character lowercase hex string (e.g. `"6f0ad84f44ce9c17"`) |
| `type` | Yes | `"text"`, `"file"`, or `"group"` |
| `x`, `y` | Yes | Top-left pixel coordinates (integers; negative allowed) |
| `width`, `height` | Yes | Dimensions in pixels (align to multiples of 10 or 20) |
| `color` | No | Preset `"1"` (red), `"2"` (orange), `"3"` (yellow), `"4"` (green), `"5"` (cyan), `"6"` (purple), or hex `"#RRGGBB"` |
| `text` | For `text` | Markdown content (use JSON `\n` for newlines, escape `\"`) |
| `file`, `subpath` | For `file` | Relative vault path and optional `#Heading` subpath |
| `label` | For `group` | Optional heading label for the container group |

### Edges

| Attribute | Required | Details |
|---|---|---|
| `id` | Yes | Unique 16-char hex ID |
| `fromNode`, `toNode` | Yes | Must match existing node IDs in `nodes` |
| `fromSide`, `toSide` | No | `"top"`, `"right"`, `"bottom"`, `"left"` |
| `fromEnd`, `toEnd` | No | `"none"` or `"arrow"` (default `toEnd: "arrow"`) |
| `color`, `label` | No | Optional preset/hex color and descriptive edge label |

## Layout & Validation Checklist

- Space sibling nodes 60–100 px apart; leave 30–50 px padding inside `group` containers.
- Recommended sizes: small text `240×110`, medium text `340×200`, large text `460×340`, file preview `380×260` (multiply width ~1.5× for CJK text).
- Before writing: verify valid JSON (properly escaped quotes and `\n`, never literal `\\n`), all IDs unique across nodes + edges, all `fromNode`/`toNode` references resolve, and zero `link`/`url` properties exist.
