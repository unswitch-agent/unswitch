# Fast, interruptible Computer Use

This document records the performance work for ordinary Computer Use and the separate [experimental Live Desktop feature](memory-and-voice.md#live-desktop). The [Live Desktop security model](../SECURITY.md#experimental-live-desktop) describes the current consent and sharing boundaries.

**The approach in one paragraph.** Remove local overhead first, because it costs seconds and helps every model. Put a pause in front of sending, deleting, paying and publishing before making actions faster. Then add a fast executor that only the broker can drive, short batches and interruptible local voice. Treat live video streaming to a cloud model as a separate experiment that must earn its place.

## 1. Goals

- Ordinary desktop tasks finish several times faster than today, with no drop in task success.
- The user can say "stop" or "no, the other tab" while actions are running, and the current action is cancelled.
- Every action still passes through `DesktopAuthority` in the broker.
- Voice stays on this computer by default.

**Not goals:** matching Skydive on games, live drawing or other tasks that need many frames per second. Scheduled tasks also stay out. Computer Use remains locked off there.

### What Skydive actually claims

- The 17× and 26× figures measure response time against the same model in OpenAI's older computer use. Whole tasks took about 2 minutes instead of 11, which is roughly 5×. [1]
- Actions are checked by monitors before they run. It also asks for review and pauses for a few seconds before actions such as sending a message or permanently deleting files. [1][2]
- OpenAI told VentureBeat it does not offer on-device, app-level blocking. Unswitch does, and should keep that advantage. [3]
- None of the pages reviewed mention a developer API. They also give no clicks-per-minute figure.

## 2. Where time goes today

Measured on one Apple M5 Mac with `agent-desktop` 1.4.0 and 22 windowed apps. The commands were run directly, outside the app and its sandbox, so treat these as estimates until Phase 0 measures the real path.

| Work before an action | When it happens | Median |
| --- | --- | --- |
| App inventory through `osascript` | Every read or action | 113 ms |
| `list-windows` for the target app | Every read or action | 133 ms |
| `list-windows` for every app, four at a time | Each focus check before physical input | 3.3 s |
| Global `list-windows` probe | At most once a minute, before the sweep above | 1.5 s, and it timed out on all 13 tries |

The cost of starting a process is small: about 1 ms, or 6 ms with `sandbox-exec`. The expensive part is asking every app about its windows.

Other limits in the code:

- **Focus checks are untargeted.** [`ensureWindowFocused`](../plugins/fastforward/tools/common.ts) calls `verifyTarget` with `requireFocus`, which lists every window. Coordinate clicks, drags, coordinate scrolling and key presses all take this path. The broker then repeats a targeted check in [`prepare()`](../server/broker/desktop-authority.ts).
- **One action per model step.** Each click or screenshot is a full model request plus a disclosure check.
- **The disclosure check may be slow.** With sensitive-data checks set to **Ask first**, a step can run the local classifier. Its share of the time has not been measured.
- **Turn limits are low for fast work.** A turn ends at 40 model steps ([pi-runner.ts](../server/engine/pi-runner.ts)) or 120 desktop actions ([agent-desktop.ts](../plugins/fastforward/core/agent-desktop.ts)).
- **Voice is half-duplex.** The microphone is off while the assistant is working or speaking ([useVoiceSession.ts](../src/features/voice/useVoiceSession.ts)). A clip ends after 800 ms of silence.
- **Steering does not interrupt.** A new message waits for the current step to finish. Claude Code chats do not support steering and return "Wait for this answer to finish".

## 3. Rules that must hold in every phase

1. **Only the broker dispatches input.** The runtime may request an action. It never holds a pipe that can click or type.
2. **A cache never authorizes.** Cached window state can speed up lookups. The broker rechecks the target window, app, title, focus and blocklist immediately before dispatch.
3. **Every frame that leaves this computer is scanned for password fields at capture time.** If the scan is incomplete, or anything changed, drop the frame.
4. **Consent names every model that can see the desktop.** Switching to an unlisted model needs a new card.
5. **Audio heard while the assistant is working or speaking can stop or redirect. It can never approve.**
6. **Stop always works.** Escape, spoken "stop" and the on-screen button cancel queued actions and release any held mouse button or key.
7. **Fail closed.** If a check cannot complete, the action does not run.

### Today's gaps against those rules

| Gap | Why it matters |
| --- | --- |
| Destructive-phrase checks live in the plugin, and approved Full Control skips them ([desktop-review.ts](../plugins/fastforward/desktop-review.ts)). `server/broker/` has no phrase checks. | Full Control sends and deletes without pausing. |
| Coordinate clicks carry no element label. | Neither the phrase check nor the blocked-menu check can see what is being clicked. |
| The runtime writes the native observer's command pipe ([observer-bridge.ts](../plugins/fastforward/observer-bridge.ts)). | Adding clicks to that helper would bypass `DesktopAuthority`. |
| Buffered observer frames use password positions from the last focus or window event, or a 1-second timer ([Main.swift](../plugins/fastforward/native/Main.swift)). | A password field that appears in between could be sent unmasked. Today the user reviews those captures first. A live stream has no review. |
| On-demand [`captureWindowScreenshot`](../plugins/fastforward/native/ContextRecorder.swift) scans password fields before capture, and only rechecks Secure Input afterward. | Window title, bounds or newly rendered password fields can change mid-capture, especially right after a click or Return. |
| Only password fields are masked. | One-time codes, API keys and revealed passwords stay visible. |

## 4. Design decisions

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Should Full Control pause before sending, deleting, paying or publishing? | Yes in ordinary Computer Use, for detected actions, with a host-confirmed opt-out. Live blocks detected consequential actions unless explicitly enabled for that session. |
| D2 | Should the microphone stay open while actions run? | Yes, in Voice Mode with Full Control. Suspend voice streaming during playback. Ordinary Voice Mode turns off the microphone. Live can run local interruption detection on supported browsers. |
| D3 | Which platform comes first? | macOS. Windows and Linux keep the current path and get the pause and voice changes. |
| D4 | Should Unswitch stream live audio and video to a cloud model? | Only during an explicitly started Live Desktop session on the host computer. |

## 5. Target design

```mermaid
flowchart LR
    Mic["Ordinary Voice Mode (local Whisper)"] -->|hold, cancel, redirect| Runtime
    Model["Selected model"] <--> Runtime["Runtime: tools, review cards"]
    Runtime -->|action requests| Authority["Broker: DesktopAuthority"]
    Authority --> Gate["Commit gate"]
    Gate --> Input["Input helper (offline, broker-only pipe)"]
    Authority --> AD["agent-desktop: snapshot, find, ref actions"]
    Observer["Native observer: capture, Escape"] -->|redacted frames| Runtime
    Observer -->|hardware Escape| Authority
```

The input helper is a new, separate binary. The observer stays a capture and Escape-key process and gains no new ability to click or type.

## 6. Phases

Each phase ships on its own and leaves the product in a releasable state.

### Phase 0: Measure

**Build**

- Add timing to each stage of a desktop step: review, broker preparation, inventory, focus check, dispatch, capture (including `SCShareableContent` and `AXHelper.collectSecureFieldRects` on large browser and Electron windows), disclosure check, time to first model token and total model time.
- Keep timings local. Record durations and tool names only, never window titles, text or app names.
- Create a benchmark of about ten repeatable tasks in disposable documents and a local test page. Cover form filling, spreadsheet cells, menus, tab switching, dragging, scrolling, a browser web-app submit flow and one task that ends in a send button.
- Record success rate, wrong clicks, recovery steps and total time. Run each task several times per model.

**Done when** a baseline exists for the current release, and it shows how much of a step is local work, disclosure checking and model time.

### Phase 1: Remove the avoidable waits

**Build**

- Limit focus checks to the target app and window. The broker already accepts a target hint and checks exclusive focus against the frontmost app.
- Keep the rule that blocks keyboard input while the target app shows an Unswitch window (`hasSelfSibling` for `press` and headed `type`/`set-value`/`clear`). Scope it to all windows of the target app instead of all open apps.
- Skip the global window probe when a target is known.
- Harden [`captureWindowScreenshot`](../plugins/fastforward/native/ContextRecorder.swift) to recheck window identity, title, bounds, password-field rects and Secure Input *after* capture, dropping the frame if anything changed (Rule 3).
- Attach one redacted screenshot to each successful action result through that hardened on-demand path, after a short bounded settle wait so fast clicks do not capture pre-transition frames. Skip it when the user lacks read consent or capture is unavailable, and say so in the result.
- Limit how many screenshots accumulate inside a long turn. [compaction.ts](../server/engine/compaction.ts) already evicts old ones between turns, while mid-turn [`desktopProjection`](../server/engine/session.ts) and `sentTurnMessages` verify exact `toolResult` digests. Record evicted stub digests in both (`desktopResults` and `sentTurnMessages`) so `desktopScope` and disclosure evidence stay valid, and evict in chunks (for example keeping the last 2–3 screenshots and compacting every few steps) rather than every step so provider prompt caching stays warm.
- For approved Full Control turns, replace the 40-step limit with a time and action budget. Keep existing limits elsewhere.

**Test:** extend `fastforward-window-inventory`, `audit-computer-use` and `cross-platform-computer-use`. Cover two windows of one app, a focus change between check and action, an Unswitch window in the same app, a closed window, a blocked app coming to the front, a password field or title change during post-action capture, and mid-turn screenshot eviction preserving `desktopScope`.

**Done when** a focus check no longer grows with the number of open apps, and benchmark success is no worse than the baseline.

### Phase 2: Pause before consequences

**Build**

- Before a click, the broker looks up the accessibility element under the pointer or behind the ref. It reads the role and label itself and ignores any label supplied by the model. Enable renderer accessibility on Chromium/Electron PIDs when needed, and walk up a bounded number of ancestors when `(x, y)` hits a child `AXImage` or `AXStaticText` inside a button, link or menu item.
- Match against the multilingual lists in [action-phrases.ts](../server/desktop/action-phrases.ts). Treat matches for send, delete, pay and publish as commit actions. Refuse blocked menu actions for coordinate clicks too.
- Handle keys and typed newlines separately:
  - `Cmd+Return` and `Ctrl+Return` count as commit actions.
  - Plain `Return` counts when the window's default button or focused element matches a commit phrase, when the focused app is a mail or messaging app, or when typing in a browser tab whose title or form context matches a messaging, mail or checkout surface (tune against the measured false-pause rate).
  - `Space` counts when the focused element is a button or control matching a commit phrase.
  - `desktop_type` (`type` and `type_keys`) checks `stdinText` for embedded `\n` or `\r` under the same rules as `Return`, so typed newlines cannot bypass the gate in Full Control.
  - Plain `Return` in a spreadsheet or ordinary multi-line text field does not pause.
- Pause on a button that has no label. Allow clicks on open canvas areas, where there is no element to inspect.
- Where no hit test is available, pause every coordinate click rather than skipping element checks (Rule 7). This covers Linux, and Windows outside Live Desktop. In a Live session on Windows, UI Automation identifies the control under the click.
- On a match, the broker returns "needs confirmation" with a single-use token. Bind it to the chat, window, element, action and a short expiry. The runtime shows the normal card and returns the token after approval. Any change to the window or element voids it.
- Update the Full Control card, Settings copy, all three locales, SECURITY.md and `skills/unswitch-guide/` in the same change. Register the commit pause card as a one-time-only reason in [consent-registry.ts](../shared/consent-registry.ts), and register the host-confirmed opt-out setting in [permission-commit.ts](../server/store/permission-commit.ts), [host-permissions.ts](../server/broker/host-permissions.ts) and the desktop capability allowlist in [rpc/desktop.ts](../server/broker/rpc/desktop.ts).

**What this does not cover**

- Icons with no accessible name inside canvas apps, and labels in languages outside the lists.
- A compromised runtime forging in-chat approvals. SECURITY.md treats the runtime controller as trusted for in-chat consent cards, while the broker still requires OS-level host confirmation in `HostPermissions` to enable Full Control or turn off the commit gate, and enforces blocklists and Unswitch-window rules itself. The single-use commit token stops a mistaken or manipulated model, which cannot create a token.

**Test:** model-supplied labels that disagree with the real element, coordinate clicks on Send, icon-only `AXImage` children inside labeled buttons, `desktop_type` containing `\n`, `Space` on a focused Send button, browser web forms, non-macOS fail-closed coordinate clicks, a label that changes after approval, token reuse, token expiry, localized buttons, and spoken yes or no.

**Done when** every commit action in the benchmark pauses, with and without refs, and the pause rate on harmless actions is low enough that people do not turn it off. Record that rate.

### Phase 3: Fast executor and short batches

**Build the helper**

- Create a small Swift helper for window inventory, focus, element lookup, pointer input and key input. Give it its own signing identifier, sealed digest and sandbox profile in `ALL_MAC_PROFILES`, with no network or file writes.
- Start it only from the broker, under a new spawn kind that the runtime cannot request. Keep its pipe inside the broker.
- Keep `agent-desktop` for snapshots, search and ref actions. Its refs belong to its own session, so moving them would mean rebuilding the snapshot engine. Those actions still gain from the faster inventory.
- Update cached state from system notifications. Before each dispatch, verify the target directly via `CGWindowListCopyWindowInfo` (single `CGWindowID`) plus `NSWorkspace.frontmostApplication` and targeted `AXUIElement` (`kAXFocusedWindowAttribute` and `kAXTitleAttribute`) on the target PID only, because `kCGWindowName` requires Screen Recording and can lag behind browser tab switches.
- Tag helper-posted `CGEvent`s via `CGEventField.eventSourceUserData` (or coordinate directly between the broker and observer) so `EventTap` immediately separates physical user input from synthetic batch actions without relying on coarse runtime time leases.
- Disable or replace `agent-desktop`'s 3.5-second `cursor-overlay` keepalive subprocess ([agent-desktop.ts](../plugins/fastforward/core/agent-desktop.ts)) while the fast helper is active so periodic overlay spawns do not contend with `DesktopAuthority`'s per-scope `running` lock.
- On cancel, release held buttons and modifiers before exiting. If the helper is killed mid-drag, the broker starts a short-lived instance to release them.
- If the helper fails verification or crashes, fall back to the current path. Never continue with unchecked input.

**Build batches**

- Add `desktop_act_batch` with up to five actions in one window. Count every sub-action inside the batch against the turn's step and action budget.
- Review every action before the first one runs, then check each again at dispatch.
- Stop at the first failure, focus change, title change, new dialog or user input. Return what completed, what did not, and one redacted screenshot.
- Never allow a commit action, app launch or app switch inside a batch.

**Test:** the runtime cannot start or write to the helper. Cover title changes mid-batch, dialogs that appear mid-batch, physical user input vs. synthetic input mid-batch, batch step-budget counting, Escape mid-drag, helper crashes, secure input turning on and the packaged-build signature check. Confirm on a clean Mac whether the new binary triggers another Accessibility prompt.

**Done when** local time before a pointer or key action meets the target in section 7, and all existing desktop security tests pass unchanged.

### Phase 4: Interruptible local voice

**Build**

- Keep the microphone open while desktop actions run. Keep it off during playback and the short echo tail that follows.
- When speech starts, hold new desktop actions immediately. Do not wait for the transcript. Lower [`Vad`](../src/features/voice/vad.ts)'s speech-start threshold from 150 ms to roughly 80–100 ms in barge-in mode so worklet, IPC and broker hold fit under the 250 ms target. If the sound turns out to be noise, release the hold.
- Guard against false holds from desktop audio. Browser `echoCancellation` only cancels audio from Unswitch's own tab, not YouTube, Zoom or chimes in other apps, and `Vad` is RMS-only. Test whether a lightweight local speech detector (such as Silero VAD) or a bounded hold-release policy is needed so system audio does not stall batches, and keep barge-in easy to mute.
- When the transcript arrives:
  - "Stop" and its localized forms cancel the turn.
  - Anything else cancels the current action and then delivers the new instruction with a list of what already happened.
- Claude Code chats cannot be steered. Stop the turn and start a new one with the same information, stripping invalidated `@snap:eN` refs since `endRun` closes the `agent-desktop` session.
- Accept approvals only when a card is open and the microphone was opened for that card. When a commit card opens during barge-in listening, transition immediately from barge-in to mic off (discarding any in-progress clip and ignoring any in-flight barge-in transcript via the `approval.id` guard), play the spoken prompt, and only then reopen the mic in decision mode for that card.
- Test a shorter silence window while actions run. Keep 800 ms for ordinary conversation unless measurements support changing it.
- Update the half-duplex text in [memory-and-voice.md](memory-and-voice.md) and SECURITY.md.

**Test:** a video that says "yes" and "send" while a card opens, speech across a card boundary, background noise, laptop speakers, headphones, all three languages, and a correction given mid-drag.

**Done when** held actions meet the target in section 7, and no test recording can approve anything.

### Phase 5: Faster model *(implemented)*

**Build**

- Run the benchmark with each candidate at its fastest usable setting. Compare success and total time, not just time per step.
- Keep Computer Use model recommendations in Settings and explicit Fast-Forward workflows. Do not suggest changing models in unrelated chats.
- Bind ordinary Full Control to the approved models. Prior private context remains subject to the selected chat model’s disclosure checks.
- If a second model helps with difficult screens, list both on the Full Control card and bind the grant to that exact pair. Never escalate silently to a model the card did not name.
- Keep local-model chats fully local.

| Candidate | Standard price per 1M tokens (input / output) | Note |
| --- | --- | --- |
| `gemini-3.5-flash-lite` | $0.30 / $2.50 | Supports computer use. Google warns that minimal thinking can end multi-step tool tasks early. [4][5] |
| `gpt-6.1-terra` | $1.00 / $5.00 | Supports computer use. Takes text and images, not audio or video. [6][7] |
| `gemini-helium` | $1.50 / $7.50 | Current Google recommendation in Unswitch. [5] |

**Done when** the recommended model beats the baseline on total time without a lower success rate.

### Phase 6: Live streaming experiment *(implemented — opt-in experimental)*

Before expanding the experiment, check these conditions.

- Phases 0 to 5 have shipped.
- Measurements show that waiting for screenshots or transcription is still the main delay.
- One frame per second is enough for the tasks that matter.

**Known limits of the earlier streaming model, `gemini-4-live`**

- Video is limited to 1 frame per second. [8]
- Audio and video sessions last 2 minutes without context compression. A connection lasts about 10 minutes and must then be resumed. [9]
- Idle sessions hard-close after 120 seconds with no client messages or active model output (`1008` / `409 ABORTED`, no `GoAway`; WebSocket Ping/Pong does not reset the timer). The broker closes idle sessions early and reconnects on resume. [9]
- The built-in computer use tool is not listed for this model, so Unswitch supplies its own functions. [10][11] In background reasoning mode (`low`/`medium`/`high`), every function must use `behavior: "NON_BLOCKING"`, and completion must track `serverContent.interactionStatus === "IDLE"` rather than `turnComplete`. [10]
- When the user interrupts, Google discards pending calls and returns their IDs. [8] Clicks that already ran stay done, so the broker must report what completed.
- Earlier context **is** billed again on each turn: the Live API uses compounding per-turn billing across the active context window (raw audio and video tokens re-bill every turn, transcriptions add text output tokens, and Proactive Audio—permanently enabled on `gemini-4-live`—bills input audio continuously while listening). List prices are about $0.007 per minute for audio and video input and $0.018 per minute for spoken output, so `contextWindowCompression` (sliding window) is mandatory to cap cost alongside implicit prefix caching (`cached_content_token_count`). [5][12]

**Build**

- The broker owns the connection, the key and the single allowed host. Only the broker opens the Live WebSocket.
- Require host confirmation in Settings, Full control, and a separate signed start in a local browser tab on the Mac. Verify the native sharing indicator before connecting and keep it visible outside the browser. Stop on indicator loss, tab disconnect or expiry of the ten-second owner lease.
- Use Gemini Live 1 with low reasoning. Explain that Google receives microphone audio, selected window images, titles, off-screen and visible text, field values and desktop tool results. Selecting a browser can expose multiple tabs.
- Offer optional task delegation to Gemini Helium with low reasoning. It receives a model-generated task, an optional screenshot, tool descriptions and authorized results. Keep earlier history, memories, schedules and desktop control out of delegation. Require independent session permission to share eligible answers with Gemini Live. Both options default to off.
- Scan for password fields before and after each capture. Drop the frame if the window, title, secure fields or secure-input state changed. Do not reuse the observer's buffered frames.
- Capture the selected window directly. Drop blocked, terminal, Unswitch and unverified targets, including when the active tab changes.
- Bind each start to selected apps or individual windows and the current Google credential. End Live when the credential changes. Stop renewing the tab lease until a control request is acknowledged.
- Block detected sends, deletions, payments and posts unless the user separately authorizes them for this session. Keep unidentified controls manual even with that permission.
- Pause audio and video for delegated reviews. Send the full request only to the initiating tab and keep just its status and ID in shared chat state.
- Treat on-screen text as untrusted. It cannot authorize anything.

**Permission, sight and results**

- Use a separate Live manager and explicit Live session ID. Check each action against the signed grant. Pause after five minutes without detected speech.
- Treat a window that moved on as news, not as a failure. Send nothing, return the current page and let the model continue. Do not count it toward the three-failure pause. Pause after six in a row.
- Request `MEDIA_RESOLUTION_HIGH`. Without it, frames are too coarse to read page text. Compress context at 64,000 tokens down to 32,000. Both raise the cost of a session.
- Follow the selected window the user is in. If none is in front, keep the one they used last. After an action, stay on that window for 3 seconds.
- Tell the model which window the picture shows and when it stops, as untrusted text between replies. `desktop_look` returns once a new picture has been sent.
- Mark snapshot elements outside the window as `[off-screen]`.
- Return the window title, focused field and any dialog with each action. A tab click also returns the new page's references.
- `desktop_fill_fields` fills up to eight fields in one call. Review every field first, check each one at the broker, stop at the first problem and list what was filled, what is uncertain and what was not attempted.

**Latency and safety checks**

- During Live playback, suspend the outgoing microphone stream. With verified echo cancellation and an AudioWorklet, locally compare microphone and speaker samples. Require 100 ms of distinct speech before stopping playback and forwarding the speech onset. Tapping the orb or pressing Space also interrupts playback. Mute and approval disable the detector.
- For Chrome transfers, read the requested source values together, switch once, refresh the destination references and verify the filled fields there. Warn on a return to the source. Pause on A → B → A → B or three visits in a row to the same tab without a successful fill.
- Pause on three tool failures without a successful fill or cell selection, four identical reads within ten reads without a mutation, repeated clicks or 40 calls per instruction. Discard queued actions and show the reason. After **Resume**, wait for local speech before restarting frames and actions. Discard late calls and pause again after three more groups of unsolicited calls. A new local speech onset resets the limits. Model narration and turn boundaries cannot reset them.
- Send ordered 16 kHz PCM over signed requests, starting with about 40 ms of audio. Coalesce up to 200 ms while a request is in flight. If more than 400 ms would queue, pause and ask the user to repeat the instruction. A new session or media generation invalidates delayed microphone packets and speech holds. The Live speech endpoint uses 500 ms of silence.
- On speech onset, briefly hold desktop input locally. A hold cannot grant permission or approve an action. Discard a capture that overlaps an action, pause, local approval or reconnect. Hold routine frames while an action runs. Only an accepted frame uses up the one-per-second limit. Skip the ordinary post-action screenshot in Live.
- A verified macOS window can accept 2–5 predictable navigation steps in one call. Recheck the target and stop on changes or a gated action. Report partial completion without repeating steps. Use separate calls when verification is unavailable.
- Compare p50 and p95 on the same disposable sheet and local browser tabs. Record speech end to first audible reply and first completed action using the browser performance entries `unswitch.live.speech-end-to-first-audio` and `unswitch.live.speech-end-to-first-action`. The local timing ring also records setup, queue, tool, action, frame and turn durations. **Computer Use speed** in the plugin details shows these durations and saves them to a file. Keep window titles, screen contents, audio and transcripts out of timing data.
- The automated jitter test alternates 300 ms and 100 ms captures. It expects six accepted frames in 6.2 seconds and discards captures that predate a pause or action. These checks measure the local pipeline. Provider latency and task success still need end-to-end measurement.

**Stop the experiment if** it does not clearly beat Phase 5 on the benchmark, if any password-field test leaks a frame, or if people misunderstand what is being shared.

## 7. Targets

These are proposed starting points. Adjust them once Phase 0 has a baseline.

| Measure | Target |
| --- | --- |
| Local time before a pointer or key action | Under 50 ms at the median, under 150 ms at the 95th percentile |
| Speech start to no further actions dispatched | Under 250 ms |
| Escape to no further actions dispatched | Under 100 ms |
| Total task time against the baseline | At least 3× faster |
| Task success | No lower than the baseline |
| Commit actions that run without a pause in ordinary Computer Use | Zero in the benchmark |
| Unmasked password fields in captured test frames | Zero |

## 8. Main risks

| Risk | Response |
| --- | --- |
| Faster actions make mistakes worse | Phase 2 ships before batches and the fast executor |
| Text on screen manipulates the model | Use the broker commit gate, blocklist and batch limits. Never accept approval from screen content. Explain the residual risk of actions that escape detection or have been authorized up front. |
| The window changes between check and click | Live recheck at dispatch, and stop on any change |
| Too many pauses lead people to disable the gate | Measure the pause rate and tune the Return-key rules |
| A new helper widens the trusted code | Small scope, no network, separate signature, broker-only pipe |
| Sensitive text remains visible in images | Say so on the card. Only password fields are masked |
| Open microphone picks up other voices | Interruption audio cannot approve cards. For ordinary voice approvals, anyone near a listening microphone may answer. |
| Audio from other desktop apps triggers false holds | Browser echo cancellation only covers Unswitch's tab; test local speech VAD, bounded hold release and quick barge-in mute |

## 9. Release checklist for every phase

- `npm run check`, `npm run build:reviewer` and `npm run build` pass. `npm test` passes outside the sandbox.
- New settings and consents are registered with their canonical owners in AGENTS.md.
- Copy is at most 140 characters and present in English, Brazilian Portuguese and Bulgarian.
- `skills/unswitch-guide/`, SECURITY.md and the relevant docs change with the behavior.
- Cards and settings are checked at desktop and phone widths.
- Changed voice flows are tested from spoken request to final reply.
- Windows and Linux behavior is tested, even when a phase only speeds up macOS.

## 10. Changes from the original proposal

| Original | This plan | Reason |
| --- | --- | --- |
| Add clicks to the existing Swift helper | Separate helper with a broker-only pipe | The runtime controls the existing pipe |
| Keep destructive guardrails "in the broker" | Build them there first | They are in the plugin, and Full Control skips them |
| Replace live checks with a cache | Cache for lookups, live check at dispatch | A cache can be out of date at the moment of the click |
| Stream the observer's redacted frames | Scan around each capture | Buffered mask positions can be up to about a second old |
| Stream at 1–2 frames per second | At most 1 | Limit set by the Live API |
| Full-duplex voice in the first stage | Open microphone during actions, closed during playback | Repository rules, and the risk of spoken approval from speakers |
| Switch models automatically | Name every model on the consent card | Full Control is granted to one exact model |
| Gemini Live as Stage 2 | Optional last phase with a gate | Frame rate, privacy cost and new infrastructure |

## Sources

1. [OpenAI: Meet Skydive](https://openai.com/index/meet-skydive/)
2. [OpenAI: GPT-6.1 Terra system card, Skydive appendix](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive)
3. [VentureBeat: OpenAI unveils Skydive](https://venturebeat.com/orchestration/openai-unveils-skydive-a-persistent-audio-visual-agent-that-controls-your-entire-computer-by-voice-in-near-realtime)
4. [Google Cloud: Gemini 3.5 Flash-Lite](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-5-flash-lite)
5. [Gemini API: pricing](https://aistudio.google.com/docs/pricing)
6. [OpenAI: API pricing](https://developers.openai.com/api/docs/pricing)
7. [OpenAI: GPT-6.1 Terra model page](https://developers.openai.com/api/docs/models/gpt-6.1-terra)
8. [Gemini API: Live capabilities](https://aistudio.google.com/docs/live-api/capabilities)
9. [Gemini API: Live session management](https://aistudio.google.com/docs/live-api/session-management)
10. [Gemini API: Gemini 4 Live](https://aistudio.google.com/docs/models/gemini-4-live)
11. [Gemini API: computer use](https://aistudio.google.com/docs/computer-use)
12. [Gemini API: Live best practices](https://aistudio.google.com/docs/live-api/best-practices)

Prices and limits were checked on 15 December 2026. Confirm them before relying on them.
