# Release Notes

## Unreleased

- **Live Desktop safety.** Changing the saved Google key ends sharing. Only the starting tab receives private review cards. Unidentified controls stay manual even if you allow sending or deleting. If Pause or Stop cannot be confirmed, Unswitch stops renewing the session and warns you to press **Esc** if the indicator remains visible.

- **Live Desktop in Chrome** keeps verified tab references valid during background refreshes. Live shows the latest action or failure. When you stop, expand **Live Desktop activity** in chat to review the steps and see whether Gemini attempted a switch. Recent voice transcripts stay in the initiating tab.

- **Experimental Live Desktop on macOS and Windows** is a separate, opt-in way to use voice and screen sharing. Each session names the apps Google Gemini Live 1 can see and control. A native indicator stays visible outside the browser. Press **Esc** to stop. Only the initiating tab on your computer can keep the session running.
- **Live permissions** now let you choose whole apps or specific windows. Detected sends, deletions, payments and posts stop by default. You can allow them for one session. Earlier testers need to confirm Live access again in the plugin settings.
- **Voice handoff** stops ordinary listening and playback when you open Live setup. Live pauses after five minutes without detected speech. Choose **Resume** to continue.
- **Desktop isolation** keeps ordinary Computer Use permissions separate. Windows requires verified controls before typing and stops when control inspection fails.
- **Live model routing** is automatic. Optional delegation uses Google Gemini 4 Hydrogen. Sharing delegated answers with Gemini Live requires a separate choice. Both permissions start off and expire with the session. Ordinary chats keep their model without a desktop recommendation banner.
- **Key presses on Windows** work in a browser that also has Unswitch open, go to the field that was just filled, and support the bracket keys and Ctrl with an arrow key.

## v0.1.6

- **Faster Computer Use & broker commit gate** adds a broker-owned macOS input helper (`unswitch-input`) under its own offline, zero-write Seatbelt profile, up to 25-action single-window non-commit batches (`desktop_act_batch`) with live per-step verification, single-action redacted post-action screenshots, exact `CGWindowID` redaction disambiguation for multi-window apps, and a default-on broker commit gate that pauses before sending, deleting, paying, or publishing.
- **Session auto-approve for Computer Use** adds a click-only **Auto-approve `<app>` for this session** checkbox on Computer Use approval and commit-gate cards, scoped to that app and chat and cleared immediately on **Esc**, settings changes, or revocation.
- **Interruptible local Voice Mode** lets you speak while desktop actions are running to pause and say **Stop** (or localized **Parar** / **Спри**) or redirect the assistant mid-run, with a one-tap mute toggle and strict separation so barge-in audio can never approve cards.
- **Hosted Browser pointer gestures & layout bounds** adds `browser_pointer` coordinate and ref-drag interactions plus optional `includeLayout` viewport bounds on `browser_snapshot` for custom non-ARIA widgets, grids, and canvases.
- **Installer restart verification** restarts running Unswitch installs cleanly on macOS, Linux, and Windows during updates and verifies the new build and file worker before completing.

## v0.1.5

- **Workspace recovery on macOS** restores the original encrypted work disk if it becomes unmounted while Unswitch is running. Unswitch checks the disk identity before resuming and preserves active work.
- **Chat errors** now distinguish a local worker that could not start from a model request that failed. OpenRouter errors show more detail when available, including rate limits, access denials and interrupted replies.
- **Obsidian** stays connected when an unrelated shared folder loses access. Reconnect shows progress and reports whether Unswitch could read the vault. It also explains missing permission, timeouts and unavailable file isolation.
- **Streaming replies** reveal Markdown more smoothly, respect reduced motion and let you scroll back to read earlier text.
- **Uber** verifies your rider account in one sign-in window. If Uber declines access to rides, your account stays linked.
- **Website reading** now finishes processing buffered responses when an HTTPS connection closes cleanly.

## v0.1.4

