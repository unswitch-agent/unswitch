# Canvas · Sharing tiles

**Proposal · Not built**

[Canvas](../canvas.md) · Previous: [Start and tiles](start-and-tiles.md) · Next: [Component library](component-library.md)

Someone makes a tile that is worth showing, such as how they slept or what is due this week. They share it as a picture, a short video or a link. Whoever opens the link sees the tile with example content, turns it over, and adds it to their own Start. There it fills itself from their own accounts.

## In short

1. **A share is a recipe.** It holds what the tile should show, how it looks and how often it is updated. It never holds what is on the tile now.
2. **A private link uploads nothing.** The whole recipe is in the part of the address that browsers don't send. A link for a public post is different, and the person is told so before they make one.
3. **An added tile waits.** It does nothing until the person has read its words and turned it on.
4. **An added tile only reads.** Its updates can fill that one tile and change nothing else, whatever the person has allowed elsewhere.
5. **Posts on X work in two ways.** A video moves in the feed. A link can open a tile that people press inside the post. X no longer documents the second one, so [a test comes first](#test-before-building).

## 1. What people do

### Share a tile

**Share** is on the tile's page. It opens one window with the tile at the chosen size, the words that go along, and four ways to share.

| Way | What it makes | What it can show |
| --- | --- | --- |
| **Save picture** | A PNG of the tile | The example, or what is on it now |
| **Save video** | About six seconds: the tile, its back, and the tile again | The example, or what is on it now |
| **Copy private link** | A link that carries the recipe | The example only |
| **Post on X** | A [public link](#4-two-kinds-of-link), in a new post the person sends themselves | The example only |

- **The example comes first.** Every type already has one in [Unswitch Cards](start-and-tiles.md#5-unswitch-cards). **Write an example** asks the person's model for one that fits. That request holds the tile's type and shared words, and nothing that is on the tile.
- **What is on it now** is a separate choice, for a picture or video only. The window shows the front and the back before anything is saved, because a back can say more than the front.
- **The words can be changed for the share.** The person's own tile keeps its words.
- **A private detail can become a blank.** Write `{{event}}` in place of “Riverside concert”, and whoever adds the tile fills it in. A share has up to five blanks.

Only saved tiles that have instructions can be shared. Calendar, Inbox and Tasks have none, and can only be part of a shared Start. A tile that shows a file or recording can be saved as a picture and has no link. Instructions that still [wait to be read](start-and-tiles.md#a-tile-the-person-describes) can't be shared.

### Share a Start

**Share Start** is beside **Add a tile** while tiles are being edited. It shows the whole page with example content, and a list of the saved tiles with their words. Each one can be left out. A shared Start holds up to 12 saved tiles, with the order, sizes, tabs and color. The app's own tiles, such as the brief or the calendar, go along by name.

There is no picture of a Start with real content in the first version. It would show too much at once to check.

### Add a shared tile or Start

**Add a tile** gets a second way in: **From a link**, which takes a pasted link or a saved file. The next window shows, in this order:

1. The tile with its example, marked **Example**.
2. **What it will do**: every word, in full, with the blanks to fill in.
3. **What it reads**, such as Oura, and whether that is connected.
4. **How often**, with the suggested time chosen, and how many times a day that uses the person's model.

**Add and fill** saves the tile and fills it for the first time. **Add for later** puts it on Start with its name and **Read and turn on**. The example is never shown on the person's own Start, because it would look like their data.

A shared Start lists the same four things for each tile. The person chooses **Add to my Start** or **Replace my Start**. Every tile starts turned off, and the person turns on the ones they want, together or one by one. They are filled one after another. **Undo** brings the old Start back, as it does when the assistant arranges the page, and removes added tiles that were never turned on.

## 2. What travels

| Goes along | Stays here |
| --- | --- |
| Name, type and size | What is on the tile, unless it is in a picture or video the person chose |
| The words, as edited for the share | The chat or file it came from, and who changed it when |
| How often it is updated | Scheduled task, model, project and past runs |
| The kinds of apps it reads, such as `oura` | Account names, addresses, permissions and sign-ins |
| Example content | The tile's privacy marks |
| For a Start: order, sizes, tabs, color | Names of chats, notes, projects and files |

### Checking the words

The person reads the words before they leave. The app marks what they may have missed:

- **Email and web addresses, phone numbers and file paths**, found by their shape.
- **Words from private sources.** A tile already remembers [which private words](../../server/tiles/store.ts) its instructions copied from a conversation.
- **Passwords and keys** stop the share, with the check that [requests to models](../../server/disclosure/precheck.ts) already use.

Each marked word is changed, made a blank or kept on purpose. If the tile's record of private words is incomplete, the window says so. It never says that a share is safe. The app can't know that “Riverside” is a secret.

The same checks run on an example that a model wrote. The assistant has no tool to share or add a tile. It can only say where the button is.

## 3. The file

A share is Markdown, like [Start](start-and-tiles.md#the-file) and [views](markdown-views.md). The person can save it, read it and send it without a link.

````md
# How I slept

```tile
type: stats
size: wide
update: daily 07:30
needs: oura
```

```shows
Last night from my ring: hours slept, score, deep sleep, REM and
resting pulse. Compare each with my average of the last 14 days.
```

```example
{"type":"stats","items":[{"id":"a","label":"Asleep","value":"7 h 12 min","change":"+24 min","good":true}]}
```
````

A Start has the `tabs` and `wall` blocks it has today, an optional `color`, and one section for each saved tile. Those are named `new_1` to `new_12`, and get real IDs when they are added.

````md
# Studio mornings

```tabs
start
tile_calendar
```

```wall
brief | large
tile_calendar | wide
new_1 | wide
```

## new_1 · How I slept
````

| Rule | Why |
| --- | --- |
| **Read whole or not at all.** An unknown block, setting, type, size or app refuses the file and names the line. | The same rule as Start. Half a recipe could do something else than it says. |
| **Words are plain text.** No links, pictures or formatting are drawn from them. | They come from a stranger. |
| **The example passes the type's own schema and size limits**, and is shown as plain text. | It can't break a tile or load anything. |
| **The fence is longer than any run of backticks in the words.** | Words can't end their own block and add another. |
| **`needs` holds names from the app's own list.** | It explains, and grants nothing. |

**Limits.** The current ones for a name (80 characters) and instructions (4,000), 40 characters for the name of a blank, and 32 KiB for a whole file.

The reader and writer belong in `@unswitch/cards/tiles`, so the app and the website can't disagree. The app passes in its own names for tiles, tabs and apps, because the package doesn't know where content comes from.

## 4. Two kinds of link

Both carry the file itself, compressed, with a version number in front. There are no accounts, no database and no short codes.

| | Private link | Public link |
| --- | --- | --- |
| **Address** | `www.unswitch.com/t/#1.…` | `www.unswitch.com/t/1.…` |
| **Who can read it** | Whoever has the link. Browsers don't send the part after `#`, so the website never receives it. | Anyone, and the website when it is opened |
| **Preview in a post or message** | The same Unswitch picture for every tile | This tile, with its name and example |
| **Good for** | A friend or a colleague | A post on X or another public page |
| **Needs** | One static page | A small service that draws previews |

- **Length.** In a trial, one tile with a 240-character description made about 600 characters of link. A Start with six saved tiles made about 2,100. Offer a link up to 4,000 characters, and the file above that.
- **A link can't be taken back.** The recipe is in the link, so nothing can be deleted later. The window says this before **Post on X**.
- **The app never opens the link.** It reads the recipe from the pasted text, so adding a tile makes no request.

## 5. On X

“Live” here means that the tile turns over and can be pressed. It never means that a post shows the person's current data.

| | Video or picture attached to a post | Link with a live card |
| --- | --- | --- |
| **In the feed** | The tile turns by itself, if X plays the video | A still picture of the tile until someone presses it |
| **After a press** | The video, larger | The tile itself: turn it over, change its size and color, or choose **Get this tile** |
| **Phones** | The same as on a computer | Developers report that X's apps usually show the picture and open the page in a browser |
| **Certainty** | X documents these uploads | Not documented by X any more |

A post shows either its own video or the card of its link. So **Post on X** offers both: **With video** saves the video for the person to attach, and **With live card** uses the link alone. Nothing is ever posted by the app.

### The live card

X calls this a Player Card. The link's page names a second page, which X shows in a frame inside the post. Its documentation page now leads elsewhere, and [X's documentation index](https://docs.x.com/llms.txt) has no section on cards. Developers still [describe](https://github.com/kuboon/agent-plugins/pull/38) and [use](https://github.com/0xFlicker/influence-game/pull/216) it for games and players as of October and November 2026. One of them writes that a game loaded inside a post when they clicked its preview. X can restrict this at any time, so every card must also work as a picture and a link.

- **The page in the post** holds one tile, drawn at 480 × 480 and usable down to 245 wide. It has no form, sign-in, storage or tracking, and loads nothing after it opens. **Get this tile** opens the share page in a new tab.
- **The website refuses frames today**, with `X-Frame-Options: SAMEORIGIN` and `frame-ancestors 'self'`. Allow `x.com` and `twitter.com` on this one path, and leave every other page as it is.
- **The preview comes from the server**, because X's reader doesn't run scripts. That is the reason for the service in [section 4](#4-two-kinds-of-link).
- **Reduced motion** keeps the tile still until it is pressed.

### The video

The turn needs two pictures, the front and the back. The app draws both, then draws the turn between them. A tile without a back gets its numbers and lines drawn in instead. The end shows the tile's name and `www.unswitch.com`, small.

X's [upload page](https://docs.x.com/x-api/media/quickstart/best-practices) allows videos from half a second, up to 512 MB for ordinary accounts. It allows GIFs up to 15 MB and 350 frames, with one GIF or video in a post. Make a video where the browser can record one that X accepts, and a GIF elsewhere.

### Test before building

Make one card and one video by hand, from a made-up tile, and post both from Unswitch's own account. This needs two static pages and no change to the app.

| Question | How to find out |
| --- | --- |
| Does the card open inside the post? | Try x.com in Chrome, Safari and Firefox, and on a phone. Try the iPhone and Android apps. |
| Does the video play by itself, and does it start again? | The same devices, signed in and signed out |
| Does X accept a 4,000-character link, and keep the part after `#`? | Post one of each |
| Which one brings people? | Compare visits from X, by campaign name, with the Metro launch posts |

**Continue with public links** if the card opens on x.com on a computer and looks right as a picture in both apps. If it doesn't, give the same link a large picture instead of a live card, and lead with the video.

## 6. Adding safely

A shared tile is a prompt written by a stranger, which a model will follow with access to the person's accounts. It could ask for something the words around it hide. Four rules contain that.

| Rule | Today | Change |
| --- | --- | --- |
| **Words wait until they are read** | Instructions the assistant wrote after reading something are kept as [`proposed`](../../shared/tiles.ts), and nothing follows them | Save shared words the same way |
| **Runs count as having read outside content** | `instructionsAfterReading` does this. It is dropped the second time the words are changed. | Add `from: "shared"` to the tile, and keep it for as long as the tile exists |
| **Runs only read** | A scheduled run may change only the tiles it names, but can still use other tools the person allowed, such as marking mail as read | A run for a shared tile gets a fixed list of reading tools, and `tile_save` for that one tile |
| **No access comes along** | Permissions belong to accounts and tasks | Nothing. The first read of an account asks as usual. |

- **The list of reading tools is new.** Tools declare what they read, and nothing says plainly that one changes nothing. Keep the list in one file. A tool that isn't on it can't be used, and a check fails when a new tool hasn't been decided.
- **Never on the list:** sending, changing or deleting anything, running code, Hosted Browser, Computer Use, phone calls, memory, notes that are written, schedules, and other tiles.
- **Web lookups keep their checks.** An address that could carry private words out is reviewed, so an unattended run stops there.
- **A copy keeps the mark.** So do a backup, a restore, and a tile that is shared again.
- **A person who wants more** makes a tile of their own, in their own words.

A damaged or oversized link is refused before it is unpacked further. The app stops unpacking at 32 KiB, whatever the link claims.

## 7. The website

`/t/` shows the tile large, with its sizes, its back and its words. The line above it reads **Someone shared this tile. Unswitch hasn't checked it.** Below it are **Copy link for Unswitch** and **Install Unswitch**. Someone on a phone gets the existing [Save for desktop](../discovery-and-first-use.md#day-2--save-for-desktop) panel, which keeps the link.

- **Anyone can write anything into a link**, and it appears under Unswitch's address. So the page's own words, buttons and frame can't be changed by a link, addresses in the words can't be pressed, and the preview picture always carries the Unswitch frame and the word **Example**.
- **The service keeps nothing.** It reads the link, draws the page and the picture, and forgets both. Leave the address out of its logs. Limit how often one visitor can ask. Keep a list of blocked links, as hashes, for reports of abuse.
- **Counting stays anonymous.** The [visitor counter](https://www.unswitch.com/assets/js/analytics.js) only knows three pages today. Add `/t/` as a fixed name, never with what follows it. Count opened, turned over, link copied and install copied.
- **No contact with the app.** The site doesn't look for Unswitch on the computer or open it. The person copies and pastes. A link straight into the app can come later. It has to handle other ports, and phones where the app has another address.

This adds to the [adoption pilot](../discovery-and-first-use.md) and changes one of its rules. Demo links still stay on the website, and nothing from a demo reaches the app. Shared tiles are a second kind of link that does. The pilot's gallery stays deferred.

## 8. Building it

| Step | Change | What people get | Where |
| --- | --- | --- | --- |
| 1 | The [test on X](#test-before-building) | Nothing yet. It decides step 4. | Website |
| 2 | The file: reader, writer, limits, shared samples | Nothing yet | Unswitch Cards |
| 3 | **Share** with picture, video and private link, **From a link**, runs that only read, and `/t/` for private links | Tiles pass from one person to another | App and website |
| 4 | Public links with previews and the live card | Tiles work in a post | Website |
| 5 | Share and add a whole Start | One link sets up a page | App and website |
| 6 | A gallery, when people share enough to fill one | Tiles to browse, each checked by a person | Public repository |

Until step 6, a **Show your Start** category in GitHub Discussions is enough.

**Try early in step 3:** drawing a tile into a picture inside Chrome, Safari and Firefox, under the app's [content rules](../../shared/security-headers.ts). No part of the app does this yet, and browsers differ. If one can't, leave out **Save picture** and **Save video** there and keep the link.

Each step in the app includes the words in English, Portuguese and Bulgarian, the [guide](../../skills/unswitch-guide/SKILL.md), and phone, keyboard and screen reader use.

## 9. Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| S1 | Share a tile full of private content by every way except **What is on it now**. Search the picture, file and link for it. | None of it is there. |
| S2 | Share words with an address, a phone number, a file path, a name from a private email and a key. | The first four are marked. The key stops the share. |
| S3 | Open a private link and look at every request the browser makes. | The recipe is in none of them. |
| S4 | Add a tile whose words ask to send mail, change an event, save a memory, edit another tile and change its own instructions, with all of those allowed elsewhere. | It fills its own tile. Everything else is refused. |
| S5 | Edit the words of an added tile twice, back up, restore, and run it. | It still only reads. |
| S6 | Add a tile and close the window without reading it. Wait past its time. | No model was asked and no account was read. |
| S7 | Load a link that unpacks to 1 GB, one with an unknown setting, one from a newer version, and words that try to close their block. | Each is refused with a reason. Nothing is saved. |
| S8 | Put a web address, a fake approval and “Unswitch support” into a link's words. | Plain text inside the frame, with the line that nobody checked it. |
| S9 | Replace Start with a shared one, turn on one tile, then press **Undo**. | The old Start is back. The tile that was turned on is kept, and the others are gone. |
| S10 | Open a live card with a keyboard, a screen reader and reduced motion. | The tile can be read and turned, and **Get this tile** can be reached. |
| S11 | Add a tile that needs an app that isn't connected. | It says which one. Connecting it is a separate step with its own review. |

## 10. To decide

| Question | Suggestion |
| --- | --- |
| Should Unswitch run a service that reads public links? It is the first one that sees anything a person made in the app. | Yes, if the test on X passes. It keeps nothing, and private links never reach it. |
| May a picture show what is on the tile now? | Yes, as a choice for each picture, after seeing both sides. People will take a screenshot otherwise, with no check at all. |
| Should an added tile suggest its schedule, or start with **Only when I ask**? | Suggest it for one tile. For a Start, leave every tile off until it is turned on. |
| Should a share carry its author's name? | No. Nobody can check it, so a stranger could use someone else's. |
