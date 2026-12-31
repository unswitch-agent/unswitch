# Architecture Overview

Unswitch is structured as a **local runtime + browser UI** harness with strict separation between core orchestration, declarative skills, code-backed plugins, and external app connectors.

## Processes and trust boundaries

A previously paired, trusted browser UI verifies a fresh listener proof and sends a per-request signed challenge header (`v2` HMAC over challenge, origin, method, target and body digest). It uses same-origin HTTP for commands and server-sent events for streamed replies. In production the broker opens the loopback ports, serves the built UI and forwards API requests to the network-isolated runtime over a private Unix socket. In development the runtime inherits the loopback sockets and Vite serves the UI. The vault broker starts that service and owns the provider credentials, file workers and desktop adapters.

The local runtime owns the run’s policy, chat history and consent decisions. The broker launches separate Gondolin Linux VMs per role: one VM for the Pi agent loop and a separate VM for `run_code` generated programs (using distinct unprivileged UIDs inside the read-only guest image containing the shell, Node, Python and C compiler). Private files in `/work` persist across `run_code` calls in the same turn.

```mermaid
flowchart LR
    subgraph PiVM["Gondolin Linux guest · Pi role"]
        Pi["Pi agent loop"]
    end
    subgraph CodeVM["Gondolin Linux guest · code role"]
        Code["Shell, Python, Node and native code"]
        Scratch[("/work · executable tmpfs")]
        Code <--> Scratch
    end
    Pi <-->|Tool and generation frames| GD["OS-confined Gondolin host and QEMU"]
    Code <-->|HTTP hook and sandboxfs| GD
    GD <-->|Run-bound pipe| Policy["RunSession · policy and consent"]
    UI["Paired UI, voice and scheduler"] <--> Policy
    Policy --- Grants[("Chat, policy and grants")]
    Broker --> Web["One approved socket · isolated HTTP worker"]
    Broker --> Reviewer["Offline Qwen3.5-4B reviewer"]
    Stdio["Custom stdio connector · separate offline guest"] <--> Broker
    Policy <--> Broker["Vault broker"]
    Broker --- Vault[("Managed credentials")]
    Claude["Confined official Claude CLI"] <--> Gateway["Claude HTTPS and run-tool gateway"]
    Gateway <--> Broker
    Broker <--> Adapters["Provider, connector, desktop and file adapters"]
```

