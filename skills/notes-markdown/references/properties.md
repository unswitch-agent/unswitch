# Properties (YAML Frontmatter) Reference

Properties live in a YAML block at the very top of a `.md` note and work cleanly in both Obsidian vaults and Unswitch Built-in Notes.

```yaml
---
title: My Note Title
date: 2026-03-15
tags:
  - project
  - important
aliases:
  - Alternative Name
status: in-progress
owner: Alex
completed: false
due: 2026-04-01
---
```

## Supported Property Types

| Type | Example |
|---|---|
| Text | `title: Quarterly Plan` |
| Number | `priority: 2` |
| Checkbox (boolean) | `completed: true` |
| Date | `date: 2026-03-15` |
| Date & Time | `due: 2026-04-01T14:30:00` |
| List | `tags: [project, q2]` or indented YAML `- item` list |

## Quoting Rules
- Always quote wikilinks in YAML (`related: "[[Other Note]]"`) because unquoted `[[Other Note]]` parses as a nested YAML list.
- Quote strings containing `:`, `#`, `@`, `[`, `]`, `{`, `}`, or leading special characters (`title: "Launch: Phase 2"`).

## Tags
- Inline tags: `#tag`, `#nested/tag`, `#q2-launch` (must contain at least one non-numeric character; spaces end a tag).
- Frontmatter `tags` list: omit the leading `#` inside YAML (`- project/alpha`).
