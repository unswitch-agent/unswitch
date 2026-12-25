---
id: notes-markdown
name: Structured Markdown & Obsidian notes
description: Create and organize clean Markdown notes in Unswitch Built-in Notes or Obsidian vaults—frontmatter, checklists, tables, wikilinks, and callouts.
category: notes
tags:
  - notes
  - markdown
  - obsidian
  - wikilinks
  - frontmatter
  - callouts
  - tags
  - knowledge-base
version: 1.0.0
publisher: unswitch
license: MIT
attribution: Adapted from Obsidian Skills by Steph Ango (MIT)
defaultEnabled: true
requires: []
about: Generalizes Obsidian Flavored Markdown best practices so they work seamlessly whether you use Unswitch's Built-in Notes workspace or a linked Obsidian vault—strictly through Unswitch's sandboxed note tools.
does:
  - Uses notes_list, notes_search, notes_read, notes_write, and notes_organize to manage notes safely (never host shell CLIs).
  - Adapts syntax automatically to your active workspace—clean GFM + frontmatter + clickable checklists for Built-in Notes, plus wikilinks, callouts, and embeds for Obsidian vaults.
  - Organizes notes with consistent YAML properties, tags, and clean folder hierarchies.
  - Enforces Unswitch note safety rules (no active scripts, no remote tracking images, no edits inside .obsidian/).
examples:
  - Create a structured project hub note in my Notes with frontmatter, tasks, and links to related notes
  - Reorganize my meeting notes using consistent YAML properties and tags
  - Format this research summary as an Obsidian note with callouts and wikilinks
---
# Structured Markdown & Obsidian Notes

Create and maintain clean, durable Markdown notes across **Unswitch Built-in Notes** and **Obsidian vaults** using `notes_list`, `notes_search`, `notes_read`, `notes_write`, `notes_organize`, and `notes_delete`. Never use host shell commands or edit `.obsidian/` configuration folders.

## Adapt to the User's Notes Workspace

Check which workspace the user uses (from system context or `notes_list` header):

- **Unswitch Built-in Notes** (TipTap GFM editor):
  - Prefer standard **GitHub Flavored Markdown**: clear `#`/`##`/`###` headings, bold/italic/strikethrough, nested bullet and numbered lists, clickable task checkboxes (`- [ ]` / `- [x]`), blockquotes, fenced code blocks, and GFM tables (always leave a blank line before a table).
  - Use clean YAML frontmatter (`title`, `date`, `tags`, `status`) when structured metadata helps organization, or concise metadata lines if the user prefers minimalist visual notes.
  - Reference related notes by exact relative path or clear title (e.g., `See Projects/Alpha.md` or `[[Alpha]]` if the user wants Obsidian-compatible links).
  - For highlighted callouts in Built-in Notes, standard blockquotes (`> **Note:** ...`) render cleanly everywhere; Obsidian `> [!note]` callouts also remain legible plain text.
- **Obsidian Vault** (Obsidian Flavored Markdown):
  - Use full Obsidian extensions below—wikilinks (`[[Note]]`), embeds (`![[Note]]`), callouts (`> [!type]`), YAML properties, inline tags (`#topic/subtopic`), comments (`%%hidden%%`), highlights (`==text==`), footnotes (`[^1]`), LaTeX math (`$...$` / `$$...$$`), and Mermaid diagrams (` ```mermaid `).

For detailed Obsidian syntax tables, load `callouts.md`, `embeds.md`, or `properties.md` via `load_skill` (`id: "notes-markdown"`).

## Core Syntax Reference

### YAML Properties (Frontmatter)
```yaml
---
title: Project Alpha
date: 2026-03-15
tags:
  - project
  - active
status: in-progress
aliases:
  - Alpha Launch
---
```
Always quote wikilinks inside YAML (`related: "[[Roadmap]]"`) so YAML does not parse `[[...]]` as a nested array.

### Internal Links & Wikilinks (Obsidian & Portable Conventions)
- `[[Note Name]]` — link by filename (links resolve by filename, not by `aliases`; write `[[Note Name|Display Alias]]` for custom text).
- `[[Note Name#Heading]]` — link to a heading; `[[Note Name#^block-id]]` — link to a paragraph marked with `^block-id`.
- Inside Markdown tables, escape alias pipes as `[[Note\|Alias]]` so the pipe does not split the table cell.
- Use standard `[label](https://...)` for external web links.

### Embeds (Obsidian Vaults)
- `![[Note Name]]` or `![[Note Name#Heading]]` — embed a note or section.
- `![[Attachments/diagram.png|600]]` — embed a local vault image with optional width.
- `![[Docs/spec.pdf#page=3]]` — embed a local PDF page.

### Callouts (Obsidian) & Blockquotes (Universal)
```markdown
> [!important] Key Deadline
> First milestone is due on **March 30**.
```
Common Obsidian types: `note`, `tip`, `info`, `todo`, `abstract`, `warning`, `danger`, `success`, `failure`, `question`, `example`, `quote`. Add `-` or `+` after `]` for foldable callouts (`> [!faq]-`).

### Tags, Tasks & Formatting
- Tags: `#tag` or `#parent/child` (must contain at least one non-numeric character; spaces end a tag).
- Tasks: `- [ ] Open task`, `- [/] In progress` and `- [x] Completed task`, with a due date as `📅 YYYY-MM-DD`. For to-do lists, load `task-management`: it has the full format the Tasks page reads.
- Highlights (Obsidian): `==highlighted text==`; Comments (Obsidian): `%%hidden note%%`.

## Unswitch Note Safety Rules (Mandatory)

Unswitch validates every note write at the host boundary and refuses unsafe content:
- **Never write active/executable note blocks**: no `dataviewjs`, `js-engine`, `templater`, `<% ... %>`, `run-js`, `meta-bind-*`, `button`, `jsx:*`, or `excalidraw-onload-script`.
- **Never write active HTML**: no `<script>`, `<iframe>`, `<object>`, `<embed>`, `<svg>`, `<style>`, `<form>`, or `on*=` event handlers.
- **Never embed remote images**: `![alt](https://...)` is refused to prevent tracking pixels—use local vault image embeds (`![[image.png]]`) or ordinary clickable links `[View image](https://...)`.
- **Never touch dotfiles or `.obsidian/`**: keep all note paths relative, clean, and non-hidden.
