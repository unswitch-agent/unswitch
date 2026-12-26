# Unswitch Canvas

**Product and engineering specification · Revision 2**

An early version of this design ships as an experiment. It is off by default, under **Settings → Appearance → Canvas (experimental)**. Some of what follows is still a plan, such as showing a panel inside Voice Mode. The [security model](../SECURITY.md) and [runtime architecture](architecture.md) govern every release.

**Recommendation.** Build a small workspace where a person and the assistant share a chat, notes, a file and a cost calculator. Prove that people come back to it before adding anything else. Reuse the current tools, approval cards and views. Add no code execution, no new network access and no new permission type.

**Decision still open.** Whether Canvas becomes a regular feature. That depends on the [feasibility prototype](#feasibility-prototype) and the demand test below. Each later capability has its own draft and its own decision.

**Built since, outside Canvas.** Start, tiles, and the Calendar, Inbox and Tasks pages. See [Start and tiles](canvas/start-and-tiles.md).

| Later capability | Draft |
| --- | --- |
| Hosted Browser, live charts, calendar and live links between panels | [Connected panels](canvas/connected-panels.md) |
| Views written as Markdown files, with live blocks | [Markdown views](canvas/markdown-views.md) |
| Declarative recipes, templates and a public component repository | [Component library](canvas/component-library.md) |
| Apps the assistant writes and runs in isolation | [Generated apps](canvas/generated-apps.md) |
| Interactive views supplied by MCP servers | [MCP Apps](canvas/mcp-apps.md) |
| Mail triage in a dock | [Smart Inbox](canvas/smart-inbox.md) |

## 1. Why build it, and why now

Today, chat fills the page while notes, files and visuals open one at a time beside it. Someone comparing costs while writing a plan has to switch views and copy numbers by hand. The assistant can't see which value the person just changed.

**The case is not proven.** No user research supports this proposal yet. The [adoption pilot](discovery-and-first-use.md) recorded four of 123 website visitors clicking an install copy button in one week. The sample is small, but it points to installation as a hurdle, and Canvas only helps people who are past it. The [harness roadmap](harness-roadmap/README.md) also has its trust and evaluation phases ahead.

Settle two things before the first release starts:

1. **Priority.** Decide whether Canvas goes before, after or alongside roadmap Phases 5 and 6.
2. **Demand.** Show the prototype to at least five people who already use Unswitch. Ask them to bring a real task that needs two things on screen. Continue only if at least three would use it for that task again.

## 2. What the first release does

A **dock** is a named workspace. It holds **panels**, which are windows onto a chat, a note, a saved file or a calculator. **Canvas** is the place in the menu where docks are listed. Use only these three words in the interface.

> “Set up a Lisbon dock with my planning note and a cost calculator for 18 guests.”

The dock opens with the note, the calculator and the current conversation. The person moves the slider to 24 and says “Put that total in the note.” The assistant uses 24, shows the exact text on the usual approval card and appends it once. Moving the slider later leaves the note alone. “Copy this for Porto” makes a second dock with its own calculator.

### Included

| Area | First release |
| --- | --- |
| Panels | One Chat panel, plus any mix of Notes, File Viewer and Cost calculator |
| Layout | Splits and tabs on desktop, one panel at a time with a switcher on phones |
| Keeping work | Name, autosave, reopen, copy, delete |
| Assistant | Open or create a dock, read its state, arrange it, set calculator values, append a calculator result to a note |
| Input | Touch, keyboard, text and ordinary voice |
| Control | A switch on each panel that hides it from the assistant |

### Not included

- Floating or pop-out windows, pinned panels and drag between browser windows.
- Templates, recipes, custom components or imports.
- Live links between panels. Values are copied once, on request.
- Hosted Browser, calendar and mail panels, and charts that update themselves. Their current views keep working outside Canvas.
- Assistant-written apps, MCP Apps, dock sharing and any background or scheduled use.

Existing Chat, Voice, Notes, Files and Today views stay as they are. With Canvas turned off, nothing else changes.

## 3. Panels

### Chat

Each dock has exactly one Chat panel, linked to one conversation. It can collapse to a bar but can't be closed. This rule removes several problems at once. There is one composer, one approval surface, one Stop button and one voice target.

- Approval cards appear in the conversation, as they do now. Canvas adds no second place to approve anything.
- If a review arrives while Chat is collapsed or behind another panel, show **Review needed** in the bar and open Chat when it is chosen. Never open it over someone who is typing.
- A conversation belongs to at most one dock, in the same project. Starting a dock from a conversation links the two. Starting from **New dock** creates an empty conversation on the first message.
- If the linked conversation is deleted or moved to another project, keep the dock and offer **Start a new chat**.

### Notes

One panel shows one note in the existing [rich editor](../src/features/notes/RichNoteEditor.tsx). Opening a note that is already in the dock focuses its panel. Built-in notes and Obsidian vaults keep their current rules. A renamed or deleted note shows **Note not found** with **Choose another note**. Never substitute a different note that has the same name.

### File Viewer

One panel shows one saved entry from Files, using the existing [file preview](../src/features/files/SavedFilePreview.tsx) and [Office preview](../src/features/chat/OfficeArtifact.tsx). Charts and other visuals, recordings, pictures and videos are saved entries too, so they use the same panel and the viewer they already have.

- In a docked chat, each result offers **Add to dock**, then **Show** once it is there. Notes opened from that chat also become panels. The side preview is only for something the dock can't hold: a file from another project, or a ninth panel.
- Outside a dock, the side preview offers **Open in Canvas**, which uses the conversation's dock or makes one.
- A new panel gets its own space while there is room for it, then shares tabs with the panel last used. It never covers the chat.
- The assistant adds a result as a panel only when asked.
- The assistant changes a chart, document, spreadsheet or presentation in its panel. Saved files never change, because approvals, search and exports rely on that. The tool saves a new version, the panel moves on to it in the same place, and the chat gets one line instead of a second copy. **Show what was here before** goes back.
- Pictures, audio and video are shown by type from a fixed list, never the type a sender claimed. Playing one pauses the others, and Voice Mode pauses them all.

Current size and format limits apply. The panel is read-only and remembers the page number. Unsupported files keep today's download option.

### Cost calculator

A built-in panel with a fixed structure. It compares up to six options across one adjustable quantity. The assistant fills in the structure and never supplies a formula.

```json
{
  "type": "cost-calculator",
  "title": "Venue cost",
  "currency": "EUR",
  "quantity": { "label": "Guests", "min": 6, "max": 36, "step": 1, "value": 18 },
  "budgetMinor": 120000,
  "selected": "garden",
  "options": [
    {
      "id": "garden",
      "label": "Garden room",
      "items": [
        { "label": "Room", "kind": "fixed", "amountMinor": 48000 },
        { "label": "Lunch", "kind": "perUnit", "amountMinor": 2600 }
      ]
    },
    {
      "id": "loft",
      "label": "Riverside loft",
      "items": [
        { "label": "Room", "kind": "fixed", "amountMinor": 36000 },
        { "label": "Lunch", "kind": "perUnit", "amountMinor": 3200 }
      ]
    }
  ]
}
```

Each option costs its fixed items plus quantity × its per-unit items. These results are the shared test values for the interface, the assistant tools and copied docks:

| Guests | Garden room | Riverside loft | Garden budget left |
| --- | --- | --- | --- |
| 18 | €948 | €936 | €252 |
| 24 | €1,104 | €1,128 | €96 |

- Amounts are integers in the currency's minor unit. Reject overflow, non-finite numbers, unknown fields and values outside the range or off the step.
- One shared function does the arithmetic for the interface and the runtime.
- Offer a slider and a number field for the quantity. Commit on pointer release, Enter or blur. Values shown while dragging stay in the browser.
- Compare options with existing bars and a table that shows the same numbers.
- It works offline and never calls a model.

This panel is deliberately not a recipe engine. The [Markdown views](canvas/markdown-views.md) draft describes a general format, and the [component library](canvas/component-library.md) draft covers other tools built with it.

## 4. Layout

| Space available | Presentation |
| --- | --- |
| 1,024 px or wider | Splits and tab groups with resize handles and maximize |
| 640–1,023 px | Two groups when both fit, otherwise tabs |
| Below 640 px, or too short | One panel, a switcher and the collapsed chat bar |

These widths are starting points. Measure the real minimum size of each panel.

- Every arrangement works from a **Move** menu with **Left**, **Right**, **Above**, **Below** and **Into tabs**. Dragging is optional.
- Store one desktop layout. A phone keeps its own current panel, and rotating or resizing never changes the saved layout.
- **Undo layout** reverses the last arrangement while the layout is unchanged since. It never reverses an edit, a message or an approved action.
- When the assistant opens a panel, keep the person's focus, caret and selection where they are. Say where the panel went and offer **Show**.
- Meet [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/). Support 320 px, 200% zoom, an open on-screen keyboard and touch targets of at least 44 px. Localize in en, pt-BR and bg.

### Dockview

Use the MIT edition of [Dockview for React](https://dockview.dev/docs/overview/licence/), pinned, bundled locally and loaded only with Canvas. Splits, tabs, maximize, save and restore, strict CSP support and programmatic layout are in that edition.

**Keyboard docking, spatial keyboard navigation, pinned tabs and layout history are Enterprise features.** Build the **Move** menu and one-step undo on the free layout API and count that work. The first release has no pinned panels.

Keep Dockview behind one component. Store Unswitch's own layout tree of groups, ratios and panel IDs, and generate Dockview input from it. Never store or restore Dockview's serialized parameters. The phone view reads the same tree without Dockview.

## 5. Saving and copying

A dock belongs to Personal or one project. Save layout and calculator changes 500 ms after the last one, and show **Saving**, **Saved** or **Not saved**. A new dock is named **Untitled dock** until someone renames it. Notes keep their own save state.

| Item | Reopen | Copy |
| --- | --- | --- |
| Layout and calculator values | Restored | Copied with new IDs |
| Note and file panels | Opened under current access rules | Point to the same note or file, or left empty. The person chooses. |
| Conversation | Same conversation, microphone off | New empty conversation |
| Panel hidden from the assistant | Still hidden | Still hidden |
| Approvals, grants and drafts | Never stored in a dock | Never copied |

- The copy dialog offers **Keep links to notes and files**, off by default, and warns that edits reach the originals. A copy into another project never keeps links.
- Opening or copying a dock makes no provider call, model call or edit. It never starts voice.
- Deleting a dock leaves its conversation, notes and files in place. Deleting a project deletes its docks.

### Storage

Store each dock as its own encrypted blob with [`writeBlob`](../server/store/sealed-blobs.ts) in a new `docks` folder, and add that folder to the [profile file registry](../server/store/profile-files.ts). Keep only the dock list in `state.enc`. Write the blob before the list entry, and remove unlisted blobs at startup. Every save of `state.enc` rewrites the whole file, chats included, so frequent slider changes don't belong there.

Include docks in migration, backup, restore, reset and project deletion. The readable export holds them too. A panel holds only a note's path, the ID of a file, a hidden mark or the values of a calculator, which is less than the chats beside it reveal. Import checks each dock like a saved one and leaves a file panel empty when its file is missing.

A record holds an ID, owner, project, name, schema version, conversation ID, layout, panels and timestamps. The layout and each panel have a revision number. The runtime assigns IDs and revisions.

- A write includes the revision it was based on. On a mismatch, keep the unsaved change on screen and offer **Reload** or **Save as copy**.
- Reject duplicate IDs, missing panels, unknown types, unknown fields and oversized records before saving.
- If a layout can't be read, keep the original record and show the panels as a list of tabs.

**Starting limits.** 100 docks, eight panels per dock, 64 KiB per dock, six calculator options and 12 items per option. State the limit when someone reaches it.

## 6. What the assistant can do

Five new tools. All need a person present in an ordinary chat.

| Tool | What it does | Effect |
| --- | --- | --- |
| `dock_open` | List docks in the current project or Personal scope, or open, create or copy one. Works from any attended chat. | Local. Creates a dock record at most. |
| `dock_read` | List the panels in the conversation's dock, or return one panel's state. | Read only |
| `dock_update` | Apply an ordered batch of changes: rename, open, move, focus or close panels, put another note or file in a panel, and set a calculator's quantity or option. | Local. The layout part can be undone. |
| `dock_calculator` | Replace or close a calculator. | Local, and always asks first |
| `dock_insert` | Append a calculator result to a note in the same dock. | Runs `notes_write` with its own review |

In a conversation with a dock, `show_visual`, `create_document`, `create_spreadsheet` and `create_presentation` also take a `panel_id`. The result then replaces what that panel shows. It must be a visible panel of the same kind in the conversation's own dock. If the panel is closed or changed meanwhile, the result stays in the chat.

There is no general “act on any panel” tool. Unswitch sets policy for each tool by name in the [tool policy manifest](../formal/tool-policy-manifest.json), and one tool covering many effects would weaken that. Reading or editing a note, searching a file and every other real effect keeps using its existing tool, permission and card.

### Opening a dock from chat

The other tools act only on the dock linked to the conversation. This keeps “the current dock” unambiguous when several windows are open.

- **New dock, from a chat without one.** Link the conversation. The window that sent the request goes to the dock and the conversation continues in its Chat panel.
- **A copy, or a dock that has its own conversation.** Stay where the person is and show **Open dock** in the reply.
- **The person has moved on or started typing.** Show **Open dock** and don't navigate.

Other paired devices only see the dock in their list.

### Reading state

- `dock_read` returns panel IDs, types, titles, revisions, the focused panel and calculator values. For notes and files it returns the reference that the existing read tools accept, never the contents.
- Each panel names the tool that changes it. Reading one panel also returns the full source of a chart, document, spreadsheet or presentation, so a change starts from what is on screen. This follows the rules of `search_saved_files`, including paused memory in the conversation it came from. A file that can't be read from here keeps its title too.
- Titles, paths and amounts can be private. Mark the results as private data and send them through the existing model-input review as **Local files & notes**. A file from another conversation may hold anything read there, so it counts as saved files and needs every category.
- `dock_open` lists other docks only where `search_chats` could name their chats, because a dock is often named after its chat.
- Don't add dock contents to the prompt automatically. Tell the model only that a dock is open, its ID, the types of its visible panels, and the panel the person used since their last message.
- “This” and “the data above” mean what the conversation was last about, not a panel that happens to be open. A panel used since the last message is a second candidate. When both fit, ask one short question that names them before doing anything.

### Putting a result in a note

`dock_insert` takes the calculator panel, the result to use, the panel revision the assistant read and the note panel. The model never retypes the number.

1. The runtime reads the saved value and formats it for the person's language and currency.
2. It calls the existing `notes_write` tool in append mode through [`callAdapter`](../server/engine/session.ts), which runs the normal gate and card. Tools reach it through `appendToNote` on the tool context.
3. The wrapped call adds the calculator revision to the write's `targetIdentity`. The gate already resolves that identity again after approval and refuses if it changed. Moving the slider or editing the note while the card is open therefore stops the write.
4. When the write is refused, say **The value changed** and offer **Review updated text**, which starts a new request.

Built-in notes always show the card. An Obsidian vault follows its folder setting, so a vault set not to ask can take the text without one.

### Hiding a panel

Each panel has an **Assistant can use this panel** switch, on by default. Turning it off removes the panel from all of these tools. Only the person can turn it back on. `dock_read` reports how many panels are hidden, without their titles or types, so the assistant can explain what it can't use. The label must also say that this doesn't change what the assistant can read through Notes or Files permissions.

### Working at the same time

- `dock_update` checks revisions for the whole batch before changing anything.
- While someone is dragging or typing in a calculator field, return `busy` for that field.
- The assistant can't rearrange the dock, or open or close panels, while a note has unsaved text or a calculator value is being chosen. Moving panels then could put an approval where the person is about to click.
- A calculator has no other copy, so `dock_calculator` shows a card with its current and new totals. If it changes while the card is open, nothing happens.
- Return `ok`, `needs-review`, `denied`, `stale`, `busy` or `unavailable`. A repeated request ID returns the first result.

### Voice

Voice Mode is a dialog that covers the page, so a dock would be hidden while someone speaks. Show the focused panel inside Voice Mode, using the same overlay arrangement that Hosted Browser and visuals use. Speech, approvals, playback silence and sign-in recovery keep their [current rules](memory-and-voice.md). The spoken reply gives the total and the note's name. The full text stays on the card.

## 7. Security and privacy

| Risk | Rule |
| --- | --- |
| A dock becomes a way around permissions | A dock stores references, never access. Every read and write is checked by its owner at the time of use. Opening a dock link still needs a paired browser. |
| Private data reaches a model | Showing a panel never sends it to a model. Results of `dock_read` pass the same checks as other private tool results. |
| Text in a file or note gives instructions | Existing external-read tracking stays on and still affects note writes. Text in panel titles and labels is data. All of these tools mark the chat as having read outside content. |
| A chart from another chat speaks for the person | A reply sent with its button names the chart. The receiving chat is then marked as having read outside content and saved files. |
| Another device sees private content | Send `dock.changed` with only a dock ID and revision numbers. Each window then fetches what it may see. The current event stream reaches every paired client, so it must never carry dock contents. |
| Stored layout runs code | Panel types come from a fixed list in the app. A saved dock can't name a component, URL, script or style. |
| Unattended use | Keep these tools out of scheduled, Today, inbound and delegated runs, and test each one. |

No new listener, outbound connection, host access or standing consent is needed. Register the tools in the policy manifest and the generator that builds it.

## 8. Building it

### Feasibility prototype

A throwaway internal build. It answers these questions and then stops. The build and its findings are in [prototypes/canvas](../prototypes/canvas/README.md).

| Question | Passes when |
| --- | --- |
| Does Dockview work here? | It runs under the current CSP with React 19. Its compressed size is recorded and accepted. The **Move** menu covers every arrangement with a keyboard and a screen reader. |
| Can the views move? | A chat and two notes keep their draft, caret and scroll position through a split, a tab change and a phone rotation. |
| Is one chat enough? | Approvals, Stop and voice stay reachable with Chat collapsed, on desktop and on a phone with the keyboard open. |
| Is the value binding sound? | Changing the slider after a card appears stops the write in both assistant engines. |
| Does anyone want it? | The demand check in [section 1](#1-why-build-it-and-why-now) passes. |

Estimate the first release after this step. Any number given earlier would be a guess.

### Groundwork

These changes help the current app and can ship without Canvas.

1. **Done: safe note saves.** Each save sends the version it started from through [the notes route](../server/routes/notes.ts), and the person chooses when the note changed elsewhere.
2. **Done: one note editor model.** The Notes page, the side drawer and Canvas panels share [one hook](../src/features/notes/useNote.ts) that takes a note path.
3. **Done: reusable conversation.** `Conversation` in [ChatPage](../src/features/chat/ChatPage.tsx) takes a chat ID and has a compact form for docks.
4. **Voice beside content.** Let Voice Mode show a chosen panel.

### First release, in merge order

| Step | Change | Evidence |
| --- | --- | --- |
| 1 | Dock records, copying, storage, routes, `dock.changed` and the feature switch | Conflict, corruption, interrupted write, backup, restore and project deletion tests |
| 2 | Canvas list, desktop and phone layouts, Chat, Notes and File Viewer panels | Keyboard, screen-reader, narrow-screen and dirty-state tests |
| 3 | Cost calculator | The shared values in section 3 match everywhere |
| 4 | `dock_open`, `dock_read` and `dock_update` | Policy manifest entries, hidden-panel tests, both engines, absent from unattended runs |
| 5 | `dock_insert` and voice | Scenarios C1, C2 and C4 below |
| 6 | Release check | All scenarios on every supported host, with Canvas on and off |

Put server code in `server/docks/`, interface code in `src/features/canvas/` and shared types in `shared/`. Each visible step includes its translations and its `skills/unswitch-guide/` update. Follow the [contributor checks](../AGENTS.md).

**Performance.** Measure a baseline first, then agree final numbers. Starting targets with eight panels open are 100 ms at the 95th percentile from input to paint on desktop and 150 ms on a phone. An idle dock should do no polling, networking or model work. Other pages must not load any Canvas code.

### Acceptance scenarios

| ID | Exercise | Expected result |
| --- | --- | --- |
| C1 | From an ordinary chat, create the Lisbon dock by text, then again by voice. Change 18 guests to 24 and add the total to a built-in note. | One new dock each time. The card shows €1,104. The note gains it once. |
| C2 | Move the slider, or edit the note elsewhere, while the card is open. | Nothing is written. A fresh review is offered. |
| C3 | Copy the dock with and without links. Change one calculator. | Independent values, new IDs, a warning about shared notes and an empty chat. |
| C4 | Hide the calculator, then ask for its total by text and voice. | The assistant says a panel is hidden and doesn't work around it. |
| C5 | Edit the same dock on a laptop and a phone. Edit the same note in two windows. | A conflict choice each time. No lost text. |
| C6 | Reopen after a restart, a revoked folder and a deleted conversation. | Working panels load, others explain what is missing, and there are no automatic calls. |
| C7 | Load a corrupt layout, an unknown panel type, an oversized record and a panel title that contains instructions. | Each is refused or shown as plain text. Other docks still open. |
| C8 | Use only a keyboard and screen reader, then only touch, at 320, 390, 768, 1,024 and 1,440 px in all three languages. | Every action is reachable and no card is clipped. |
| C9 | Turn Canvas off. | Current views work as before and saved docks are kept. |
| C10 | Dock a file from a chat that read mail, share only files with the model, then ask about it. Repeat with memory paused in that chat. | A sharing question first. Then neither its title nor its contents. |
| C11 | Ask the assistant to close a calculator, and to rearrange the dock while a note has unsaved text. | A card with the totals. The arrangement stays as it is. |

Use synthetic fixtures only. Cover macOS, Linux and Windows hosts, and paired iOS and Android browsers.

## 9. When to stop

Unswitch collects no product analytics, so judge this with a small group who agree to take part. Proposed test: eight people use the release for two weeks and are then interviewed.

- **Continue** if at least half reopen a dock in the second week without being asked, and can name the task it helped with.
- **Stop** if fewer than a quarter do. Keep the groundwork, remove Canvas and give people a way to save calculator results to a note.
- **In between,** fix the main obstacle they name and test once more.

If it continues, choose the next draft by what those people asked for. [Connected panels](canvas/connected-panels.md) is the expected next step.

## 10. Open questions

| Question | Suggested answer | Settle by |
| --- | --- | --- |
| Does Canvas come before roadmap Phases 5 and 6? | No. Do the prototype and groundwork alongside them. | Before the prototype |
| Is a cost calculator the right first tool? | Yes, unless the demand check points to something else, such as a checklist or a comparison table. | Demand check |
| Can the assistant create a dock without being asked? | No. It can suggest one in its reply. | First release, step 4 |
| Is one chat per dock too strict? | Keep it until someone has a task that needs two. | After the two-week test |
| Should docks appear in the readable export? | Later, with the same sensitive-content review as other items. | Before general release |
