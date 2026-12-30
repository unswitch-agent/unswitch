# Unswitch Skill Folder Format Reference

This is for skill folders with their own files. A skill made from a chat needs none of this: call `skill_save`.

Use this schema when drafting a zero-code personal skill for `<DATA_DIR>/skills/<id>/`.

## Directory Layout

```text
<DATA_DIR>/skills/<id>/
├── SKILL.md
├── references/            # Optional on-demand Markdown or text guides
│   └── checklist.md
└── locales/               # Optional translation overlays
    └── pt-BR.json
```

Default `<DATA_DIR>` locations:
- **macOS:** `~/Library/Application Support/Unswitch/skills/`
- **Linux:** `~/.local/share/unswitch/skills/` (or `$XDG_DATA_HOME/unswitch/skills/`)
- **Windows:** `%LOCALAPPDATA%\Unswitch\skills\`
- **Custom override:** `$UNSWITCH_DATA_DIR/skills/`

## Limits & Security Rules

- Only `.md`, `.txt`, and `.json` files (no scripts, binaries, or executables).
- Regular files only (symlinks and symlinked directories are refused).
- Maximum file size: **128 KiB** per file.
- Maximum references: **24** files in `references/`.
- Reference filenames must match: `/^[a-z0-9][a-z0-9._-]{0,63}\.(?:md|txt)$/i`.
- Skill `id` must match: `/^[a-z0-9][a-z0-9_-]{0,63}$/` and must not collide with any built-in skill or plugin ID.
- `defaultEnabled: true` is honored only for built-in skills; personal skills start disabled until enabled in **Skills & Plugins**.
- Never place API keys, tokens, passwords, or private account IDs inside `SKILL.md`, `references/`, or `locales/`.

## Frontmatter Fields

| Field | Required | Notes |
| --- | --- | --- |
| `id` | No | Lowercase slug; defaults to the folder name. |
| `name` | Yes | Short display title shown in **Skills & Plugins**. |
| `description` | Yes | Concise one-line summary (`<= 140` chars) shown on the skill card and in search. |
| `category` | No | Canonical category ID below, or a custom label for personal skills. |
| `tags` | No | Array of search keywords (include synonyms and common phrasing). |
| `version` | No | Semantic version string (default `1.0.0`). |
| `publisher` | No | Use `local` or your name for personal skills. |
| `license` | No | Optional SPDX identifier (e.g., `MIT`, `CC-BY-4.0`, `Apache-2.0`). |
| `attribution` | No | Optional upstream credit shown in the Details dialog. |
| `requires` | No | Use `email`, `calendar` or `drive` for any provider in that group. Put each requirement on its own indented `- ` line. Each needs one ready connection. Use an exact app ID only for app-specific features. Use `[]` if connections are optional. |
| `about` | No | Plain-language overview shown in the Details dialog. |
| `does` | No | Bullet list of concrete behaviors shown in the Details dialog. |
| `examples` | No | 2–3 sample prompts the user can click to start a chat. |

### Canonical Category IDs

`documents`, `notes`, `productivity`, `finance`, `hr`, `legal`, `marketing`, `operations`, `product`, `sales`, `small-business`, `research`, `general`.

## Starter `SKILL.md` Template

```markdown
---
id: my-workflow
name: My workflow
description: Concise one-line summary under 140 characters.
category: productivity
tags:
  - workflow
  - summary
version: 1.0.0
publisher: local
requires: []
about: >
  Plain-language overview of what this workflow accomplishes and when to use it.
does:
  - First concrete step performed by the assistant
  - Second concrete step performed by the assistant
examples:
  - Run my workflow on these notes
  - Create a brief using my workflow format
---
# My Workflow

Brief summary of the goal and when to use this skill.

## Inputs & Prerequisites

- List expected inputs, files, or optional connected apps.
- Reference existing Unswitch skills with `load_skill` instead of duplicating them.

## Workflow

1. **Gather inputs:** Collect only the context needed for this run.
2. **Execute steps:** Follow strict steps verbatim; apply judgment where noted.
3. **Deliver output:** Specify exact structure, format, or artifact offer.

## Error Handling & Limits

- State what to do on missing data, empty results, or unavailable apps.
- Respect user approval prompts for sending, sharing, editing, or deleting.
```

## Optional Locale Overlay (`locales/<tag>.json`)

```json
{
  "name": "Meu fluxo",
  "description": "Resumo curto em uma linha com até 140 caracteres.",
  "category": "Produtividade e Comunicação",
  "tags": ["fluxo", "resumo"],
  "about": "Visão geral em linguagem simples.",
  "does": ["Primeiro passo concreto", "Segundo passo concreto"],
  "examples": ["Execute meu fluxo nestas notas"]
}
```

If `instructions` is omitted from the locale overlay, Unswitch loads the English `SKILL.md` body and instructs the assistant to reply in the active interface language.
