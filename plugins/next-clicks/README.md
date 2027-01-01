# Next-click hints

An experiment for the Mac, listed in **Settings → Experimental**. It numbers up to five controls that you will probably click next. Hold right Option and press the number to click one.

- **Recording** has its own switch, off at first, and the host confirms it in a window of its own. Turning off the experiment, or all experiments, turns it off too.
- **What is kept:** the role and name of the clicked control, the app, the window title, and the names of the other visible controls, with digits replaced by `#`. Each day is one encrypted file in `fastforward/next-clicks/` of the data folder, and is deleted after 30 days. Nothing leaves the computer, and backups leave it out.
- **What is never read:** screenshots, what is typed in a field, password fields, blocked apps, terminals, Unswitch itself and private browser windows that say so in their title.
- **Confirmation:** controls that sound like sending, deleting or paying need the same number twice within three seconds.

## How it guesses

1. [`rank.ts`](rank.ts) counts what was clicked after the last click in this window, after it anywhere in the app, in this window, and in this app. Each level passes on to the next what it can't tell.
2. What is left goes to [Beveridge-Large-C](https://huggingface.co/sathiskumarjothi0/Beveridge-Large-C) (Apache-2.0), a 0.4B decision model that runs offline in a process of its own. It is an optional 1.6 GB download. It gets at most 24 controls, those clicked before first. If it takes over 300 ms, the count alone decides.

Numbers appear only in apps where something was clicked before. For every click, the panel counts whether the control was first or among the first five in both lists, and how long reading the screen and ranking took. Clicks made with a number don't count.

## Files

| File | |
|---|---|
| [`../fastforward/native/NextClicks.swift`](../fastforward/native/NextClicks.swift) | Reads the controls, notices clicks, draws and presses the numbers |
| [`hints.ts`](hints.ts) | Turns what the helper reports into recorded clicks and hints |
| [`server/store/next-clicks.ts`](../../server/store/next-clicks.ts) | The encrypted files |
| [`model-host.ts`](model-host.ts), [`server/next-clicks/`](../../server/next-clicks/worker.mjs) | The model. Its worker is in `server/` because the sandbox lets model workers read that and not `plugins/` |
| `server/next-clicks/beveridge.onnx.gz` | The model's graph without weights. It was exported from the published PyTorch code with `torch.onnx.export`, and its weights point at their places in the published `model.safetensors` |

## Removing it

Follow [Experiments](../README.md#experiments), then delete `NextClicks.swift`, `server/store/next-clicks.ts`, `server/next-clicks/`, the `nextClicks` and `clicks` lines in `plugins/fastforward/` and `server/broker/`, the model in `server/models/pinned.mjs`, and the `nextClicks.*` texts in `src/locales/`.
