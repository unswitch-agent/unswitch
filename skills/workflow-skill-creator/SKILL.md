---
id: workflow-skill-creator
name: Workflow to skill builder
description: Save what a chat did as a skill to start again, or build a skill folder with reference guides.
category: general
tags:
  - workflow
  - workflow-skill-creator
  - skill
  - skill-creator
  - custom-skill
  - template
  - automation
  - reusable
  - productivity
version: 2.0.0
publisher: unswitch
license: CC-BY-4.0
attribution: Adapted from Google DeepMind Science Skills (CC-BY-4.0 / Apache-2.0)
defaultEnabled: true
requires: []
about: >
  Opens a review where you read, change and approve a skill written from this
  chat. For a process that needs its own reference guides, it plans a skill
  folder with you instead.
does:
  - Opens the review of a skill written from this chat, which you approve on the screen
  - Plans a skill folder with you when the process needs checklists, templates or guides
  - Checks existing skills and connections to reuse them instead of duplicating
  - Outputs copy-ready SKILL.md and reference files with safe manual save steps
examples:
  - Save this chat as a skill
  - Package this research and summary process as a custom Unswitch skill
  - Help me design a skill with a checklist and a template for the weekly report
---
# Workflow to Skill Builder

## Start here: save this chat as a skill

When the person wants to repeat what this chat did, call `skill_save`. It takes no arguments. Unswitch writes the skill from the chat and opens a review with a name and one text, which the person changes and approves on the screen. Then say in one short sentence that they can look it over.

- Do **not** interview them first, propose a plan or write the skill out in chat. The review is where they change it.
- Nothing is saved until they approve it. Never say that it is saved.
- Later they start it with the **Skills** button in the message box, by typing `/`, or by naming it. If something is missing then, the assistant asks.
- Without `skill_save` in your tools, tell them to use **Save as skill** under the last answer. Temporary chats, Today's own chats and chats from other apps can't become skills.

Continue below **only** when the person asks for a skill with its own reference guides, templates or translations, or wants files to share. That is a **skill folder**, which they save by hand.

## Skill Folder vs. Scheduled Task

Clarify which mechanism fits best before designing:

- **Skill folder** — Reusable, on-demand workflow instructions invoked whenever the user asks in chat or voice (runs zero code and grants zero extra permissions).
- **Scheduled task** — Recurring unattended run created via the chat header's calendar-clock icon or `...` menu → **Turn into scheduled task**.

If the user wants the workflow to run automatically on a schedule, note that they can combine both: save a skill for the instructions, then schedule a task that follows it.

## Phase 1: Iterative Brainstorming

Complete this and get approval on the design plan before drafting any `SKILL.md` content.

Ask **2–3 focused questions per round**. Wait for the user's answers before moving to the next round. Skip questions the chat already answered unambiguously.

### Round 1 — Understand the Workflow
Summarize what you observed in the chat, then ask:
1. "Here is my understanding of the workflow: [summary]. Is this accurate, and what would you change?"
2. "What are the expected inputs and outputs each time you run it?"
3. "Do you expect to trigger this on demand, or also run it on a recurring schedule?"

### Round 2 — Flexibility & Error Handling
For each key step, clarify how strict it should be:
1. "If [step X] fails or returns no results, should the assistant ask you, try a fallback approach, or stop and report clearly?"
2. "Which steps must use a specific method, source, or format, versus steps where judgment is fine?"
3. "Which edge cases should be surfaced explicitly instead of handled quietly?"

### Round 3 — Reuse Existing Skills & Connections
Before asking, call `search_skills` to check whether existing Unswitch skills already cover part of the workflow.
1. "I found existing skill(s) [names] that cover [steps]. The new skill should reference them with `load_skill` rather than repeating their instructions. Are there any other skills or apps to include?"
2. "Which connected apps are required (so we can list them in `requires`), and which are optional?"
3. "Do you have checklists, style rules, or templates that should live in `references/*.md` to keep the main `SKILL.md` compact?"

