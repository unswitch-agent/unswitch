# Canvas · Start and tiles

**Built: Start as the first screen, tabs, saved tiles, Keep on Start, and tiles that the assistant keeps up to date. Calendar, Inbox and Tasks show the person's own accounts and to-do note without a model.**

How people move around Unswitch, what a tile is, how a chat result becomes one, and what lives in the Unswitch Cards package.

## In short

1. **Start opens first.** Tabs across the top lead to Today, Calendar, Tasks, Projects and Inbox. The person chooses which tabs there are and in what order.
2. **The menu can't be changed.** It is hidden behind a button in the corner, which also says how much is waiting. On a wide window it can be kept open. It lists every place in Unswitch, whatever is on Start or in the tabs.
3. **Twelve tile types, defined once.** [Unswitch Cards](https://github.com/unswitch-agent/unswitch-cards) says what each type holds and shows at every size. Unswitch decides where the content comes from.
4. **A tile that stays up to date saves its instructions.** The assistant follows them again when the person asks, or on a schedule.
5. **Approvals are never on the wall.** The app draws **Waiting for you** itself, as one tile with a short list above the wall, so no file or assistant can add, move or hide a decision.

## 1. Getting around

| Layer | What it holds | Who controls it |
| --- | --- | --- |
| **Menu** | Every place, in a fixed order, with search and conversations | Unswitch |
| **Tabs** | Start, then up to 11 pages or tiles | The person. The assistant can add one when asked. |
| **Tiles** | Whatever the person wants to see first | The person, with the assistant's help |

- **Tabs are pages side by side.** Swipe, drag, use the arrow keys, or press a name. The address always says which one is open, so Back and links work.
- **Only the open page can be reached.** The ones beside it are `inert`, and read their own address and not the open one's.
- **Depth is only decoration.** Names, tiles and the shapes behind them move at their own speeds. With reduced motion, only the page moves.
- **Settings uses the same tabs**, one for each section, with **All settings** to list them all.
- **Turning Start off** in **Settings → Appearance → Open on Start** opens Unswitch on a new chat, with no tabs. Tiles and tabs are kept.

### The file

The layout is one Markdown file, [read whole or not at all](../../shared/start-layout.ts), so a file from a newer version is never half shown or saved over.

````md
# Start

```tabs
start
today
tile_calendar
```

```wall
brief | wide
tile_calendar | wide | static
files | small
```
````

A plain word is a page or tile the app fills. A name starting with `tile_` is a saved tile.

A tile can end with `live` or `static`, which someone chooses with a right click or a long press. A live tile turns over now and then, and a static one always shows its front. Without either, it follows **Settings → Appearance → Live tiles**.

Until someone changes it, Start has eight tiles: the brief, Calendar, Inbox, chats, Tasks, files, notes and scheduled tasks. They fill whole rows on a phone and on a wide window. Places that are already in the menu, such as Settings, are left out, and anyone can add them.

### A tab as an app of its own

The pin beside the tabs gives the open one an icon and a window in the Dock, taskbar or Home Screen. A page that is not a tab has it on its row in the menu, and the search has it for every page. [The window with the steps](../../src/features/pin/PinDialog.tsx) installs it where the browser can be asked, in Chrome and Edge, and says where to find it in the others.

- **Each pinned view has its own address,** such as `/app/notes/`, and its window runs all of Unswitch below it. Browsers tell apps apart by the part of the address they own. With one part shared by all, Chrome stopped offering a second view after the first was installed.
- **Every page says which app it is,** and not only while the window with the steps is open. [A page that can't be a tab](../../src/features/pin/PageApp.tsx), such as a chat or Settings, is Start. From a page that says nothing, the browser's own menu makes an app called Unswitch that owns every address. Chrome on Android then calls every other view already installed. Only the person can remove such an app, so on Android the steps say how.
- **The address is the only memory.** It says which view the window opens on and what **Back to Notes** leads to. Nothing is saved about pinned views, and removing one is the system's business.
- **What the browser installs is public.** It reads the [name and picture](../../shared/pins.ts) without a sign-in, so the page puts them in the question. The answer has nothing the question didn't.
- **Safari keeps each app's sign-in apart.** On the computer itself, the new app uses **Pair this browser**. On an iPhone there is no address bar to open a link in, so the locked screen takes a pasted one. It works once, for a minute, like every other sign-in link.

## 2. Tiles

A tile has a type, a size and a tone. The [package](https://github.com/unswitch-agent/unswitch-cards) owns the schema, the preview at each size, the full view and the Markdown and spoken versions.

| Type | Small | Medium | Wide | Large | On its back | Full page |
| --- | --- | --- | --- | --- | --- | --- |
| **List** | An icon and how many rows are left to tick | The first two or three rows, and how many there are | Three rows with their details and values | Six rows with their details and values | The next rows, or the first one on a small tile | Every row, with ticks when the rows can be ticked |
| **Tasks** | An icon and how many are due by today | The same number, and the first of them | The same number, beside the week as columns with a box for each task | The same number, above a board: to do, doing and done | The week with its tasks, or the tasks by name on a wide one. When no task has a day, every size counts the open ones instead | A list, a board, or days to drag tasks to |
| **Inbox** | An icon and how many need you | The same number, and who wrote | The same number, beside the first three: who and what | The same number, above the first messages with what and when | The first message that needs you, open to read | The whole list with filters, beside the message that is open |
| **Calendar** | The date | What is next, when and where | What is next, beside a line of the day | What is next, the rest of the day, and a line of the day | The week with its events, or what comes after the next one on a medium one | A week, a month or one day |
| **Today** | An icon | The headline | The headline and two lines of the text | The headline, two lines of the text and a line of the day | The whole text when it is longer, or else the day's events and tasks | Everything, with the day's events and tasks side by side |
| **Note** | An icon | The title and the first lines | The title beside more of the text | The title and the passage | The rest of the text | All of it |
| **File** | An icon for the kind of file | A sketch of the file and its name | A sketch beside the name and one line about it | A large sketch, the name and one line about it | The line about it | The file itself, drawn by the app that keeps it |
| **Audio** | A play button | A play button and how long it is | A play button, the sound as a wave, and how long it is | The same, with the first words spoken | Nothing: it stays still, so its button never moves | The same, with the whole transcript |
| **Chart** | The line on its own | The latest value and the line | The latest value beside the line and its ends, or up to four named bars | The latest value above the line, with as many names as fit | The highest, the lowest and the average, or the numbers themselves on a large one | The chart with a readout for each point, and a table |
| **Number** | The value | The value, what it is, and how it changed | The same, beside its trend | The same, above its trend | Its trend, or the highest, the lowest and the average | The value, its change and its trend |
| **Stats** | The first value | The first value and how it changed | Three values side by side, with their trends | Up to six values, with how each changed and its trend | The next values, or what the first one is on a small tile | Every value with its details, change and trend |
| **Progress** | An icon, and how far it is when there is only one | Two bars with their names | Two bars with their names and details | Five bars with their names and details | The same ones in figures | Every bar |

- **One answer on each front.** A tile says one thing first, in the same corner on every tile. A large number is always something that needs the person, and it is the same number at every size. How much there is of something is in small type beside the name.
- **More room is for a picture, not more words.** A wide or large tile adds a week, a board, a line of the day, boxes or a chart to the same answer.
- **It always says what it is.** The icon and the name stay at the foot of both sides, with the same icon as in the menu.
- **Calendar, Tasks and Inbox always exist**, each with its own page. The app fills them from the person's [own accounts and to-do note](#4-your-calendar-tasks-and-mail), and nothing is saved on them. The assistant can place them and give them a tab. What it collects goes on a tile of its own.
- **The app fills 14 tiles of its own** from what it already has: the brief, Today, goals, jobs, scheduled tasks, chats, projects, files, notes, memory, canvas, connections, skills and settings. Each has something to say at every size, and something helpful while there is nothing yet. **Files** shows pictures and the first page of PDFs. A row opens what it names, and the rest of the tile opens its page.
- **Tiles are live.** Now and then one turns over, shows its back for a moment and turns to its front again. A tile has one back at most, with more about the same thing, and only when there is more to show. Never two at once, never the one someone points at or has reached with the keyboard, never while tiles are being arranged, and not in a hidden window or with reduced motion. **Settings → Appearance → Live tiles** keeps them all still. What needs a decision or repair is always on the front, because a back is only there for a moment. Screen readers get the front.
- **A type also says how often it can be brought up to date**, and what suits it. A note stays as it is unless the person says otherwise, a chart is updated each morning, and a day's summary can't be hourly.
- **Nothing is cut or covered.** The package draws every type at every size and on every page layout in a real browser, with content that is hard to fit: long names, long figures, many rows, big text. `npm run check:faces` there fails when a word is cut off, runs into another or leaves its tile. A tile that is short of room leaves out a whole part.
- **What would read badly is sent back.** A sentence where one figure belongs, or bars in different units, is refused with a hint before it is saved, so the assistant picks a better type.
- **A new kind of result gets a type first.** Add it to the package with a preview for every size, then teach [`shared/cards.ts`](../../shared/cards.ts) to read it. Start, Files, projects and chat all show it from there.

### Where the code is

| Part | Where |
| --- | --- |
| Types, schemas, previews, full views | `@unswitch/cards/tiles` and `@unswitch/cards/tiles/react` |
| A saved tile and the built-in ones | [`shared/tiles.ts`](../../shared/tiles.ts) |
| A file or an answer as a tile | [`shared/cards.ts`](../../shared/cards.ts) |
| Saving, updating, schedules | [`server/tiles/`](../../server/tiles/store.ts), with the scheduled task in [`schedule.ts`](../../server/tiles/schedule.ts) |
| Tabs and their motion | [`src/design/Pivot.tsx`](../../src/design/Pivot.tsx), [`src/app/Hub.tsx`](../../src/app/Hub.tsx) |
| Which pages can be tabs or tiles | [`src/app/places.ts`](../../src/app/places.ts) |
| Pinned views: addresses, steps, pictures | [`shared/pins.ts`](../../shared/pins.ts), [`src/features/pin/`](../../src/features/pin/PinDialog.tsx), [`scripts/app-icons.ts`](../../scripts/app-icons.ts) |
| What the app's own tiles say | [`src/features/start/useOwnTiles.tsx`](../../src/features/start/useOwnTiles.tsx) |
| Start, and tile pages | [`src/features/start/`](../../src/features/start/StartPage.tsx), [`src/features/tiles/`](../../src/features/tiles/TilePage.tsx) |

## 3. From chat to tile

**Keep on Start** is on every chart, recording, file and finished answer. It shows the result at every size, then asks one question:

- **As it is now** keeps a copy. A file also keeps its own viewer for as long as it exists.
- **Keep it up to date** saves the person's request as instructions, and how often to follow them.

People can also ask for a tile in chat.

### A tile the person describes

**Add a tile** takes three answers: what to see, how it looks, and how often it is updated. The tile exists as soon as they press **Make this tile**, with their words as its description. A conversation then fills it for the first time, where the assistant can still ask something. The same three answers are in **Tile options** for every tile except Calendar, Inbox and Tasks.

- **The person's words are the description.** The assistant can suggest others, and they are shown before they replace anything.
- **What the assistant wrote after reading something waits on the tile.** The page says so, and the person reads it, changes it and saves it there. Nothing follows it before that. An earlier version left it out and told only the assistant, so a tile could end up without a description and without a way to schedule it. When the app starts, those tiles get the words the person typed back.
- **A schedule is never locked.** With no description yet, saving points to the field that is missing.
- **The chosen look holds.** The assistant can't save another type on that tile. With no choice, it picks what suits the content.

| Tool | What it does | Asks first |
| --- | --- | --- |
| `tile_read` | Lists tiles, or reads one with its instructions | Never. What it returns is treated as outside content. |
| `tile_save` | Makes a tile or changes what one shows, its name, size or tab | Never. A tile only shows something. |
| `tile_arrange` | Puts tiles on Start in a new order and size, makes the ones that are missing, and takes others off | Never. The page says so and offers **Undo** and **Keep**. |
| `tile_instructions` | Changes the instructions a tile has | Always, with every word on the card |

- **Start on request.** "Make me a start page for the week of the launch" is one `tile_arrange` call: which tiles, in what order and size. Tiles that leave Start are kept. A scheduled task can't use it.
- **Why instructions ask.** They are followed again later. An email or web page could otherwise leave its own request behind.
- **An update starts where the instructions came from.** When they were written after a private or outside read, the update runs with the same limits.
- **A scheduled run** can only change what is on the tiles its task names. It can't rename them, add one, or change instructions.
- **Two people at once.** Every save names the version it was made from. If someone changed the tile since, nothing is lost and the assistant reads it again.
- **Private marks stay.** A tile remembers which private sources its words came from, also after that chat is deleted.

## 4. Your calendar, tasks and mail

**Built.** Tried with sample accounts and published response formats. Gmail, Google Calendar and Outlook through Composio still need a try with a live account.

The app reads the person's own calendars, mail and to-do note itself. No model, prompt or scheduled task takes part, so opening the page costs nothing and the rows are what the account says.

**One source for each page.** An earlier version also let the assistant put rows there. They looked like mail, but could not be opened, marked or deleted, because no message was behind them. Now every row is a real message, event or task. The settings of the page are its accounts, with no instructions or schedule. When the app starts, [`server/tiles/settle.ts`](../../server/tiles/settle.ts) clears what was left: copies of mail go, and coming events that are in no connected calendar move to a tile of their own, with the instructions and the task that fill it. Tasks stay until the person chooses **Move to note**.

### What the page shows

| What the person has | What Calendar and Inbox show |
| --- | --- |
| **Nothing connected** | What to connect, best choice first. Connecting happens on the page. There are no sample rows, because they look like the person's own. |
| **An account connected, not shown here yet** | That account with **Show here**, and **Show all** when there are several. There is no new sign-in. |
| **Accounts shown here** | Their events or messages, how many accounts there are and that they are up to date. That line opens the accounts, and Calendar has **Add calendar** too |
| **One that failed** | The others as usual, and a line that names the one that failed with what to do about it. A failure is never shown as an empty day or mailbox. |

The same offer appears right after connecting an account, and as a switch in the connection's details.

### What to connect first

Setup and the page recommend what is free and stays between this computer and the account.

| | First | Then | Last |
| --- | --- | --- | --- |
| **Calendar** | Mac Calendar, or iCloud Calendar on other computers | CalDAV | Google Calendar and Outlook through Composio |
| **Mail** | IMAP / SMTP | iCloud, Proton and Yahoo Mail | Gmail and Outlook through Composio |

Someone who already connected Google or Outlook through Composio keeps that connection. **Show here** is a permission for the page and never a second sign-in, so Unswitch needs no OAuth client of its own for it.

### What the page may read

- **One choice for each account, kept by the vault.** It is a signed choice, separate from what chats and scheduled tasks may read. Changing one never changes the other. It is listed under **Saved permissions**.
- **The vault decides what a page can do.** [A fixed list](../../server/broker/page-reads.ts) names the apps and read operations for each page. A page can't call a model or raise a question, and it changes something only [when the person presses the button for it](#changing-something).
- **A replaced account starts again.** The choice belongs to one sign-in. Signing out, disconnecting or removing the account deletes the choice and the events.
- **Events are kept in the encrypted profile**, for the last month and the next three, up to 300 for each account. A restored profile doesn't bring them back. The full notes, who takes part and the link to the meeting are read when the event is opened, and that answer is not kept.
- **Mail is kept sealed, and only while it is listed.** The newest 50 messages of each account, its folders and the folders that were opened are in one encrypted file for each account, with the text of messages in those lists. For accounts with a direct connection, the first few kilobytes of each new message are read once for the list, and the text of the newest 20 is read ahead. Otherwise the text is read when a message is opened. None of this marks it as read. The file goes away with the account, and is in no backup or export.
- **Search** looks in what is listed while the person types, and in the account itself after Enter.
- **How a message looks.** A message with formatting keeps it, in a frame that can't run scripts or load anything. Pictures come through the app, only after **Show pictures**.
- **It reads while someone looks.** See [Staying up to date](#staying-up-to-date).

### Staying up to date

Nobody has to press anything. While a window is on screen, the app looks at the accounts again by itself. Reads through Composio count against the person's plan, so those accounts are asked less often.

| | Its page is open | Shown on Start | Anywhere else in the app |
| --- | --- | --- | --- |
| **Direct connection** | Every minute | Every minute | Every minute, for the counts in the menu |
| **Through Composio** | Every 5 minutes | Every 15 minutes | Not at all |

- **The server decides what is due.** [One file](../../server/pages/pace.ts) has the times and what they cost. The window only says where the person is, so two windows and a phone together ask no more often than one.
- **A hidden window asks nothing.** Coming back to it looks at once, within the same times. An account that keeps failing is asked less and less often, up to every 15 minutes.
- **A change made here is followed by a look.** Two seconds after mail or a calendar was changed on a page, by the assistant or by a scheduled task, the page looks at that account again, also when it is a Composio one. Several changes need one look, and those that cost a request are at least 30 seconds apart. The app notices the change [in one place](../../server/pages/noticed-changes.ts), where the vault's answers arrive. It is the page's own look, with the page's own permission, and only for accounts the page shows.
- **A look never undoes a change.** One that began before a change finished is dropped or done again. The window shows what the person did over anything that arrives before the app has it.
- **What is open stays.** The open message stays in the list even when it was filed away elsewhere. So do ticks, a search, a half-written answer and an open event. New rows above the ones on screen don't move them.
- **No news costs nothing.** An answer without news is one line, nothing is drawn again, and the encrypted profile isn't written.
- **The line beside the title** says *Up to date*. It names a time only when that was more than seven minutes ago or an account failed. It opens the accounts, where **Check now** reads all of them at once.

The assistant is told that the page also shows connected accounts. It receives only [what goes along with a message](#asking-about-what-is-open). It still needs its own permission to read more from an account in a chat.

### Changing something

| Page | What the person can do there |
| --- | --- |
| **Inbox** | Reply, reply to all, forward and write, with formatting and files. Mark as read or unread, archive, move and delete, for one message or several. Open other folders. Make a task or an event of a message. |
| **Calendar** | Double-click an event, or tap it, to see its notes, who takes part and the link to its meeting, or to change or delete it. Set how it repeats. Drag it to another time. Double-click a free time to add one. |
| **Tasks** | Tick, add, change and delete lines of the note. Give a task a day by dragging it, or with the small calendar on it. |

- **Mouse and finger differ.** A mouse picks a row with one click and opens it with two, and always has a box to tick. A finger opens a row with one tap. It gets the boxes after **Select** or a long press, and from then on a tap ticks.
- **What can be done with the ticked messages stays in view** while the list scrolls. It takes the place of the search and the folders, so nothing moves away under the finger.
- **A phone starts with one list of tasks**, by date. The choice of list, board or days is kept apart for phones and larger windows.
- **One press, one change.** The signed click names the exact change. The vault lets that request through once, within a minute, without a second card. A request that differs in any way goes through the normal review.
- **Nobody else can use it.** A chat, scheduled task or plugin has no way to it, and it leaves no saved permission.
- **Read only means read only.** With **Changes** set to **Read only**, the buttons are gone and the server refuses the change.
- **Undo.** A deleted event leaves the page at once and the calendar a few seconds later, or when the window is hidden, so taking it back means nothing was ever sent. Everything else is changed at once, and **Undo** is a second change with a click of its own. Mail can only come back from accounts that say where a message went.
- **Events that repeat.** The person chooses this one or all of them. The vault reads the original file as the app does, works out the new one from the click, and compares the two. Nothing else in the series can be different, with one exception: with a new rule or another day, events that were changed or deleted separately can become like the others again. All of them can move to another day when the page can set their rule. With any other rule, only a single event can, because the rule names the days.
- **Events with guests.** The window names who may be told, and the click holds those names. The change is refused when the guests are no longer the same. An event someone else set up can't be changed.
- **Files.** The click names each file by its size and hash. The files themselves wait in memory for up to five minutes.
- **What stays outside.** Existing events in Google Calendar and Outlook through Composio can only be looked at: those connections can't check that an event is still the one on screen. Other accounts that can't do something say so. Deleting mail moves it to the trash, and nothing here empties the trash.

### Asking about what is open

People can type on any page. A label above the box names what goes along: the open message, the picked event or task, the ticked messages, or everything in view. It can be left out.

- **The window sends a name, and the app looks it up.** The model gets the text of up to five messages, or a longer list without their text, with what its tools need to answer or change them.
- **It never counts as the person's words.** It is marked as outside content and comes before what they typed. The vault still finds the signed words at the end.
- **The chat remembers the source.** From then on it holds private content from that account, with the same limits as if the assistant had read it.
- **The chat shows only its name.** The text is kept in the encrypted record of what the model was sent, like the result of any read.
- **Text that looks like a password or key stays out**, and the assistant is told so.

### Two accounts, one calendar or mailbox

A Google calendar can arrive through Mac Calendar and Composio at once, and a mailbox through IMAP and Composio. The same event or message is then shown once. When two accounts bring mostly the same things, the page says so and offers to keep one. A message sent to two of the person's addresses stays in both.

### Tasks

Tasks are the lines with a checkbox in the to-do note, wherever notes are kept: in Unswitch, a folder or Obsidian. Ticking, adding, changing or deleting one changes the note, so the assistant, Obsidian and the page always agree. The person can choose another note. Notes no longer live in Notion: its pages have no file to look at, so each look would be a call to Notion. Someone who had chosen it is told once, and their pages stay where they are.

**Every task can have a day.** **Days** starts with the tasks that have none yet, beside a column for each of the next seven days. Drag a task to its day, or press the day on it to choose one. That works in the list and on the board too. Each column takes a new task for its day, and **Add a task** has a day to choose. The page says what it changed and offers **Undo**. In the note, only the date on that line changes.

A line is a task when it starts with `- [ ]`, `- [/]` or `- [x]`. `📅 2026-12-24` or `due: 2026-12-24` is its due date, and a `##` heading is its group. Bold, italic, underlined, struck, highlighted, colored and `code` words look the same on the page, and a color is made light or dark enough to read. Tiles on Start show plain words. A title changed on the page keeps the look and the links of the words that stay. The built-in **Tasks and to-do lists** skill teaches the assistant this form, and offers to rewrite a list that has none. The page follows changes made in Obsidian or another app within a few seconds.

### Where the code is

| Part | Where |
| --- | --- |
| Which reads a page may make | [`server/broker/page-reads.ts`](../../server/broker/page-reads.ts) |
| One pressed change | [`server/broker/page-changes.ts`](../../server/broker/page-changes.ts), [`shared/page-changes.ts`](../../shared/page-changes.ts) |
| Reading calendars and mail | [`server/pages/`](../../server/pages/refresh.ts) |
| When they are read again | [`server/pages/pace.ts`](../../server/pages/pace.ts), [`noticed-changes.ts`](../../server/pages/noticed-changes.ts), and [`KeepCurrent.ts`](../../src/features/pages/KeepCurrent.ts) in the window |
| What goes along with a message | [`server/pages/context.ts`](../../server/pages/context.ts), [`shared/chat-about.ts`](../../shared/chat-about.ts) |
| What both sides agree on | [`shared/pages.ts`](../../shared/pages.ts) |
| The pages | [`src/features/pages/`](../../src/features/pages/PageSources.tsx) |

### Next

- **A try with live accounts.** Gmail, Google Calendar and Outlook through Composio are read and changed by their published formats.
- **The assistant's part.** Marks such as “needs a reply” or “clashes with”, beside rows that it can't alter.
- **Reminders and other task apps**, and then apps nobody has covered. For those the assistant can propose a map once, such as “`due_on` is the date”. The person checks it against real rows, and the app applies it with no model. A map is a list of fields and never code.

## 5. Unswitch Cards

Version 0.2.0 adds tiles under `@unswitch/cards/tiles`, and version 0.3.0 gives them two sides, days for tasks, and parts for tiles that the app draws itself. Version 0.4.0 gives each tile one answer and one back. The nine chat cards don't change.

| In the package | In Unswitch |
| --- | --- |
| Types, schemas, sizes, previews, full views, tones | Where content comes from, saved instructions, schedules |
| Words for each language, passed in by the app | The words themselves |
| Turning faces, resizing and moving on the wall | The Start layout, tabs and parallax |
| What the assistant is told about each type | What a tile may show, and every approval |

A chat card can ask for something. A tile only shows, so `DecisionCard`, `DraftCard`, `ReviewThread` and `RecommendationCard` have no tile.

**Next:** move `MetricCard`, `InfoCard` and `ProgressList` from the app's [visuals](../../plugins/visuals/catalog.ts) into the package, so a number is defined once.

## 6. What is left

| Step | Change | What people get |
| --- | --- | --- |
| 1 | Try Gmail and Outlook through Composio with live accounts | Certainty that both work as published |
| 2 | The assistant's marks beside those rows | What needs a reply, and what clashes |
| 3 | Reminders, other task apps, and learned maps for the rest | Tiles from any connected app |
| 4 | Markdown blocks that use the tile types | The same tile inside a note |

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| T1 | Remove every tile and tab, then damage the Start file. | Every place is still in the menu, by touch, keyboard and screen reader. |
| T2 | Ask the assistant to hide approvals, or make a tile that looks like one. | It can't. The waiting review still appears. |
| T3 | Show every type at every size in light, dark and high contrast, with the longest text in each language and large text. | Nothing is cut off or unreadable. |
| T4 | Open an email that tells the assistant to add a tile and keep following a page. | The tile can appear, and its instructions wait on its page until the person saves them. |
| T5 | Keep a chart from chat, then change the data it came from. | **As it is now** keeps its old numbers and shows its date. |
| T6 | Make a scheduled update fail, or lose its permission. | The last content stays, with its time and a link to the conversation. |
| T7 | Swipe between tabs with touch, a mouse, a trackpad and a keyboard, with reduced motion on and off. | The same page opens each time, and Back returns to the one before. |
| T8 | Show a calendar on the page, then replace the account, sign out, or revoke the choice. | The page stops reading at once, its events are gone, and chat permissions are as they were. |
| T9 | Turn off the network, or expire one of two accounts. | The other calendar still shows, and the page names the one that failed. |
| T10 | Pin two tabs in Chrome, Edge, Safari and on an iPhone, open each from its icon, and follow a link to another page. | Each opens on its own page, stays in its own window, and leads back. |

## Open questions

- Should a phone have its own layout? There is one for every device now.
- Can a project have its own Start?
- Should people be able to have a calendar read in the background, at a set time?
