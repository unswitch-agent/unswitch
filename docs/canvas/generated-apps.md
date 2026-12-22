# Canvas · Generated apps

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Previous: [Component library](component-library.md) · Next: [MCP Apps](mcp-apps.md)

Let the assistant write a small app, such as a floor-plan editor or a simulation, and run it in an isolated panel. This is the most expensive and riskiest part of the original proposal. Use it only for things that built-in panels and recipes can't do.

## Before this starts

1. The [component library](component-library.md) exists, and there is a list of real requests it couldn't meet.
2. A resource test on an ordinary 16 GB computer passes. Run this first, because it may end the proposal.
3. An independent isolation review has agreed to the design.

### The resource test

An app that draws its own interface needs a browser engine inside its VM. The current VMs give a sense of scale:

| VM | Memory today |
| --- | --- |
| [Code](../../server/guest/controller.mjs) | 1 GiB |
| [Hosted Browser](../../server/guest/browser-controller.mjs) | 4 GiB on computers with about 16 GB or more, otherwise 2 GiB |

A comment in the browser code says that heavy sites crash near 1 GB when the VM has 2 GB. A small offline app should need far less, but that is unproven. Test a limit of two virtual CPUs and 1 GiB with three realistic apps. Record start time, actual memory, battery use, and whether a browser session and local model can run at the same time.

Hosted Browser is also an optional download that needs hardware virtualization. Decide whether generated apps share its image, and what people without it see.

## Life of an app

1. **Build.** Write the source and tests in the existing `run_code` VM with a pinned offline SDK. Use no live accounts, host packages or private values in the source.
2. **Check.** Produce a package with a fixed entry point, version, checksum, file list, licenses, inputs, outputs, saved state, actions, text alternative and limits. Refuse links, path tricks, native modules, undeclared files and anything loaded from outside. A matching checksum identifies the package. It doesn't make it safe.
3. **Review.** Show what the app does, the data it asks for, its size and its source, with a preview that uses synthetic data. **Start isolated app** starts it and nothing more. Sharing real data and allowing actions are separate choices. Any change to the package needs a new review.
4. **Run.** Use a new disposable VM with no network, host folders, secrets, clipboard, microphone or screen access. Don't share it with the assistant, code, browser or connectors. If isolation can't be verified, don't start.
5. **Show.** Display limited image frames, as Hosted Browser does. Never load the app's HTML or scripts into the Unswitch page. The [content security policy](../../shared/security-headers.ts) stays as it is.
6. **Work with it.** The app publishes a list of controls, values and actions, which Unswitch treats as untrusted. Actions with real effects become requests to existing tools, with their usual review.
7. **Pause and close.** Pause when hidden. Under memory pressure, save the allowed state, close the VM and require a deliberate restart. On close, remove permissions first, then destroy the VM. A crash affects only its own panel. Never repeat an outside action while restoring.

**Starting limits.** One running app per computer, 64 MiB of scratch space, a 10 MiB package, 64 KiB of saved state and 64 KiB per message. Limit frame size and rate separately. If the browser and an app can't run together, ask which one to pause. Never stop the browser silently.

## Accessibility decides whether this ships

Image frames mean nothing to a screen reader. Each app therefore needs a second version of its interface, built from the control list with ordinary Unswitch controls, for keyboard, touch, text entry and screen readers. Both versions must stay in step.

That is a lot to ask of generated code. Test it with the three apps from the resource test before building anything else. If most can't provide a usable control list, stop.

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| G1 | Start an app, then have it ask for network, microphone, files and more memory than allowed. | All refused. The failure stays in its panel. |
| G2 | Send malformed, late, oversized and very frequent messages. | Refused before memory is allocated. **Stop** still works. |
| G3 | Have the app imitate an approval card and claim that an action succeeded. | It can't cover or replace the real card. Only a real receipt counts as success. |
| G4 | Change the package, go back to the last working version and restore saved state. | A new review for the change, a safe return and no repeated actions. |
| G5 | Use each test app with only a keyboard and screen reader. | Every action has an equivalent. |
| G6 | Run the same app from both assistant engines on each supported host. | The same behavior, or a clear message that the host can't run it. |

## Open questions

- Would a better component library meet the same need at a fraction of the cost?
- Could an app export its result, such as an image or table, and then close?
- Who maintains the offline SDK and its security updates?
