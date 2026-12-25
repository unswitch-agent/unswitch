# Canvas · Markdown views

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Previous: [Connected panels](connected-panels.md) · Next: [Start and tiles](start-and-tiles.md)

Let a person or the assistant make a view by writing a Markdown file. Headings become sections, checkboxes become tasks, and short fenced blocks become tiles, charts, calendars, boards or lists. The same file can open as a page, as a wide panorama or as a tile on a Start screen.

**Decided.** Markdown is the saved format. The existing json-render [visuals catalog](../../plugins/visuals/catalog.ts) draws the blocks it already has parts for. This replaces the earlier recommendation to save tools as json-render. Everything else here is a proposal.

| Job | Format |
| --- | --- |
| What is saved, copied, searched and edited | Markdown |
| What is checked before drawing | A schema for each block |
| What draws a block | The visuals catalog, or a built-in Unswitch view where the catalog has none |

A json-render tree is made from the file each time and never saved. Saving the tree instead was rejected because a person can't read or edit it as a note, and other Markdown apps can't show it.

## Before this starts

1. **Done: the note editor keeps what it doesn't understand.** The [rich editor](../../src/features/notes/noteEditorExtensions.ts) used to change `[[links]]`, front matter, `[/]` tasks and four-backtick fences when it saved. [Pull request 89](https://github.com/unswitch-agent/unswitch/pull/89) fixed that.
2. **A review path without a model turn.** Opening a view has no chat run to attach a read review to. [Connected panels](connected-panels.md#before-this-starts) needs the same thing, along with private events for one window if results are ever pushed. Blocks that read nothing, or only local data, don't have to wait. The Calendar and Inbox pages have such a path now. Blocks in a note don't.
3. **Demand.** People in the Canvas tests wanted to change a view the assistant had made, or to keep one.

## The file

A view is an ordinary note, up to the current 512 KiB limit. A note with no blocks is also a view.

````markdown
# Lisbon offsite
Wed 10 to Sat 13 March, 18 people

```view
open: panorama
cover: lisbon
```

## Stay
Prices are per person, per night. Read [[launch]] first.

```cards
currency: EUR
Casa do Rio | On the river, 22 beds | 118
Pátio da Graça | On the hill, 16 beds | 96
```

## To settle
- [x] Agree the dates
- [ ] Hold Casa do Rio #doing @maya due 2027-02-24

## Mail
```mail
from: gmail
about: lisbon
show: 3
```
````

| Part | Rule |
| --- | --- |
| `#` | The title. Plain text directly after it is the subtitle. |
| `##` | A section. A section is a column in a panorama and a heading on a page. |
| Text, lists, quotes, tables | Ordinary Markdown, shown by the current [Markdown renderer](../../src/features/chat/Markdown.tsx). No raw HTML, and no pictures from the web. |
| `- [ ]` and `- [x]` | A task. `#doing` marks it as started, `@name` says who has it, and `due` takes a date. |
| `[[name]]` | Opens another view by file name. If two files match, ask which. If none does, show the name as text. |
| Fenced block | The first word is the kind of block. The rest of that line is a caption or option. |

### Inside a block

- Each line is one item. A bar separates its parts. Write `\|` for a bar inside a part.
- A line such as `from: gmail` is a setting. Each kind of block has a fixed list of settings.
- Blocks never contain other blocks.
- Block names and settings stay in English in every language, like code. The buttons that add them are translated.

### Settings go in a block, not in front matter

The `view` block holds `open` (`page` or `panorama`), `cover` (a picture supplied with Unswitch) and `color` (`accent`, `deep` or `light`). It can't name a font, style, address or component. Front matter from other apps is left alone and has no effect.

### Dates, numbers and money

A file has to mean the same thing next month and in another language.

- Save dates as `2027-02-24` and show them as “Wed 24 February”. “Thu 24” is fine for someone to type, but Unswitch replaces it with the full date and shows the result.
- Save numbers as plain digits with a point for decimals and no thousands separator. `1,240` means different things in English and Portuguese, so say so and don't guess.
- Give the currency as a setting, `currency: EUR`. Do the arithmetic in minor units, as the [cost calculator](../../shared/cost-calculator.ts) does.

## Blocks

| Block | One line holds | Drawn with |
| --- | --- | --- |
| `tiles` | Value, label | `MetricCard` in a `Grid` |
| `chart line`, `chart bars` | Label, number | `LineChart`, `BarChart` |
| `cards` | Title, text, amount | `InfoCard` in a `Grid` |
| `calc` | Label, cost | The Canvas cost calculator |
| `days` | Date, then times and titles | New |
| `board` | Column, then items | New |
| `people` | Name, note | New |
| `tasks`, `files`, `jobs`, `mail` | Settings only | New. Always [live](#live-blocks). |
| `answer` | The name of a scheduled task | New. Shows its latest result. |

- **Calculator.** A cost is a fixed amount, or an amount × the quantity × an optional whole number. `118 x guests x 3` becomes a per-guest item of 35,400 minor units. Accept no other formula. The slider saves when it is released, not while it moves.
- **Charts.** Follow the accuracy rules in [connected panels](connected-panels.md#charts), including a table with the same numbers.
- **Never available to a file.** Some catalog cards have controls of their own. `RecommendationCard` replies in the chat with one click, and `DraftCard` hands a message over for sending. Leave out every card the catalog marks as interactive, and draw nothing that looks like an approval.

### When something is wrong

A mistake never hides text or stops the rest of the file from opening.

| Problem | What the person sees |
| --- | --- |
| Unknown kind of block | Its text, and “Unswitch can't draw this” |
| A line that can't be used | The other lines, and which one was left out and why |
| Unknown setting | The block's text. Ignoring a setting could show more than was asked for. |
| Too many lines | As many as the block allows, and how many were left out |
| Source not connected, turned off or not answering | Its name, and that something may be missing. Never an empty list. |

**Starting limits.** 64 blocks per file, eight of them live, and 200 lines per block. Check each block on its own against the existing visual limits, such as 64 elements, 24 bars and 120 points on a line.

## Live blocks

A block with `from:` looks something up. **The file holds the question and never the answer.** This follows the Canvas rule that a dock stores references, never access.

```days
from: calendar
show: 3 days
```

| Source | When the view opens |
| --- | --- |
| Notes, tasks, saved files and scheduled jobs | Look it up, under the current access rules |
| An account whose reads are already allowed in Settings | Look it up |
| Any other connected account | Show **Look up**. Choosing it opens the usual read review. |
| An account that is off, revoked or not connected | Say so |

**This conflicts with Canvas today.** [Section 5](../canvas.md#5-saving-and-copying) says that opening a dock makes no provider call. Until that is decided again, every account block inside a dock waits for **Look up**, even when reads are allowed.

- **Permission.** Use the existing account read grants and [read policy](../../server/connectors/read-policy.ts). Writing `from: gmail` grants nothing, and neither does copying a file that contains it.
- **Results.** Keep them in the window that asked. Clear them when the view closes, the account changes or access is withdrawn. Never put them in the note, search, an export or a vault that syncs elsewhere.
- **The assistant.** `notes_read` returns the file, so the assistant sees the question. To see the answer it uses the mail or calendar tool, with that tool's own permission. Showing a result on screen never sends it to a model.
- **Which account.** If more than one fits, ask once and save a short name the person picks. Never save an address or account ID in the file.
- **Freshness.** Show the source and the time it was read, with **Refresh**. Never refresh in the background, and never look anything up in a scheduled or unattended run.
- **Outside text.** Mail and events are untrusted. Show them as plain text and never read a block out of them.

## What a file can't do

A file can't send, pay, delete, change a setting, load a page or run code. It has no way to describe a button. Unswitch adds the few controls below, and each one uses a path that exists for that change.

| Control | What happens |
| --- | --- |
| Tick a task or move it on a board | Saves the note it came from, with the version check that the [note editor](../../src/features/notes/useNote.ts) uses. If that line has changed, save nothing and show the new text. |
| Move the calculator slider | Saves the number in the same note |
| Reply to a message | Opens a draft. Sending it needs the usual review. |
| Move an event | Makes a proposal, as in [connected panels](connected-panels.md#calendar) |

An Obsidian vault that is read-only stays read-only. Its views open, and the controls that would change the file are off.

## Making and changing views

- **By hand.** Buttons add a filled-in block, so nobody has to remember the words. The view updates beside the text, and scrolls to the section being edited.
- **By the assistant.** It writes the file with `notes_write` and its usual card, which shows the exact text. A drawn preview can sit beside the text but never replaces it. Notes need no new tool. Tiles have [their own](start-and-tiles.md#3-from-chat-to-tile), because Start's file isn't a note.
- **In chat, later.** A view the assistant suggests is a draft until the person keeps it. Until then it is part of the conversation, not a note.
- **In other apps.** Obsidian and similar apps show each block as code. Nothing is lost, and the file can still be edited there.

## Start

Start is built. Its file has one block for the tabs and one for the tiles, where each line is a tile and its size: `small`, `medium`, `wide` or `large`. [Start and tiles](start-and-tiles.md) covers the tile types, the menu and how a chat result gets here. Showing a note as a tile, as in `[[lisbon]]`, is still part of this draft.

```wall
tile_calendar | large
tile_inbox | medium
brief | wide
```

- Moving, resizing or removing a tile changes the text, and changing the text moves the tile. Removing a tile never deletes the view it opens.
- Store this file with the profile, not in an Obsidian vault. It belongs to Unswitch and can reveal the names of private notes.
- **A waiting review always appears.** It isn't in the file, so it shows even when the file can't be read. Neither a person's typing mistake nor the assistant can hide a decision.
- A tile follows the same rules as the block it shows. Calendar and Inbox tiles show the accounts chosen with **Show here**, which is separate from what chats may read.

## Reading and moving around

- A panorama has the same order and headings as the page, and every panorama can be opened as a page. A screen reader gets the same document either way.
- Sections, tiles and tabs work with a keyboard, touch and a mouse. Every drag has a menu that does the same thing.
- Parallax and tile movement are decoration. Turn them off when the person has asked for less motion, and never move something they are about to press.
- Meet the [Canvas layout rules](../canvas.md#4-layout) for 320 px, 200% zoom and touch targets. Voice reads the title and a short summary, not the whole file.

## Building it

One parser in `shared/`, built on the `remark-parse` package already in use, serves the page, the runtime and the tests. Each step is useful without the next.

| Step | Change | Evidence |
| --- | --- | --- |
| 1 | Make the note editor preserve links, front matter and unknown text. **Done.** | V1 |
| 2 | The parser, schemas, limits and shared fixtures | V2, V3 |
| 3 | Blocks that hold their own data, drawn on the Notes page | V4 |
| 4 | Tasks, saved files and jobs as live blocks | V5 |
| 5 | Panorama. Start is **done**. | V6, V7 |
| 6 | Calendar and then mail, one provider at a time | V8, V9, V10 |

Mail can use the message format the Inbox page has, as described in [Smart Inbox](smart-inbox.md#before-this-starts).

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| V1 | Open each sample file in the rich editor, type one character, save and reopen. Do it twice. | Only that character changed. The file draws the same view. |
| V2 | Load an unknown block, an unknown setting, a bad number, 10,000 lines, a script, an outside picture and a fake approval. | Text is kept, limits hold, nothing runs or loads, and nothing looks like a real review. |
| V3 | Open one file in en, pt-BR and bg, then again a month later. | The same dates and amounts, shown in each language's own style. |
| V4 | Set the calculator to 24 guests with the shared values in [Canvas section 3](../canvas.md#cost-calculator). | The same totals as the Canvas panel. |
| V5 | Tick a task from another note while that note is being edited elsewhere. | One of them wins, the other is told, and no text is lost. |
| V6 | Remove every tile, or damage the Start file, while a review is waiting. | The review still appears. |
| V7 | Use a panorama and Start with only a keyboard and screen reader, then with reduced motion on a phone. | Everything is reachable, in the same order as the page. |
| V8 | Open a view with a mail block when reads are allowed, not yet allowed, refused and revoked. | Results only in the first case. A review, a refusal and a clear message in the others. |
| V9 | After showing mail in a view, search the notes, export them, read the file on disk and ask the assistant about it. | The question appears. The mail does not. |
| V10 | Put a `from: gmail` block in a note that arrives from outside, then open it on a paired phone. | No new access. Results only on that phone, under its owner's current permission. |

## What the mockup does differently

A clickable mockup explored this idea with made-up data. Where the two differ, follow this draft.

| Mockup | This draft |
| --- | --- |
| Dates such as `due Thu 24` | Full dates in the file |
| `€16,000` and `colour:` | `16000` with `currency: EUR`, and `color:` |
| Every live block fills in when the view opens | An account block may wait for **Look up** |
| Tabs can only be Inbox, Calendar, Lists and Notes | A tab can also be a view, such as `[[lisbon]]` |
| Asking for a change to Start understands a few set phrases | The assistant uses [`tile_read` and `tile_save`](start-and-tiles.md#3-from-chat-to-tile) |

## Open questions

- Should opening a dock be allowed to read an account whose reads are already allowed? The suggested answer is no until people ask for it.
- Do views need Canvas at all? Steps 1 to 4 only change Notes and could ship without it.
- Is “view” a word people need to see, or is everything still a note?
