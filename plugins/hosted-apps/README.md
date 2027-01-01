# Apps (experiment)

Describe a small app, and Unswitch builds it, runs it in a VM of its own and draws it in your theme. Turn it on under **Settings → Experimental**. It is an idea being tried out, so it may be removed again.

## How it works

- **An app is a tile that can do more.** They have the same ID. The tile on Start shows its short view, and its page shows the rest, also on a paired phone. Removing the tile removes the app and everything entered in it.
- **The assistant writes one TypeScript file** with `data`, `tile`, `screen` and `on` (`guide.ts`). `app_save` runs it on its sample data, with a few presses, and then on the data that is already there. Only code that gets through all of it is kept. Earlier versions stay, and **Go back to this** returns to one.
- **The code runs in the offline VM that local MCP servers use** (`vm.ts`, `guest.mjs`). It has no network, files or accounts. At most two VMs run at once, and each one ends after three minutes without a press.
- **Unswitch draws the page.** The code answers with parts such as a table, a form or a button, and `parts.ts` checks every one. No HTML or code of an app reaches the window.
- **A broken app stays contained.** Its last good page stays in view. An answer that takes longer than 10 seconds ends the VM, and three failures in ten minutes pause the app.
- **Node in the VM knows English only.** Apps get today's date as `today` and `day(date)`, and write names of months in other languages themselves. Adding `icu-data-full` to the guest image would lift this.

It can't use the internet, accounts or files, run by itself, send notifications or draw freely. Scheduled tasks can't make or change apps.

## What a VM costs

Measured once, on a MacBook Air with an M5 and 32 GB, with other work going on: the first page took 5.6 seconds the first time and then about 1.6 seconds, a press about 1 ms, and each running app about 216 MB for its VM and 75 to 140 MB for the process that controls it. Windows and Linux have not been measured.

## Removing it

1. Follow [Experiments](../README.md#experiments): delete this folder and its entries, and add `hosted-apps` to `RETIRED_PLUGIN_IDS`.
2. Delete `hostedApps` from `server/store/db.ts`, `server/store/profile-restore.ts`, `server/tiles/store.ts` and `tests/backup-coverage.test.ts`. Delete `tests/hosted-apps*`.
3. Its tiles stay as ordinary tiles with what they showed last.

`registerPluginPages` in `src/lib/pluginUi.tsx` and `plugin` on a tile know nothing about apps. Remove them too if no other plugin uses them.
