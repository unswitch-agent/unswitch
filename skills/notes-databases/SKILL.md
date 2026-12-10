---
id: notes-databases
name: Note trackers & Obsidian Bases
description: Build structured note trackers and tables in Built-in Notes or inline Obsidian Bases YAML views inside Obsidian vault notes.
category: notes
tags:
  - bases
  - obsidian-bases
  - tracker
  - database
  - table
  - kanban
  - notes
  - obsidian
version: 1.0.0
publisher: unswitch
license: MIT
attribution: Adapted from Obsidian Skills by Steph Ango (MIT)
defaultEnabled: true
requires: []
about: Generalizes Obsidian Bases so you can organize projects, reading lists, tasks, and collections as clean Markdown trackers in Built-in Notes or as inline Obsidian Bases YAML blocks inside Markdown notes in an Obsidian vault.
does:
  - Builds clean frontmatter-backed index tables and status trackers via notes_write for Unswitch Built-in Notes (with optional Excel export via create_spreadsheet).
  - Authors valid inline ```base YAML blocks inside .md notes for Obsidian vaults (filters, formulas, table/cards/list/kanban views, sorting, and summaries).
  - Follows YAML quoting, Duration arithmetic, and note.* property rules so Obsidian Bases views render cleanly.
  - Respects Unswitch host file safety rules (uses inline base blocks inside .md notes instead of disallowed .base file writes).
examples:
  - Build a reading list tracker in my Notes with status, author, and rating columns
  - Create an Obsidian Bases kanban and table view inside Projects/Dashboard.md grouped by status
  - Set up a task tracker note with overdue formulas for my Obsidian vault
---
# Note Trackers & Obsidian Bases

Organize collections of notes (tasks, projects, reading lists, contacts, meeting logs) into structured views across **Unswitch Built-in Notes** and **Obsidian vaults** using `notes_list`, `notes_search`, `notes_read`, and `notes_write`.

## Adapt to the User's Workspace

### Mode A: Unswitch Built-in Notes (or Notion)
When the user is not using an Obsidian vault:
1. Give each individual item note consistent YAML frontmatter (`title`, `status`, `owner`, `priority`, `due`, `tags`) or organize items cleanly in a dedicated tracker note.
2. Create or update an index/tracker `.md` note (e.g., `Projects/Tracker.md` or `Reading List.md`) with:
   - Grouped sections by status (`## Active`, `## Planned`, `## Completed`) or priority
   - Clean GFM Markdown tables (always leaving a blank line before the table) with exact columns and links/paths to detail notes
   - Summary totals at the top (counts by status, overdue count)
3. Offer `create_spreadsheet` if the user also wants a downloadable `.xlsx` workbook for sorting/filtering outside Notes.

### Mode B: Obsidian Vault (Inline Obsidian Bases)
Unswitch restricts direct host writes in Notes to safe `.md` notes (not standalone `.base` files). In Obsidian, Bases can be embedded **directly inside any `.md` note** using a passive ```` ```base ```` fenced YAML block (which works cleanly with `notes_write` and supports `this` referencing the containing note!). If the user specifically wants a standalone `.base` file, provide the validated YAML block in chat so they can save it manually in Obsidian.

Load `functions.md` via `load_skill` (`id: "notes-databases"`) for the complete Obsidian Bases function & operator reference.

## Inline Obsidian Bases Syntax

````markdown
```base
filters:
  and:
    - file.hasTag("project")
    - 'file.ext == "md"'

formulas:
  days_until_due: 'if(due, (date(due) - today()).days, "")'
  is_overdue: 'if(due, date(due) < today() && status != "done", false)'

properties:
  note.status:
    displayName: "Status"
  formula.days_until_due:
    displayName: "Days Left"

views:
  - type: table
    name: "Active Projects"
    filters:
      and:
        - 'status != "done"'
    sort:
      - property: due
        direction: ASC
      - property: file.name
        direction: ASC
    order:
      - file.name
      - status
      - due
      - formula.days_until_due
    summaries:
      formula.days_until_due: Average

  - type: kanban
    name: "Board"
    groupBy:
      property: note.status
      direction: ASC
    groupOrder:
      - Planned
      - In Progress
      - Done
    order:
      - file.name
      - due
```
````

## Key Obsidian Bases Rules & Common Pitfalls

- **View types**: `table`, `cards`, `list`, `kanban` (requires `groupBy`), `map` (requires lat/lng properties + Maps plugin).
- **Prefix note properties in `properties:`**: always write `note.status:` (bare `status:` is ignored for `displayName`). In `filters`, `order`, `sort`, and `groupBy`, bare `status` or `note.status` both work.
- **Sort direction**: must be uppercase `ASC` or `DESC` inside objects `{ property, direction }`.
- **Duration arithmetic**: subtracting two dates returns a `Duration`, not a number—access `.days`, `.hours`, or `.minutes` BEFORE calling `.round(0)` (e.g., `(date(due) - today()).days.round(0)`).
- **Null guards**: guard optional note properties with `if(due, ..., "")`.
- **YAML quoting**: wrap formulas containing double quotes in single quotes (`'if(done, "Yes", "No")'`), and quote strings containing `:` or special YAML characters.
- **Security**: never use `dataviewjs` or script code blocks—pure declarative ```` ```base ```` YAML is passive and safe.
