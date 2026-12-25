# Canvas prototype

A throwaway build for Stage 0 of [the first Canvas proposal](../../docs/canvas-rev1.md#delivery-stages). It also covers most of the feasibility questions in [the smaller rewrite](../../docs/canvas.md). Nothing in the app imports it.

It shows the real chat and note editor beside a calculator, in one dock. Chat replies, notes and approvals in the page are mock data held in memory. It never starts the runtime or opens a profile.

## Run it

```sh
npx vite --config prototypes/canvas/vite.config.ts            # http://localhost:5317
npx vite build --config prototypes/canvas/vite.config.ts      # then:
npx vite preview --config prototypes/canvas/vite.config.ts    # http://localhost:5318, with the app's production headers
npx tsc -p prototypes/canvas/tsconfig.json --noEmit
node --import tsx --import ./tests/setup-env.mjs --test prototypes/canvas/tests/*.test.ts
```

Add `?host=always` or `?host=onlyWhenVisible` to compare Dockview's own ways of mounting panels. `measure.ts` explains how to repeat the measurements.

`npm test` and `npm run typecheck` do not include this folder.

This is a record of what we learned on 22 December 2026, not a maintained feature. The Canvas in the app is in [src/features/canvas](../../src/features/canvas).

## What we found

Measured on 22 December 2026 in the desktop app's Chromium pane, with Dockview 8.11.1 and React 19, using the production build and headers.

| Question | Result |
|---|---|
| Does Dockview run under the current security headers? | Yes, with no change to them and no console errors. |
| What does it add? | About 107 KB of compressed JavaScript and 13 KB of compressed CSS, measured alone without React. The app's limit for initial JavaScript is 350 KB, so load it only with Canvas. |
| Do drafts, caret and reading position survive? | Only when panels are mounted outside Dockview. See the next table. |
| Can every move be made by keyboard? | Yes, with our own **Move** menu. Dockview sells keyboard docking separately. |
| Can a review be reached with the chat hidden? | Yes. A bar with **Review** and **Stop** shows when the chat is collapsed, in a background tab, behind a maximized panel or on a phone. |
| Does changing the calculator stop a write that is waiting for approval? | Yes, through the real session, approval gate and `notes_write`. |
| Memory with four panels | About 33 MB of JavaScript heap and 717 elements. This is one rough reading, not a baseline. |

### Panels must live outside Dockview

| Step | One layer (ours) | Dockview `always` | Dockview `onlyWhenVisible` |
|---|---|---|---|
| Split, then undo | Kept | Kept | Note caret and both reading positions lost |
| Switch tabs and return | Kept | Kept | Note caret and reading positions lost |
| Collapse and reopen the chat | Kept | Draft caret and chat position lost | Draft caret, note caret and both positions lost |
| Desktop to phone and back | Kept | Carets and positions lost | Carets and positions lost |

Draft text survived everywhere because the app already stores it. Keyboard focus survives a split and a rotation, but not hiding the panel that has it.

So each panel is mounted once in a layer that never moves, and Dockview draws only empty slots. That design needs four rules, each found by breaking it:

- Position panels as soon as a slot changes, not on the next frame.
- Use `overflow: clip` on the layer. With `hidden`, scrolling to a card moved every panel and hid the tabs.
- Put the layer behind Dockview during a drag, or drops never arrive and the landing preview is covered.
- Send **Review** to the top of the card and move focus there. The chat keeps its old position, so just opening it can leave the card out of sight.

### Tying a write to the calculator

`note-quote.ts` wraps `notes_write` without changing its policy, permission or card. It adds the calculator's revision to the target the approval is tied to. The session already checks that target again before running. Moving the slider and back still stops the write, because the revision has moved on.

Both engines call the same `RunSession.callTool` (`pi-runner.ts` and `claude-code/mcp-server.ts`). The tests use that session directly and do not start either engine.

## Not solved

- **Tab order.** Tab goes through every panel header before it reaches any panel. We need a key that jumps between a header and its panel, and a screen reader test.
- **Dragging while the chat is collapsed.** The new arrangement is lost when the chat reopens. The **Move** menu does not have this problem.
- **Narrow chat.** At 256 px the title and model name are cut to a few letters. The chat needs a minimum width or a compact header.
- **Long Move menus.** Five directions for every other group will be too long with many groups.
- **Showing a card.** The chat has no command for this, so the prototype fakes a small upward scroll to stop it gliding to the end. On a short screen, a card that arrives while the chat is open still shows its buttons without the text being approved. That came from the app's own `useChatScroll.ts`, whose rule for short screens covered only `data-pending-permission` cards. The app has since fixed both: every waiting card stops with its top in view, and `readFrom` shows a card.
- **Short screens.** At 375 by 420 px, the dock and chat headers leave 145 px for messages. One of them has to go when a phone keyboard is open.
- **Focus on hidden panels.** Reopening a tab does not return focus to where it was.

## Not tested

- The supervised Browser panel, voice, and pausing work in hidden panels
- A real phone, Safari or Firefox, a screen reader, and touch dragging
- Real mouse drops. The test tool never sends one, so drops were checked with scripted drag events.
- A proper memory baseline, and more than one live chat
