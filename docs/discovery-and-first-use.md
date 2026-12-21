# Unswitch discovery and first use

**Proposed product and engineering specification · Days 1–3 of the Unswitch adoption pilot · December 2026**

Someone follows a post on their phone, explores a clearly labeled meeting demo and saves the install link for their laptop. After installation they choose a model and paste their own agenda into chat. They can prepare for a real meeting without connecting a calendar or inbox.

**Product principle.** Fictional examples belong on the public website and in the GitHub README only. Unswitch should base a personal brief on information the user supplies or authorizes. If the evidence is incomplete, ask for the missing information or say what is unknown. Never invent a meeting, attendee, decision or deadline to fill an empty screen.

| Day | Deliverable | Done when |
| --- | --- | --- |
| 1 · Website and GitHub | Lead with the meeting example. Repair navigation and explain installation. | A visitor from the README or a campaign can reach the right preview and the verified install command without searching. |
| 2 · Phone to computer | Offer a public link to the same example and setup instructions on another device. | Sharing, copying, manual transfer and cancellation all work without registration. |
| 3 · Measurement and verification | Validate website events and trace each public entry point through installation. | The team can distinguish demo use, handoff and install intent. No demo content or tracking reaches the installed app. |

**Scope.** Ship website and repository documentation changes only. The pilot requires no app release. Do not add a starter, prefill chat, create Notes, seed memory, alter setup or send a request on the visitor’s behalf.

## Evidence and scope

In the Dec 13–20 website snapshot, four of 123 visitors clicked an installer copy button, six clicks in total. The device report showed 58 mobile visitors. Half of the 24 visitors referred by X were mobile. No recorded copy event was attributed to mobile or X. On GitHub, 133 of 141 visitors reached the overview during Dec 6–19. The audiences can overlap and the time windows differ. Manual copies, direct installs and later visits on another device are unobserved.

The pilot tests two hypotheses. A concrete example will help people decide whether Unswitch is worth setting up. A way to resume on a computer will recover some interest from phones. Neither conclusion follows from the traffic counts alone.

Keep the existing site, simulated workspace, signed release process, pairing and recovery flow, and guided setup. Defer downloadable packages, accounts for the website, new connectors, a workflow gallery, additional campaign pages and general onboarding redesign. No app analytics, device matching, sign-up form or new service is needed.

## Day 1 · A useful first screen

### Website

Use the current hero layout. Replace the general headline and align the adjacent example with the meeting preview. Keep the local/cloud comparison, but show the same decision and dates in both answers. Move no essential action behind the scroll animation.

> **Walk into your next meeting knowing what changed.**
>
> Unswitch turns the notes, emails and calendar events you choose into a short brief. Run it on your computer with a local or cloud model.
>
> **See a meeting demo** · **Install on your computer**
>
> Free and open source · Mac, Windows and Linux

| Surface | Primary action | Secondary action |
| --- | --- | --- |
| Desktop hero | **See a meeting demo** opens the existing website preview. | **Install on Mac**, **Install on Windows** or **Install on Linux** opens the instructions. Use **Install on your computer** when uncertain. |
| Phone or tablet hero | **See a meeting demo** | **Save for desktop** opens the handoff options below. |
| Beside the workspace | **Install on your computer** on desktop or **Save for desktop** on mobile. | **Copy demo link** shares the selected preview without installation instructions. |
| Navigation | **Get started** always reaches the install section. | Keep it accessible by name when only the icon fits. |

Put “Interactive example · Fictional data · No sign-in” above the workspace. Show the decision in the first visible answer even when the document pane is closed. Give the sample a reachable **Open brief** action on narrow screens. If the preview fails to load, keep a short static brief, install and save options available outside the frame.

**Public demo only.** Label the illustration and its simulated tool activity wherever they appear, including the README, the hero and direct links into the preview. Keep this label visible when the preview opens on a phone. Distinguish a proposed date from an approved date.

> **Fictional example · 2 PM roadmap review**
>
> QA wants to move the beta from March 2 to March 9.\
> The audit is done. Launch is still planned for April 2.\
> Today’s decision is whether to accept the delay.\
> Can we agree on March 9?\
> Who owns the launch checklist?