### Round 4 — Scope & Metadata
1. "We covered [steps]. Should anything be added or left out?"
2. "Confirm these details for the skill card:"
   - Proposed lowercase slug `id` (e.g., `weekly-digest`) — must not match any built-in skill or plugin ID
   - Display `name`
   - One-line `description` (at most 140 characters)
   - `category` (canonical category ID from `references/unswitch-skill-format.md`, or a custom label)
   - Short `tags` and 2–3 clickable `examples`

### Round 5 — Validation (Optional)
1. "Give me one sample prompt and what a good result looks like so we can test the skill once you enable it."

### Ready-to-Design Checklist
Proceed to Phase 2 only when you know:
- Purpose, scope, inputs, and outputs
- Strict vs. flexible steps and error handling
- Existing skills and connections to reuse
- Slug `id`, `name`, `description` (`<= 140` chars), `category`, `tags`, and `examples`
- Whether optional `references/*.md` or `locales/*.json` files are needed

## Phase 2: Design Plan (Wait for Approval)

Present a compact design summary covering:
1. **Metadata** — `id`, `name`, `description` (include character count), `category`, `tags`, `requires`, `about`, `does`, and `examples`.
2. **Planned files** — `SKILL.md`, any `references/*.md` guides, and any optional `locales/<tag>.json` overlays.
3. **Reused skills & tools** — existing skill IDs loaded via `load_skill` and connected apps/built-in tools used.
4. **Error handling & safety** — how missing inputs, failed lookups, or approval-gated actions should behave.

Wait for explicit user confirmation before drafting Phase 3.

## Phase 3: Draft the Zero-Code Unswitch Skill

Load `references/unswitch-skill-format.md` with `load_skill(id: "workflow-skill-creator", reference: "unswitch-skill-format.md")` before emitting the final files.

Follow every Unswitch skill invariant:
- **Zero-code declarative files only:** only `.md`, `.txt`, and `.json` files (never scripts, binaries, or executables). Any calculation or tabular analysis inside a workflow should instruct the assistant to use `run_code` or built-in document tools.
- **Size & naming limits:** each file must stay at or below 128 KiB, at most 24 reference files per skill, and reference filenames must match `/^[a-z0-9][a-z0-9._-]{0,63}\.(?:md|txt)$/i`.
- **Model-agnostic instructions:** write clear workflow steps that work across any model, chat, voice, and scheduled task; do not hardcode vendor-specific slash commands or proprietary syntax.
- **No extra permissions & no secrets:** a skill never grants extra permissions and must never store API keys, passwords, or tokens—credentials belong strictly in **Settings** or **Connections**. Keep approval gates intact for sends, shares, edits, and deletions.
- **No shadowing:** verify the chosen `id` does not match an existing built-in skill or installed plugin. Note that `defaultEnabled: true` is ignored for personal skills; user-added skills start off until toggled on in **Skills & Plugins**.

### Saving Rules (Critical)

`SKILL.md` is protected by Unswitch's host-file safety rules. **Never** attempt to write `SKILL.md` (or skill folders) into a shared host folder or **Notes** using file or notes tools.

Instead, output the complete contents of each file in clearly labeled fenced code blocks in chat, and give the user these manual save steps:

1. Save `SKILL.md` (and any `references/*.md` or `locales/*.json`) under your personal Unswitch skills folder:
   - **macOS:** `~/Library/Application Support/Unswitch/skills/<id>/SKILL.md`
   - **Linux:** `~/.local/share/unswitch/skills/<id>/SKILL.md` (or `$XDG_DATA_HOME/unswitch/skills/<id>/SKILL.md`)
   - **Windows:** `%LOCALAPPDATA%\Unswitch\skills\<id>\SKILL.md`
   - **Source checkout shortcut:** `npm run new-skill -- <id> --user` scaffolds the folder and starter files.
2. Open **Skills & Plugins** in Unswitch (refresh or restart if the folder was just created) and toggle the new skill on.
3. Avoid symlinks—Unswitch ignores symlinked skill folders and reference files.

## Phase 4: Validation

After the user saves and enables the skill:
1. Offer to test it with their sample prompt (or a fresh prompt that should match its `tags` and `description`).
2. Confirm `search_skills` finds it and `load_skill` loads its instructions cleanly.
3. Suggest tight refinements if any step was ambiguous, verbose, or missed an edge case.
