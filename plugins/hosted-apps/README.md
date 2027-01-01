# Apps (experiment)

Describe a small app, and Unswitch builds it, runs it in a VM of its own and draws it in your theme. Turn it on under **Settings → Experimental**. It is an idea being tried out, so it may be removed again.

## How it works

- **An app is a tile that can do more.** They have the same ID. The tile on Start shows its short view, and its page shows the rest, also on a paired phone. Removing the tile removes the app and everything entered in it.
- **The assistant writes one TypeScript file** with `data`, `tile`, `screen` and `on` (`guide.ts`). `app_save` runs it on its sample data, with a few presses, and then on the data that is already there. Only code that gets through all of it is kept. Earlier versions stay, and **Go back to this** returns to one.
- **The code runs in the offline VM that local MCP servers use** (`vm.ts`, `guest.mjs`). It has no network, files or accounts of its own. At most two VMs run at once, and each one ends after three minutes without a press.
- **An app can refresh data from your connections** (`reads.ts`, `refresh.ts`). Its `reads` names tools and arguments, and Unswitch makes the calls in a conversation of the app's own, without a model. Each call goes through `RunSession` like one from the assistant: the same permissions, cards, sensitive-data check and settings. "Ask once per chat" means once per app. `receive` then puts the results into the app's data inside its VM.
  - Only calls that the tool's own rules call a read go through, from connected apps, Composio, Garmin, Oura, OpenBudget, Telebee and Telegram. Web, files, notes, memory, custom MCP servers and everything that changes or sends something do not.
  - `reads` gets the date and the language, never the app's data. It is asked in a VM that was just started and has not seen that data, because code can keep things between two presses. So nothing entered in an app leaves with a request.
  - It refreshes with **Update now**, on a schedule, and when its page is opened more than an hour after the last time. After a no, or when a card comes up every time, it only refreshes with the button.
  - What was read keeps its privacy marks on the tile, and the assistant sees an error of such an app without its message.
- **Its tile is live.** An app can have a scheduled task of its own (`schedule.ts`), which the assistant sets with `app_schedule` after a card, or the person in **App options**. Unswitch then makes the app's reads at those times, or only draws the tile again for an app that reads nothing, such as on a new day. No model takes part, also when nobody looks.
  - It is an ordinary task under **Scheduled tasks**, with the same permissions: **Connections → Scheduled task access** decides which connections it may read, and each needs a permission that covers scheduled tasks. A yes in the app's own conversation is not one.
  - Nobody can be asked while it runs. Without a permission it stops, keeps what the app had, and says so on the page and under **Scheduled tasks**, where the permission can be given. The same stop is announced once.
  - Its task has no words to follow, so nothing can be added to it. Each run replaces the steps of the one before. A paused app, or the experiment turned off, waits.
  - Scheduled apps refresh one after the other, because each one needs a VM. The assistant can set 15 minutes or more.
- **Unswitch draws the page.** The code answers with parts such as a table, a form or a button, and `parts.ts` checks every one. No HTML or code of an app reaches the window.
- **A broken app stays contained.** Its last good page stays in view. An answer that takes longer than 10 seconds ends the VM, and three failures in ten minutes pause the app.
- **Node in the VM knows English only.** Apps get today's date as `today` and `day(date)`, and write names of months in other languages themselves. Adding `icu-data-full` to the guest image would lift this.

It can't use the internet or files, change anything in an account, have more than one tile, send notifications or draw freely. Scheduled tasks can't make or change apps.

## What a VM costs

Measured once, on a MacBook Air with an M5 and 32 GB, with other work going on: the first page took 5.6 seconds the first time and then about 1.6 seconds, a press about 1 ms, and each running app about 216 MB for its VM and 75 to 140 MB for the process that controls it. Windows and Linux have not been measured.

## Removing it

1. Remove the scheduled tasks that have a `plugin`, so that no model ever gets their words.
2. Follow [Experiments](../README.md#experiments): delete this folder and its entries, and add `hosted-apps` to `RETIRED_PLUGIN_IDS`.
3. Delete `hostedApps` from `server/store/db.ts`, `server/store/profile-restore.ts`, `server/tiles/store.ts` and `tests/backup-coverage.test.ts`. Delete `tests/hosted-apps*`.
4. Its tiles stay as ordinary tiles with what they showed last.

`plugin` on a scheduled task with `registerTaskWork` in `server/schedules/runner.ts`, `runWithoutModel` in `server/engine/run.ts`, `quiet` and `asked` in `server/engine/session.ts`, `registerPluginPages` in `src/lib/pluginUi.tsx` and `plugin` on a tile know nothing about apps. Remove them too if no other plugin uses them.
