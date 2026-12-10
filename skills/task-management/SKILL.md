---
id: task-management
name: Task management
description: Track, prioritize, add, complete, and extract commitments in your Built-in Notes or Obsidian To-Do.md (or connected Notion workspace).
category: productivity
tags:
  - tasks
  - todo
  - checklist
  - commitments
  - follow-ups
  - productivity
  - notes
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)
defaultEnabled: true
requires: []
about: Gives you a clean, lightweight task system inside your existing Notes workspace (To-Do.md) or connected Notion workspace—organizing active work, waiting-on items, someday ideas, and completed tasks.
does:
  - Keeps tasks structured into Active, Waiting On, Someday, and Done sections inside To-Do.md via notes_read and notes_write.
  - Highlights overdue, urgent, and long-waiting items when you ask what is on your plate.
  - Marks finished tasks complete with dates and moves them cleanly to Done.
  - Extracts commitments, follow-ups, and action items from meetings or messages and proposes adding them for your approval.
examples:
  - What is on my plate today and what am I waiting on?
  - Add a task to send the Q3 budget review to Sarah by Friday
  - Pull action items from these meeting notes into my To-Do list
---
# Task Management

Track commitments cleanly in the user's configured Notes workspace (**Built-in Notes** or **Obsidian** via `notes_read` / `notes_write` on `To-Do.md`, or **Notion** if Notion is their active notes provider). Every write goes through Unswitch's normal review card.

## Standard `To-Do.md` Structure

When creating `To-Do.md` from scratch (or offering to organize an unstructured list), use four clear sections:

```markdown
# To-Do

## Active

## Waiting On

## Someday

## Done
```

If `To-Do.md` already exists, preserve the user's existing sections and formatting conventions instead of overwriting their layout.

### Task Item Format
- Open task: `- [ ] **Task title** — context, for [person], due YYYY-MM-DD` (add indented sub-bullets for brief details)
- Waiting on someone: `- [ ] **Item** — waiting on [person] since YYYY-MM-DD`
- Completed task: `- [x] ~~Task title~~ (YYYY-MM-DD)`

## Core Workflows

1. **"What's on my plate?" / "My tasks"**:
   - Read `To-Do.md` with `notes_read` (check `notes_list` first if the filename might differ).
   - Summarize **Active** and **Waiting On** concisely, calling out overdue deadlines and anything stalled for more than a few days.
2. **"Add a task" / "Remind me to..."**:
   - Add the new item under **Active** (or **Waiting On** / **Someday** if appropriate) with bold title, person, and due date when mentioned.
3. **"Done with X" / "Finished X"**:
   - Locate the matching item, change `[ ]` to `[x]`, add today's completion date, and move it under **Done**.
4. **Extracting commitments from meetings, emails, or chats**:
   - Spot explicit commitments made by the user, assigned action items, and follow-ups owed by others.
   - Present the proposed list briefly and offer to add them to `To-Do.md` via `notes_write`.
5. **Cleanup**:
   - Suggest archiving or clearing completed items older than ~1–2 weeks when **Done** grows long.