- **Today** brings your morning briefing, upcoming meetings, requests and completed work together. Choose sources and hours in **Settings → Today**. Weekday checks start at 8 AM and repeat every two hours by default while your computer is awake and Unswitch is running.
- Assign a goal by voice, in chat or from **Today → New goal**. Follow progress, review drafts, give direction or pause work. A goal can send to one specified email address or update a specific note when your existing permissions allow it.
- Choose private desktop alerts on each supported browser. Paired devices share the same read, snooze and dismissal state. Today is available in English, Brazilian Portuguese and Bulgarian.
- **OpenBudget** adds optional, read-only access to balances and transactions across linked US bank and card accounts. Review its [setup and permissions](plugins/openbudget/README.md) before connecting.
- **Uber** adds an optional plugin for fare estimates, trip status and explicitly approved on-demand rides, with guided browser sign-in and clearer error recovery. Review its [setup and permissions](plugins/uber/README.md) before connecting.
- **Visuals & structured response cards (`@unswitch/cards`)** expands the Visuals plugin with change summaries, recommendations, interactive decision forms, editable drafts, progress trackers, cited findings, clause reviews, radial gauges and comparison bars—plus upgraded thinking and tool-activity chrome across chat, voice and Markdown/PDF exports.
- **Encrypted local storage** protects local app state at rest and reconciles runtime storage safely across restarts, including improved Windows DPAPI reliability.
- **Connections & privacy hardening** finds existing Composio accounts before starting sign-in, lets you refresh or pick healthy accounts, and extracts published event metadata from JavaScript-only event pages.
- **Read permissions** now offer one visit, an exact page or the displayed domain for ordinary website reads in private chats. Read filters that may include private data get their own revocable permission for the verified destination. Saved OpenBudget reads cover routine pagination and date ranges.

## v0.1.3

