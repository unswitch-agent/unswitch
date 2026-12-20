# Skills

**Skills** are declarative, zero-code workflow guides that teach the assistant how to handle specialized jobs (such as drafting contracts, building spreadsheets, organizing notes, or preparing sales call briefs).

A skill:
- Runs **zero code** (all document generation runs through Unswitch's sandboxed `document-worker`; Python inspection/analysis runs inside Gondolin via `run_code`)
- Grants **zero extra permissions** (it can only use tools and connections the user already enabled)
- Works identically across **every model and assistant engine** (Pi providers and Claude Code), in **chat, voice, and scheduled tasks**
- Is completely inspectable word-for-word inside the app (**Skills & Plugins → Details**)

## Scalable Progressive Loading

To keep system prompts fast and compact as the library grows, declarative skills are **not** dumped wholesale into every prompt:

1. The system prompt includes a compact O(1) summary of active skill categories (plus eager instructions for active code-backed plugins). When the local multilingual embedding model (`Xenova/multilingual-e5-small`) is downloaded, high-confidence relevant skill IDs + 1-line descriptions for the current turn are hinted alongside it without injecting full `SKILL.md` bodies or tainting built-in lookups.
2. When a request matches a specialized workflow, the model calls the local catalog tool `search_skills(query, category?, kind?, limit?)` to find relevant ready skills (and discoverable plugins). `search_skills` uses hybrid lexical + multilingual semantic search (Reciprocal Rank Fusion across 100 languages) when the offline embedding worker is downloaded, and falls back immediately to lexical search otherwise.
3. The model calls `load_skill(id, reference?)` to load the exact `SKILL.md` body — or an optional bundled reference guide from `references/*.md` — on demand.
4. Both tools enforce live enablement (`state === "ready"`), scheduled-task eligibility (`SCHEDULE_DEFAULTS`), separate vector namespaces (`skills:builtin:<locale>` vs `skills:user:<userId>:<locale>`), and disclosure-taint boundaries (built-in skill lookups never taint a chat; reading a user-authored `<DATA_DIR>/skills/` skill marks the chat with `"personalization"`).

## Built-in Skills (65 across 13 Categories)

Canonical category IDs are defined in [shared/skill-categories.ts](../shared/skill-categories.ts):

| Category ID | Label | Built-in Skills |
|---|---|---|
| `documents` | Documents & Design | `documents`, `docx`, `xlsx`, `pptx`, `pdf`, `theme-factory`, `frontend-design` |
| `notes` | Notes & Knowledge | `notes-markdown`, `json-canvas`, `notes-databases` |
| `productivity` | Productivity & Comms | `inbox-triage`, `meeting-prep`, `weekly-review`, `internal-comms`, `task-management` |
| `finance` | Finance & Accounting | `financial-statements`, `variance-analysis`, `reconciliation`, `close-management`, `journal-entry-prep` |
| `hr` | Human Resources | `interview-prep`, `draft-offer`, `onboarding`, `performance-review`, `comp-analysis` |
| `legal` | Legal & Compliance | `review-contract`, `triage-nda`, `compliance-check`, `legal-risk-assessment`, `legal-brief` |
| `marketing` | Marketing | `content-creation`, `campaign-plan`, `brand-review`, `email-sequence`, `seo-audit` |
| `operations` | Operations | `process-doc`, `runbook`, `vendor-review`, `status-report`, `risk-assessment` |
| `product` | Product Management | `write-spec`, `roadmap-update`, `synthesize-research`, `competitive-brief`, `metrics-review`, `sprint-planning` |
| `sales` | Sales | `account-research`, `sales-call-prep`, `call-summary`, `draft-outreach`, `handle-objection`, `pipeline-review`, `deal-review` |
| `small-business` | Small Business | `cash-flow-snapshot`, `invoice-chase`, `ap-processor`, `payroll-prep`, `tax-season-organizer`, `proposal-builder` |
| `research` | Research & Health | `openfda`, `clinical-trials`, `europepmc`, `pubmed` |
| `general` | General | `unswitch-guide`, `workflow-skill-creator` |

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for upstream Apache 2.0, MIT, and CC-BY 4.0 attributions and full license texts.

## Adding Your Own Skill (Zero Code)

You do not need to edit source code or rebuild the app to add a personal skill. Use `npm run new-skill -- <id> --user` for a personal skill or omit `--user` for a built-in skill. Translate the starter text in the generated locale files. For a personal skill, you can omit translations and use the defaults in `SKILL.md`.

```text
<DATA_DIR>/skills/my-skill/
├── SKILL.md
├── references/            # optional on-demand Markdown guides
│   └── checklist.md
└── locales/
    └── pt-BR.json         # optional translation overlay
```

Default `<DATA_DIR>` locations:
- **macOS:** `~/Library/Application Support/Unswitch/skills/`
- **Linux:** `~/.local/share/unswitch/skills/` (or `$XDG_DATA_HOME/unswitch/skills/`)
- **Windows:** `%LOCALAPPDATA%\Unswitch\skills\`
- **Custom / dev override:** `$UNSWITCH_DATA_DIR/skills/` when `UNSWITCH_DATA_DIR` is set

Security limits on discovered skills:
- Built-in skill IDs and installed plugin IDs are reserved so custom folders cannot shadow a built-in skill or code-backed plugin — pick a distinct folder name / `id`.
- `SKILL.md`, `locales/*.json`, and `references/*.md` (or `.txt`) must be regular files (symlinks and symlinked directories are refused), at most 128 KiB each, and reference filenames must match `/^[a-z0-9][a-z0-9._-]{0,63}\.(?:md|txt)$/i`.
- Built-in skills under `skills/` may only contain `.md`, `.txt`, and `.json` files — no scripts, binaries, or executables.
- `defaultEnabled: true` is honored only for built-in skills; user-added skills start off until enabled in **Skills & Plugins**.

## `SKILL.md` Format

Every skill is a Markdown file with YAML frontmatter followed by the workflow instructions loaded on demand:

```markdown
---
id: release-notes
name: Release notes
description: Turn recent changes into clear, user-friendly release notes.
category: product
tags:
  - release-notes
  - changelog
  - product
version: 1.0.0
publisher: You
license: Apache-2.0
attribution: Optional attribution note
requires: []
about: >
  Drafts structured release notes grouped by what changed for users,
  fixes, and upgrade notes.
does:
  - Groups updates into user-facing highlights and fixes
  - Rewrites technical jargon into plain language
  - Saves the final notes as a document you can edit
examples:
  - Write release notes from these bullet points
  - Turn this changelog into a short customer update
---
# Release Notes

When the user asks for release notes:

1. Group changes under Highlights, Improvements, and Fixes.
2. Focus on what changed for the reader, not internal implementation details.
3. Offer to create a clean document artifact once the draft looks good.
```

### Frontmatter Fields

| Field | Required | Description |
|---|---|---|
| `id` | No | Unique slug (defaults to the folder name) |
| `name` | Yes | Display name shown in the UI |
| `description` | Yes | One-line summary shown on the skill card (keep concise, under ~140 chars) |
| `category` | No | Canonical category ID from `shared/skill-categories.ts` (or a custom label for personal skills) |
| `tags` | No | Search keywords used by UI search and `search_skills` |
| `version` | No | Semantic version string (default `1.0.0`) |
| `publisher` | No | Author or publisher name |
| `license` | No | SPDX license identifier (e.g. `Apache-2.0`, `MIT`) |
| `attribution` | No | Short upstream attribution notice displayed in the details modal |
| `requires` | No | List each required [connection group](../shared/connection-requirements.ts) (`email`, `calendar`, `drive`) on its own indented `- ` line. Each needs one enabled provider. Use an [app ID](../shared/types/connections.ts) only for features specific to that app. Use `[]` when connections are optional. |
| `defaultEnabled` | No | Built-in skills only: `true` enables the skill on fresh installs |
| `about` | No | Longer plain-language overview shown in the details modal |
| `does` | No | Bullet list of concrete steps the skill performs |
| `examples` | No | Sample prompts the user can click to start a chat |

### Choosing connections

Inbox triage requires `email`. Meeting prep and Weekly review require both `email` and `calendar`. One Outlook connection can cover both, or a user can combine separate providers. A scheduled task needs an eligible provider in each group.

For personal skills that previously used `gmail`, `google-calendar` or `google-drive` as shorthand, switch to `email`, `calendar` or `drive` to accept other providers. An app ID now requires that specific app.

For built-in skills, `npm run check-locales` checks requirements, instructions, tags, references and translations. Use group names for interchangeable providers. The app supplies provider names in search and in the connection picker.

## Localizing a Skill

Add a JSON file at `locales/<locale>.json` (for example `locales/pt-BR.json`) alongside `SKILL.md`. Any fields present in the JSON overlay replace the English defaults when that locale is active:

```json
{
  "name": "Notas de versão",
  "description": "Transforma mudanças recentes em notas de versão claras.",
  "category": "Gestão de Produto",
  "tags": ["notas-de-versao", "changelog", "produto"],
  "attribution": "Nota de atribuição opcional",
  "about": "...",
  "does": ["..."],
  "examples": ["..."],
  "instructions": "Instruções opcionais traduzidas..."
}
```

If `instructions` is omitted from the locale overlay, the English Markdown body is used (the harness still instructs the assistant to reply in the user's chosen language). Run `npm run check-locales` after adding or editing any built-in skill.