### Links and installation

| Entry | Required result |
| --- | --- |
| [Meeting demo](https://www.unswitch.com/?demo=meeting), `#meeting`, `#podcast`, `#deck` | Select the example and bring the workspace into view. Keep other supported chat keys and legacy aliases working. |
| [Install](https://www.unswitch.com/#download) and legacy [Get started](https://www.unswitch.com/#start) | Both land at the install heading, visible below the sticky header. Place a real `#start` anchor beside `#download` so old links work without JavaScript. |
| `/?demo=meeting#download`, `/?demo=podcast#privacy` | The explicit section wins. Remember the example without scrolling back to it when the frame loads. Back, Forward, reload and language changes preserve the intended section. |
| Missing, invalid or duplicated demo value | Ignore it. Use the default meeting for the preview and respect valid page sections. Never use an incoming value as a link destination, selector or markup. |

Use ordinary links for navigation. Resolve section and scenario separately in `public/assets/js/demo.js`. Its current query fallback can scroll back to the preview on a hash change. Preserve manual tab selection and focus. Detect phones and tablets before applying a desktop OS guess, including Android, iPad desktop mode and in-app browsers. Use neutral copy if ambiguous. Keep both platform tabs and the desktop instructions reachable on any screen.

Label the action **Install**, since it opens instructions. At the command, identify Terminal on Apple Silicon Macs (macOS 14+) and x64 Linux, or PowerShell on x64 Windows with WSL 2. Show prerequisites, a link to review the installer and a separate source-build link for other supported architectures. Keep the existing bootstrap commands, release pins and verification intact.

Under **What happens next**, use three short steps.

1. **Open Unswitch.** Save and confirm the recovery code on your computer. Follow the private pairing link if prompted.
2. **Choose your AI.** A local model needs a download. A cloud provider receives the prompt and any context you share, and may charge for usage.
3. **Prepare for your meeting.** Paste your agenda into chat or choose a calendar to connect. Ask what needs a decision.

The public instructions can suggest a question that contains no invented facts, such as “Using only the agenda I provide, what decisions do we need to make? Flag anything that’s unclear.” Let the person enter it themselves. Never ask them to paste their agenda, recovery code or pairing link into the website.

### GitHub

Build on the [v0.1.15 visual README](https://github.com/unswitch-agent/unswitch/blob/v0.1.15/README.md). In the [README](../README.md), put a one-sentence description and **[See a meeting demo](https://www.unswitch.com/?demo=meeting&utm_source=github&utm_medium=referral&utm_campaign=readme)** · **[Install](https://www.unswitch.com/?utm_source=github&utm_medium=referral&utm_campaign=readme#download)** · **[Security model](../SECURITY.md)** before the feature list. Follow with the labeled example of the decision. Keep the existing responsive product images and descriptive alt text. A future capture of the website demo can replace the first illustration without delaying these links.

Change Quickstart’s `#start` link to `#download`. Retain both verified installer blocks and their generation markers. Explain that prebuilt installation requires no GitHub account. Keep the existing source, update, recovery and removal instructions reachable.

## Day 2 · Save for desktop

**Save for desktop** reveals a small panel beside the action. Keep the preview in place. Use the system share sheet only after the person presses **Share link**.

> **Continue on your computer**
>
> Send yourself this public link to the example and install steps. It contains no personal information.
>
> **Share link** · **Copy link**
>
> Or type **www.unswitch.com/#start** on your computer.

The typed shortcut opens general instructions. The generated link restores the locale and selected example. Show the selectable link when copying is unavailable. Keep **View install steps here** available. Closing the panel returns focus to the button that opened it. Render the typed shortcut and both sets of commands in static HTML. Only collapse inactive tabs or reveal share controls once JavaScript is ready.

### Public link contract

For a visitor on the Portuguese page who selected the podcast, generate `https://www.unswitch.com/pt-br/?via=handoff&demo=podcast#download`. A plain **Copy demo link** for that visitor produces `https://www.unswitch.com/pt-br/#podcast`. The two commands have different purposes.

- Construct the URL from the public origin, a supported locale path (`/`, `/pt-br/`, `/bg/`) and a validated scenario from the existing `VALID_CHATS` list. Default to `meeting` without a selection. Use the current choice even if the incoming query named a different scenario.
- Drop all other input, including campaign parameters, referrers, arbitrary fragments and user text. Use the same link for everyone choosing that language and example. No lookup, expiration, personalized token, local app URL, account pairing or automatic download.
- At the destination, display **Review the meeting demo** (or the selected example) beside the platform tabs. This opens the public preview. **Back to install** returns to the instructions. If the link reopens on a phone, still honor the install destination and offer the save panel again.
- The public site never probes a local app or passes parameters into an installer. Every scenario link stays on the website. Do not offer to import the demo, open it in Unswitch or resume it as a live chat.

| Outcome | UI behavior |
| --- | --- |
| Native share available | Share only a localized public title and the clean URL. On return leave the link available. A resolved [share request](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/share) does not prove delivery. |
| Share dismissed or unsupported | Dismissal is neutral. Do not write to the clipboard automatically. Hide an unavailable share action and offer copy or manual selection. |
| Clipboard succeeds | Announce **Copied** only after [the write succeeds](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/writeText). Restore the label after a short delay. |
| Clipboard fails or is unavailable | Show **Select and copy the link** or **Select and copy the command** with selectable content. Keep the action retryable. Never show success on rejection. |

Use the same clipboard result handling for the demo, handoff and install commands. Today `demo.js` calls its success handler on rejection or missing clipboard support, while `site.js` has no visible install-copy failure state.

## Day 3 · Verify the path from demo to installation

Use a clean browser profile and a disposable test installation. Follow the README demo link, the plain install link and a saved phone link. Compare each installation with a direct install of the same release. The commands and application state must be independent of the selected preview and campaign.

| What the user has | Guidance on the website and in the README |
| --- | --- |
| An agenda or their own notes | Start a chat with the material they choose to share. Ask for decisions and open questions based on that material. |
| A calendar they want to use | Choose the account and meeting themselves. Review the requested access before using it. |
| No material or no access | Explain what the user can provide or how to select a source. Keep the public demo available in the browser. |
| Incomplete or conflicting information | Ask which details need confirmation. Keep suggestions separate from facts and leave unknown names, owners and dates unresolved. |

**Existing app behavior.** [Setup](../src/features/setup/StarterJobStep.tsx) already has an optional sample checkbox. The [prompt builder](../src/features/setup/starterJobs.ts) can generate an editable fictional request when selected. This pilot neither promotes nor invokes that path. Changing that existing option is separate from the website and README work.

### Website measurement

Use the existing website Umami property. Keep the tracker out of the preview frame, installed app and installers. Actions must work with the tracker blocked or offline. Keep the original three [click events](https://docs.umami.is/docs/track-events) so the pre-launch comparison survives. One owner emits each event. Do not count both an HTML attribute and a JavaScript call for one click.

| Event | Fire when | Additional fields |
| --- | --- | --- |
| `demo-interact` | First deliberate example selection or document open per example per page load. Exclude initial render, incoming links, resize and automatic frame selection. | `demo` |
| `handoff-start` | Visitor opens **Save for desktop**. | `demo` |
| `handoff-result` | One outcome per explicit share or copy attempt. | `demo`, `method` = share or copy, `result` = resolved, cancelled or failed |
| `handoff-open` | Once on initial load of a valid generated handoff link. Exclude tab changes, hash changes and language switches within the page. | `demo` |
| `install-view` | The platform choices and command area first enter the viewport, once per page load including direct links. | None |
| `copy-install-unix`, `copy-install-windows`, `copy-demo-link` | Existing buttons are clicked. These count attempts. | Keep existing names and meanings. |
| `install-copy-result` | One clipboard outcome per installer copy attempt, including missing clipboard support. | `target` = unix or windows, `result` = copied or unavailable |

Use the existing device, locale path and campaign dimensions. Accept only known enum values for custom fields. The parent page validates both origin and frame source and accepts only recognized scenarios and explicit interaction types. Keep initialization messages silent. Only pass a bounded action code from the frame. Never forward the message body.

Keep hash exclusion. Filter the tracker’s page and event URLs before sending. Keep the locale path, a recognized referral domain and only approved campaign values. Start with sources `github` and `x`, media `referral` and `social`, campaigns `readme` and `brief_pilot`, and content `decision`, `audio` and `approval`. Strip referrer paths, unknown query values, free text and fragments. Never attach clipboard contents, errors or identifying fields. Use [Umami’s before-send hook](https://docs.umami.is/docs/tracker-configuration) before the first pageview. If filtering cannot initialize, leave analytics off. Correct the website README’s claim that the site loads no analytics.

### Weekly review

Use seven complete days before and after rollout in the same time zone. Record the deployment date, exclude any partial rollout day and report counts alongside rates. Compare sources and devices only when denominators are available. Newly introduced events have no historical baseline.

| Question | Measure | Next decision |
| --- | --- | --- |
| Is the example getting used? | Unique visitors with `demo-interact` divided by website visitors, by campaign and device. | If visitors arrive but do not interact, inspect first-screen copy and preview usability. |
| Does the handoff work? | Count mobile starts and outcomes, then computer visitors opening handoff links and clicking an installer in that visit. | Investigate high failure counts or few computer opens. A shared public link cannot identify a person across devices. |
| Is install intent improving? | **Primary** · Unique laptop or desktop visitors with either installer click divided by all laptop or desktop visitors. Deduplicate across buttons. Track successful clipboard results separately. | If people view instructions but rarely copy, observe setup and test packaging. Compare desktop rates with a desktop baseline. The original 4/123 covers all devices. |
| Did it help at work? | In the later ten-person pilot, ask who used a brief for a real meeting within 48 hours and who returned on another day within seven days. | Aim for seven first uses and four returns. Treat these as pilot targets. Count only reported use with the participant’s own material. |

## Delivery and acceptance

**Website owners** work in the separate `unswitch-web` repository. Update the English, Brazilian Portuguese and Bulgarian homepages, `public/assets/css/site.css`, `public/assets/js/{demo,site}.js`, and `public/preview/app.js` where the interaction originates. Reuse the locale system, origin checks and content security policy. Extend `tools/check-pages.mjs` for required targets, action names and parity. Test dynamic behavior separately with the local preview and a recording stub for analytics.

**Repository owners** update the [README](../README.md) links, captions and first-use guidance. Keep the verified blocks intact. No runtime, setup, installer or permission changes belong in this proposal.

| Release check | Passing result |
| --- | --- |
| Links | Test each locale with a bare URL, both install anchors, an explicit demo, campaign parameters, malformed values and a handoff. Verify visible heading and selected example after frame load, reload, Back and language changes. |
| Phone and desktop | Test iOS Safari, Android Chrome, an in-app browser and a desktop browser. Check 320 px width, reduced keyboard height, tablet, desktop, large text, reduced motion and keyboard-only use. All actions wrap, scroll and retain focus. |
| Failure modes | Disable JavaScript, analytics, the iframe, sharing and clipboard access separately. Static copy, manual install commands and the typed desktop shortcut stay usable. Cancel never implies success. |
| Measurement | With a stub, assert exact event names, counts and outgoing fields. Exercise two clicks, a rejected write, repeated frame load, forged messages, a fresh handoff and a same-page hash change. No content or unknown parameter reaches the tracker. |
| Demo boundary | Verify every preview is labeled, including direct links. Compare the command text and installer URLs across scenarios. No demo IDs, campaign values, prompts or sample content reach the installer, local app, drafts, Notes or memory. |
| First-use guidance | Check the README and all website locales. With no connected accounts, a user can identify how to start with their own material. No step asks them to recreate the demo, enable sample mode or grant access just to get started. |

**Ship in order.** Publish the compatible anchors, website controls and measurement together, then update the README links. Run `npm run check` in the website repository and the [repository harness](../AGENTS.md) in Unswitch. From the app tag named by the website run `node scripts/sync-installers.mjs --check --website ../unswitch-web` per the [release guide](release-signing.md). Validate the public path on a clean computer before promotion.

**Rollback.** If the new controls fail, restore ordinary demo links and installation instructions while preserving the demo labels, both install anchors and release pins. Disable event emission independently. No app rollback or data cleanup is necessary.