- Choose **Български** in Setup or **Settings → Appearance → Language**. Bulgarian covers the interface, approval messages, all 60 built-in skills and all eight plugin listings. Thanks to the contributor of [PR #33](https://github.com/unswitch-agent/unswitch/pull/33).
- Use **Да** or **Не** to answer a Bulgarian voice approval. Local playback uses an installed Bulgarian device voice when available. Otherwise the words stay on screen. Standard local podcasts still support English and Brazilian Portuguese.
- Search skills and group custom categories in Cyrillic. Computer Use and memory checks now recognize common Bulgarian action and permission phrases.
- Additional languages load on demand. Messages can use language-specific plural forms and shared setting labels. Plugin manifests discover translations automatically.
- Contributors can [add a language](docs/extending.md#2-adding-a-new-language-locale) and run `npm run test:locales` without building the guest VM.

## v0.1.2

- Install and update prebuilt releases without Git, the GitHub CLI, or a GitHub account. Unswitch verifies the release signature and the downloaded files locally.
- Upgrading from v0.1.1? Run the [new installer](https://www.unswitch.com/#start) once. You can then use `unswitch update` without signing in to GitHub.

## v0.1.1

### Highlights

- **Hosted Browser plugin (disposable VM Chromium):** Opt-in, supervised web browsing inside a read-only Gondolin Linux VM with live view, user takeover, encrypted cookies/logins, and Web Policy enforcement.
- **Built-in offline Email & Drive Attachment Reader + OCR:** Inspect PDF, Office (`.docx`, `.xlsx`, `.pptx`), plain text, and image attachments (with offline English & Portuguese OCR) directly without saving copies to Files.
- **Standup Comedy & Music Generator plugins + Shared ElevenLabs Key:** Two new ElevenLabs-powered audio plugins that automatically reuse the single ElevenLabs API key configured in **Settings → Voice**.
- **Smarter public URL reading (`web_fetch` first):** Public articles, blog posts, documentation, and papers are read directly via built-in **Website reading** (`web_fetch`); Hosted Browser is reserved strictly for interactive browsing, JS-only web apps, or sites needing user assistance/sign-in.
- **Security, recovery, and release-verification hardening:** Tighter sandbox checks, folder/vault reconciliation, transcript privacy, restore boundaries, schedule recovery, and attested installer/release checks.

---

### New Features

#### Hosted Browser Plugin (`Skills & Plugins → Hosted Browser`)
- **Isolated, disposable Chromium VM:** Runs headless Chromium with its own Linux sandbox inside a hardware-accelerated Gondolin Linux VM (`HVF` on Apple Silicon Mac or `/dev/kvm` on Linux/WSL 2; max 1 active VM globally). Enabling the plugin automatically downloads cryptographically verified Alpine/Chromium packages in the broker and assembles the Browser VM image inside an offline OS sandbox—no terminal commands required.
- **Live supervised viewport & takeover control:** Streams a live view on desktop and mobile with **Take control** / **Hand back**, presence pause, **Show Hosted Browser** multi-window handoff, **Reconnect**, and immediate **Stop**.
- **Granular browser permissions & encrypted vault state (`Settings → Browser`):**
  - Manage exact site access, third-party site resource loading, AI typing permissions, and per-session approvals (**Allow actions for this session** and **Allow site resources for session**).
  - Automatically encrypts and reuses cookies in the OS vault across chats for approved sites, with one-click per-site or global **Clear cookies**.
  - Stores encrypted **Saved logins** that can be filled only by the user during **Take control** (the assistant never sees passwords and `browser_type` refuses password fields).
  - Supports reviewed chat file uploads (up to 10 files / 12 MiB per batch); downloads and WebSockets remain disabled.
- **Policy & schedule guardrails:** Enforces **Web Policies** and installed connector web protections on every navigation and subresource request, and stays unconditionally locked off in scheduled tasks.
- **`web_fetch`-first web routing:** System prompts, tool descriptions, plugin instructions, and the built-in Unswitch guide explicitly route public URL/article/paper reading through built-in `web_fetch` first, reserving Hosted Browser strictly for interactive browsing, JS-only apps, or user-assisted sign-in/2FA/CAPTCHA flows.

#### Built-in Offline Attachment Reader & OCR
- **Read without saving:** Analyze up to 10 listed attachments per account (up to 20 MiB each) from Gmail, Outlook, Google Drive, iCloud Mail, Proton Mail, and Yahoo Mail without saving copies into **Files**.
- **Broad offline extraction + OCR:** Runs inside the offline confined document worker to extract text from PDFs, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), plain text, and JPEG/PNG images, plus offline English and Portuguese OCR (`tesseract.js-core`) for scanned PDFs (up to 4 scanned pages per call) and images.
- **Direct mail & per-account Temporary downloads policy:** Direct mail connections (**iCloud Mail**, **Proton Mail**, **Yahoo Mail**) read attachments locally without Composio. For verified hosted Gmail, Outlook, and Google Drive accounts, **Connections → `<App>` → Details → Temporary downloads** lets you choose **Ask first**, **Allow**, or **Block** with clear 24-hour Composio R2 staging disclosure and exact message/file binding.

#### Standup Comedy & Music Generator Plugins (Shared ElevenLabs Key)
- **Standup Comedy (`Skills & Plugins → Standup Comedy`):** Turns pasted text, public URLs (via `web_fetch`), attached files, shared folders, or connected app updates into a performed standup comedy set recorded with ElevenLabs Text-to-Dialogue (`eleven_v4`) expressive audio tags, optional comedian voice selection, outbound sensitive-data review, and playable/downloadable MP3 output with an expandable transcript.
- **Music Generator (`Skills & Plugins → Music Generator`):** Composes original vocal songs (structured lyrics with strict anti-imitation copyright guardrails) or instrumental tracks using ElevenLabs Music (`music_v2_5`, requires a paid ElevenLabs plan), with single-retry `bad_prompt` recovery, outbound sensitive-data review, and playable/downloadable MP3 output displaying style and lyrics.
- **Single shared ElevenLabs API key:** Configure your ElevenLabs API key once in **Settings → Voice** (or in any audio plugin's **Details**) and automatically reuse it across **Voice Mode**, **Podcast**, **Standup Comedy**, and **Music Generator**—with unified status sync and atomic sensitive-data trust clearing when the key is changed or removed.
- **Scheduled tasks & bilingual UI:** Both plugins are opt-in in **Skills & Plugins**, default off in **Connections → Scheduled task access → Tools**, and ship with full English (`en`) and Brazilian Portuguese (`pt-BR`) localization and updated Unswitch guide documentation.

---

### Security, Reliability & Developer Improvements

- **Runtime permissions & recovery hardening:** Strengthened sandbox evidence verification, host-folder reconciliation against surviving vault credentials, permission commit rollback, and scheduled-task recovery after interruptions or restarts.
- **Transcript privacy & safe backup restore:** Keeps full private payloads available for live review while persisting only receipts, and enforces strict restore boundaries so unmapped memories/chats are rejected and imported scheduled tasks/web grants never auto-activate.
- **Release integrity & installer verification:** Added signed installer provenance checks (`gh attestation verify`), release archive & WSL qualification checks, synchronized installer helpers, and an enforced frontend initial-bundle gzip budget (`350 KB`).
- **Process & CI reliability:** Fixed stdio guest stdout draining and `BrokerChildHandle` shutdown handling, and hardened macOS, Linux, and Windows CI/CodeQL workflows.

---

## v0.1.0

Initial open-source release of Unswitch.