Gondolin owns the VM devices, synthetic DNS, HTTP interception and guest filesystem protocol. Each external HTTP operation ends at an Unswitch hook. The hook returns the response from the run’s reviewed web adapter. Shared files are object-provider operations under `/shared/<grant-id>`. On write, the proxy reviews the destination and final bytes and rechecks the grant and file identity before the host file worker commits. No host directory is mounted into the guest. The Claude subscription adapter stays outside the VM and submits tool proposals to the same run policy. [Security architecture](../SECURITY.md#security-architecture)

The Gondolin host has no direct IP access. Trusted host adapters perform approved requests. Both file and HTTP operations are rechecked before publication or dispatch. With an API key, Pi runs in the VM. With a subscription, the host Claude CLI reads only allowlisted runtime and private turn files. Its external traffic uses the broker TLS gateway, limited to the configured official Anthropic HTTPS hosts and the exact tool bridge for that turn. Release acceptance covers live CLI sign-in and restarting a conversation with explicitly reconstructed history.

### Outbound requests and second consent

The runtime can accept paired browser traffic and exchange messages with the broker. macOS denies new outbound connections and Linux gives the runtime a private network namespace. Startup verifies that isolation before it answers requests. Generated programs can compile, run subprocesses and write files in the guest. A custom stdio connector receives its own offline guest without shared folders, managed credentials or package downloads.

For a web search, page read or HTTP request, the broker freezes the destination, method, headers and body. It applies the user's rules before DNS, pins a validated public address, or the next validated one when the first doesn't answer, and rechecks the rules before sending. The HTTP worker receives a connected socket and has no independent network access. Redirects require a fresh request. The search card includes both the search engine and the Wikipedia fallback. Model generation and credentialed connector calls have typed provider and account checks. Cloud model generation includes conversation data supplied to the selected provider.

Assistant-authored schedules retain server-owned evidence for identifiers copied into the task. Each run restores the evidence before contacting a model or connector. Memory extraction and dictation use the same live chat evidence and model selection. Cloud speech accepts sentences from a specific assistant reply after a local privacy decision. The app’s own set phrases, such as a plain approval question, can use cloud speech once it is allowed for chats. A question that names a person, place or time uses a local voice.

A pinned Qwen3.5-4B Q4_K_M model (macOS and Linux hosts, and the Linux runtime on Windows; where the local classifier is not installed, structural secret pre-checks apply and each request needs manual review) compares the outgoing request with the user's intent, recorded private sources and bounded recent private results. The same reviewer assesses connector disclosure cards and newly assembled private input for the selected cloud model, including private tool results (from Composio, MCP, direct connectors, local files, notes and `run_code`) from either assistant engine. The model-input card identifies the destination provider and model, lists the included sources/tool, and shows the full outgoing content. Each connected app, built-in `web_search` and `web_fetch` (broker-authoritative in the vault), the selected chat model, Other Composio apps, custom MCP servers, Podcast ElevenLabs, and Voice ElevenLabs playback expose a standardized **Sensitive data check** setting (**Ask first** by default, or **Always trust**). Setting **Always trust** skips all sensitive-data checks for that destination while keeping all non-disclosure permissions intact. Under **Ask first**, structural secret formats (PEM keys, known API keys, JWTs, auth headers), chat-template control tokens, opaque/oversized bounds, and the local `Qwen3.5-4B` semantic model guard outgoing requests (with zero hardcoded prose word lists), and every sensitivity review card offers an explicit on-screen click (never voice) to **Always trust** that destination. Under **Connections → Chat model permissions**, four clear rules apply to whichever chat model provider you choose — **Saved memory & instructions**, **Connected apps & MCP tools**, **Local files & notes** (**Always allow** or **Ask first**), and **Sensitive data check** (**Ask first** or **Always trust**), with one-click reset; revoking any rule in Connections takes effect immediately on the next call. For built-in web requests the paired browser signs the digest of the complete request on the card, and the broker verifies it against the browser session; in production the broker serves the page code, so the runtime can’t replace it. A compromised runtime can still falsify application data, change future prompts or misuse the access an existing grant permits. The trusted run controller enforces model-input and account reviews. Voice approves only the displayed call and schedules stop when review is required. Users can install the optional 2.74 GB model under **Settings → Privacy and security → Local privacy check**, and can separately download pinned GGUF chat models for completely offline execution via the broker-sandboxed `server/local-llm/` (`llama-server`) runner.

The broker owns reusable web grants and policy decisions in the encrypted vault. Rules and saved allowances are managed directly under Connections or Settings → Privacy, and removing an allowance takes effect immediately at dispatch. The broker, installed UI, operating system and approved host adapters remain trusted. The risk rating is a heuristic and a person can approve a sensitive disclosure.

Sensitive connector changes use explicit effect and destination permissions for the current account activation. Calendar publication and guest editing have separate effects. Cards, Connections and both assistant engines use the same grants. Revoking a grant invalidates pending dispatch. The permission to change a resource is independent of permission to disclose private inputs.

### Permission changes and recovery

The runtime owns chat and connector choices. The broker owns credentials, paired devices, web permissions and host access. Both use the same synchronous commit rule. A permission increase takes effect after the owning store saves it. If a mixed edit fails, the owner keeps the restrictions active in memory and reports the failed save. A retry writes the effective state. The broker records credential and device removals before replacing its encrypted vault so it can finish interrupted removals on restart. [Permission commit](../server/security/permission-change.ts) · [Vault removal](../server/store/credentials.ts)

Account discovery updates provider health independently of the user's enabled switch. At startup, a fresh permission file causes surviving accounts to be held for explicit recovery. Pending reads, approvals and cloud recordings check that the same account or plugin enrollment still owns the action at dispatch. Replacing one account expires work bound to it while preserving the other accounts' chat grants. [Connector permissions](../server/connectors/connection-permissions.ts) · [Account read policy](../server/connectors/read-policy.ts)

### Host integration and cutover

| Host | Where Gondolin runs | Host-specific work |
| --- | --- | --- |
| macOS | Seatbelt-confined Gondolin daemon and signed Apple Silicon QEMU with HVF | The app bundles the executable, libraries, firmware and guest image. The broker supplies its private scratch and socket directory. |
| Linux | Gondolin daemon and QEMU under bubblewrap with private namespaces | Use a verified host build and exercise the file worker, private sockets and VM under the production profile. |
| Windows | Vault Broker, Bubblewrap runtime sandbox, and Gondolin QEMU VM inside the managed `Unswitch` WSL 2 distribution | `install.ps1` imports the managed `Unswitch` WSL 2 runtime image (`packaging/windows/wsl-runtime.Dockerfile`) with automatic drive mounts and WSL interop disabled. To share a Windows folder, the tray launcher checks it on the Windows side and, as the distribution's root, attaches only that folder below `/windows/<drive>/` (`server/broker/windows-folders.ts`, `packaging/windows/launcher/WindowsFolders.cs`). It is identified by its NTFS file ID and volume serial, and detached when sharing ends. The Windows tray launcher (`packaging/windows/launcher/*.cs`) holds the DPAPI master key and speaks HMAC-SHA256 JSON-RPC over inherited stdio pipes (`server/broker/win-host-bridge.ts`) for host dialogs, UI Automation (`agent-desktop.exe`), hotkey-armed observation, and hardware `Esc` abort. It also runs Tailscale’s Windows app for pairing and has it pass phones on to the broker’s HTTPS port in WSL (`packaging/windows/launcher/Tailscale.cs`). |

1. Build the shared guest from the locked revision and verify the image manifest at startup. Use the same SDK, network policy callback and filesystem provider across hosts.
2. Exercise both engine paths through the broker. Require real compilation, native extensions, npm and pip installs, connector precedence, denied close, revocation, cancellation and teardown with disposable fixtures.
3. Verify production launches on macOS (Seatbelt), Linux (Bubblewrap), and Windows (managed `Unswitch` WSL 2 runtime with Bubblewrap + authenticated `WinHostBridge`) that serve the UI, reach the broker over a private pipe, and fail a protected vault read.
4. Gate release on the full suite, installers, production launches and live desktop and voice reviews on each supported host. The common guest removes the need for FSKit, WinFsp and host FUSE drivers for agent-generated code.

## Turn Lifecycle

1. **User message arrives** at `POST /api/chats/:id/messages` (from typing or local voice STT).
2. **`RunSession` starts** (`server/engine/session.ts`):
   - Builds the system prompt (`server/engine/prompt.ts`) combining persona dials, active locale instruction, project instructions, recalled memory notes, active declarative **skills**, and active **plugin** instructions.
   - Resolves the active toolset (`server/tools/resolve.ts`): core artifact, memory, notes, schedule, tile and chat-search tools, local file tools (if folders are shared), Composio tools (if signed in), enabled **plugin** tools, and enabled **Custom MCP** tools. When the person spoke the message, the turn also gets the `screen` tool (`server/screen/`), which uses the controls on Unswitch's own pages in the open window. Scheduled tasks and delegated Live tasks can't use it.
   - Adds what is open on the page when the message was written on one (`server/pages/context.ts`), marked as someone else's words.
3. **Model executes** via either the Pi agent loop (`server/engine/pi-runner.ts`) or the local Claude Code subprocess bridge (`server/engine/claude-code/`).
4. **Each ordinary chat tool call enters `RunSession.gate()`**
   - Emits an `ActivityPart` over SSE so the user sees live progress.
   - Evaluates access rules (`off`, `read`, `ask`, `write` + lasting rules).
   - If approval is required, pauses the promise and emits an `ApprovalPart` card. Execution resumes only after the user explicitly calls `POST /api/chats/:id/decisions`.
5. **Post-turn memory review** (`server/memory/notetaker.ts`):
   - When memory is enabled and not paused for the chat, a lightweight background pass inspects the completed exchange and proposes/records grounded facts (all validated through `server/memory/guard.ts`).

The runtime keeps a scoped authorization alive while a connector or model operation is running. The broker asks the runtime for a fresh decision after connection or credential preparation. For HTTP requests it does so before giving the request to the isolated HTTP worker. Each reply applies to one pending send on the owning private channel. Cancellation, loss of that channel and an expired scope stop pending delivery. The runtime remains trusted to decide which operations have consent. Data already sent to a provider cannot be recalled.

### Pages without a turn

Calendar, Inbox and Tasks fill themselves (`server/pages/`), without a model. The broker allows only the reads in `server/broker/page-reads.ts`, for accounts the person chose to show there. A signed press on a page permits one exact change (`server/broker/page-changes.ts`) and saves no grant. Opening an event reads the rest of it at that moment, and that answer isn't saved. Tasks are the lines with a checkbox in the to-do note.

Saved tiles (`server/tiles/`) are different. The assistant fills them in an ordinary turn, once from the chat where they were made and then when the person asks or on the tile's schedule. `@unswitch/cards` defines what each kind of tile holds and shows. Unswitch decides where the content comes from.

### Experimental Live Desktop

On macOS and Windows, the initiating tab uses a signed local start and renews a short broker lease. [LiveDesktopController](../server/desktop/live-stream.ts) coordinates the native indicator, selected-app capture, microphone, pauses for delegated reviews and tool calls. The [broker](../server/broker/gemini-live.ts) owns the Gemini Live 1 connection. Live audio, transcripts and controls belong to the initiating tab. Provider traffic cannot renew its lease.

On macOS the signed helper takes the pictures, checks the control under a click and shows the indicator. On Windows the tray launcher does the same work ([LiveWindowCapture.cs](../packaging/windows/launcher/LiveWindowCapture.cs)) and the broker reaches it over the signed [host bridge](../server/broker/win-host-bridge.ts). Linux has no such component, so Live is unavailable there.

A dedicated desktop session manager and a chat reservation isolate Live from ordinary runs. The signed grant binds the session ID, apps and optional window IDs. The broker enforces these choices. Continuous traffic cannot prevent a pause after five minutes without detected speech. Optional Gemini Helium delegation runs a separate task through `RunSession` and its normal tool gate. The task is untrusted model output and is excluded from automatic memory extraction. See the [Live Desktop security model](../SECURITY.md#experimental-live-desktop).

The broker checks the browser lease and the vault credential independently. Changing the saved Google key ends even a paused session. The tab suspends renewal while Stop, Pause or Resume is pending. If a control times out, the tab tries to stop the session and lets its lease expire. No grant covers sensitive actions in Live. Detected sends, deletions, payments and posts, and controls that Live can't identify, are left for the person to complete.

For a delegated review, `RunSession` holds the original card for decision checks. After the broker confirms that media is paused, the [Live approval handler](../server/desktop/live-approvals.ts) sends the card directly to the original owner's event stream. Shared chat state carries only a `live-review` receipt. The initiating tab matches that receipt to the private card in memory. A decision, the end of the review hold or loss of the owner clears the private display.

## Token & Sign-In Renewal (`server/engine/renewal.ts`)

ChatGPT, OpenRouter, Claude Code and Composio use a sign-in and share one renewal policy:
- Expired tokens are refreshed automatically before use and in the background when the app opens. Claude Code renews its own sign-in in the CLI; Unswitch only checks its status and reports when it has expired.
- Transient network failures retry once after 2 seconds and surface as connectivity errors instead of falsely logging the user out.
- Only an explicit rejection from the provider marks a sign-in as expired.

The broker renews Dropbox, Google Calendar and Microsoft mail sign-ins itself ([token-renewal.ts](../server/broker/token-renewal.ts)). It asks the person to reconnect only when the provider ended the sign-in, or when the app key or permissions changed. After any other failure it keeps the saved sign-in and says the provider could not be reached.

## Build Output (`scripts/build-output.ts`)

`npm run build` writes the web app to `dist/`, a compressed copy beside each script and style, and the server's TypeScript as JavaScript in `dist/server/`. [boot.mjs](../server/boot.mjs) uses the compiled server only while the hash of every source file matches the one that was compiled. After an edit or a pull without a new build, `tsx` compiles the server at the start. The compiled files are never served, and sandboxed processes can't change them.

## Data Storage (`server/store/`)

The broker holds an exclusive profile lock. The [storage registry](../server/store/profile-files.ts) selects owned data by name. A stable store ID and independent device and recovery slots live under `broker-private/storage-v2`. [The first start](../server/store/profile-setup.ts) needs a folder without data. It writes an empty encrypted store, verifies it and publishes an authenticated activation record, and an interrupted start continues where it stopped. A directory at `state.json` makes releases without encryption fail instead of starting an empty profile. A profile from v0.1.3 or earlier is refused and left as it is, because v0.1.22 is the last release that converts it. See [recovery procedures](storage-recovery.md) and [release criteria](local-data-encryption-plan.md).

The broker retains the root, vault and broker keys. It delivers only an application subkey through an inherited pipe to the confined runtime. State and restrictive checkpoints are encrypted before synchronous publication. An offline restore creates fresh authority and holds schedules for review.
- `state.enc` — The list of chats with the name of each chat's file, artifacts metadata, memory notes, projects, display metadata and per-folder review choices for shared folders, Composio app rules, custom MCP configs (without secrets), tiles, the Start layout, Calendar events, which accounts the pages show, the to-do note choice, and settings.
- `chats/` — One encrypted file for each chat, with its messages, transcript and evidence. A save writes the chats that changed to new files, then `state.enc`, and only then removes the files it replaced. `state.enc` therefore always names a complete set. See [chat-logs.ts](../server/store/chat-logs.ts). A profile in this format has a `broker-private/storage-v3` folder, and installers refuse to put back a release that can't read it.
- `broker-private/permissions.json` — The encrypted, authoritative, vault-HMAC-authenticated and machine-bound store of host grants (shared-folder paths/modes/identities, Computer Use, iCloud Drive, Fast-Forward observer capabilities, and blocked apps). Only the broker reads or writes this file.
- `broker-private/vault.enc` holds model API keys, OAuth tokens, plugin secrets, browser sessions and custom MCP credentials, including private endpoint paths and queries. The Vault Broker encrypts these with a dedicated subkey of the profile root. Only the broker opens the folder. UI bootstrap responses and JSON exports exclude the vault. Top-level files in `DATA_DIR` are never auto-adopted into `broker-private/`.
- `chat-files/` & `audio/` — Independently authenticated chunks for uploaded attachments, generated Office/PDF documents, and generated podcast recordings (`.wav` / `.mp3`). Deleting a project permanently deletes all files belonging to that project (including files from previously deleted chats). Deleting an individual chat does **not** delete its files — they stay in the Files library until the user manually deletes them, deletes the project, or resets local data.
- `docks/` — The encrypted panels of Canvas docks.
- `notes/` stores encrypted Markdown and a sealed directory tree. External vaults retain normal Markdown, names and permissions.
- `context-archive/` holds encrypted tool output and catalogs. Archive search uses RAM.
- `broker-private/child-volumes/` holds encrypted backing files for tools that require writable filesystem paths.
- `skills/` — User-supplied custom skills (`<id>/SKILL.md`).
- `models/` — Downloaded checksum-verified voice and embedding models.
- `memory-index/` — Encrypted caches that can be rebuilt: search vectors, extracted document text, and what Inbox keeps of each account's mail: its lists, and up to 100 messages to a file with an index of their words. Not part of a backup or export.

Model review uses the application context prepared for dispatch. Pi reviews the normalized transcript, system prompt and tool definitions. Claude starts a fresh non-persistent CLI turn with explicit bounded conversation history, tool descriptions and the system prompt. Updates to its tool catalog and private tool responses receive their own checks. The broker owns built-in web policy and returns its committed revision to the runtime after signed changes.
