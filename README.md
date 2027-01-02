# Unswitch

Unswitch is an experimental, open-source, local-first personal assistant. It runs on your computer with your choice of an offline model or a cloud provider. It can turn the notes, emails and calendar events you choose into a meeting brief. You decide what it can read and which actions need your approval.

[See a meeting demo](https://www.unswitch.com/?demo=meeting&utm_source=github&utm_medium=referral&utm_campaign=readme) · [Install](https://www.unswitch.com/?utm_source=github&utm_medium=referral&utm_campaign=readme#download) · [Get started](#quickstart) · [Watch demos](https://www.unswitch.com/) · [Security model](SECURITY.md)

[Want to skip the reading and just watch a quick overview video?](https://youtu.be/pwYyAr3p7kI)

> **Fictional example · 2 PM roadmap review**
>
> QA proposes moving the beta from March 2 to March 9. The audit is done. Launch is still planned for April 2.
>
> **Decision for today** · Can we agree on March 9? Who owns the launch checklist?

**Fictional concert example** · The screenshots follow one made-up concert, from ticket sales to an approval request.

Unswitch opens on **Start**. What needs your decision comes first, followed by the tiles you choose. Tabs across the top lead to Today, Calendar, Tasks, Projects and Inbox.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="packaging/readme/phone-start-dark.webp">
  <source media="(max-width: 600px)" srcset="packaging/readme/phone-start-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="packaging/readme/start-dark.webp">
  <img src="packaging/readme/start-light.webp" alt="The Start page shows two things waiting for a decision, then eight tiles: a morning brief, the next meeting beside a line of the day, two emails to answer, chats, tasks by day, files, a note and a scheduled task.">
</picture>

Ask a question in chat. If the answer is worth watching, choose **Keep on Start** to turn it into a tile.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="packaging/readme/phone-dark.webp">
  <source media="(max-width: 600px)" srcset="packaging/readme/phone-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="packaging/readme/desktop-dark.webp">
  <img src="packaging/readme/desktop-light.webp" alt="Unswitch chat compares eight weeks of concert ticket sales with last year in a line chart and estimates how many tickets a day would fill the venue.">
</picture>

In this example, Maya’s email arrives in **Inbox**, and the chairs are on the checklist in the Riverside note, which **Tasks** shows. Pair your phone through Tailscale to review the seating request before Unswitch sends it.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="packaging/readme/review-dark.webp">
  <source media="(max-width: 600px)" srcset="packaging/readme/review-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="packaging/readme/mobile-dark.webp">
  <img src="packaging/readme/mobile-light.webp" alt="Three phone screens: the inbox with Maya’s message about chairs, the concert tasks, and an email to Maya that waits for approval. You can send it, decline, or ask for changes.">
</picture>

Unswitch connects to Gmail, Outlook, Calendar, Drive, OneDrive, Slack, Notion, iCloud, Proton Mail, Yahoo Mail, and custom MCP servers. It remembers context across chats and supports local voice transcription.

## Key Capabilities & Privacy Principles

- **Local-first data.** Unswitch encrypts chats, transcripts, memories, built-in Notes, saved attachments, and the mail and events it keeps for the Inbox and Calendar pages. Obsidian and external files keep their existing formats. Use full-disk encryption (FileVault, LUKS or BitLocker) and protect exported backups. Cloud models and connected apps can receive conversation context and files according to your permissions.
- **Start, tabs and tiles.** Choose the tabs and tiles on your first page, or ask Unswitch to arrange them. To make your own tile, describe what it should show, pick a look such as a list, a chart or a set of figures, and decide how often it updates. Each update uses your model.
- **[Calendar, Inbox and Tasks](docs/connecting-apps.md#the-calendar-and-inbox-pages).** See your own calendars, mail and to-do note in one place. The app reads them itself, without a model. Reply, archive, move an event or tick a task there. What you can change depends on the account.
- **Today** prepares a morning briefing and tracks decisions, meetings and [background goals](docs/connecting-apps.md#today-and-background-goals). Choose sources and timing, review progress, and enable private alerts on your desktop.
- **Integrated notes:** Keep notes in Unswitch or connect your Obsidian vault, all without leaving the app. Allow your agent to update your to-do lists, notes and anything else that is relevant to you. Notion pages can be read and edited in chats through its connection.
- **Computer Use and Fast-Forward.** Demonstrate a task, review the captured context and edit the prompt before asking Unswitch to operate an app.
- **[Live Desktop](docs/memory-and-voice.md#live-desktop) (experimental, macOS and Windows).** This separate feature is off by default. When you start a session on your computer, Google Gemini receives microphone audio, images and text from the apps or windows you select. You can separately allow sending, deleting, paying or posting for that session. Unidentified controls stay manual. Review delegated requests in the tab that started Live. A native indicator stays visible even outside the browser. Press **Esc** to stop.
- **Cloud retention.** Unswitch requests Zero Data Retention routing and denies data collection for paid OpenRouter models. Optional live `:free` OpenRouter models are for testing only and do not guarantee Zero Data Retention. Connected services, including Composio and custom MCP servers, have their own policies. Check provider settings, logs and plan terms before sharing sensitive data.
- **Human-in-the-loop approvals:** Sending emails or messages, sharing files, deleting items, modifying host folders, and sending sensitive context default to **Ask first** with inspectable review cards. What you press yourself on Calendar, Inbox or Tasks happens at once. Built-in web search uses DuckDuckGo (with Wikipedia fallback).
- **Self explanatory:** Don't know how to do a thing? Ask Unswitch and let it guide you.
- **Personalized memory:** Unswitch learns with you and keeps important things in mind, with your authorization and control. Remember personal preferences, or memories per project. It associates entities and maps them. For example, where do you keep your shopping lists, todo items, which email account you use for what, which projects are you working on, etc.
- **Plugins, skills and connectors:** Want to receive a morning podcast with your agenda for the day and unread emails? This and many more capabilities are built in functionality that you can enable, both with local voice models or with high quality cloud models.
- **Your own skills:** When a chat did what you wanted, save it as a skill. You read and approve one short text, then start it from any message box with the Skills button or `/`, on the emails, event or tasks you selected, or by right-clicking files in Finder, File Explorer, Dolphin or GNOME Files. From other apps, use selected text, a part of the screen, a keyboard shortcut that you turn on yourself, `unswitch send`, or the share menu of an Android phone. A skill never skips an approval.
- **Offline voice, search, and chat models:** Whisper and tinyasr transcription, Kokoro-82M (`Apache-2.0`, GPL-free) and Supertonic 3 (`OpenRAIL-M`) speech playback, `multilingual-e5-small` semantic search, optional `Qwen3.5-4B` **Local privacy check**, and optional local offline chat models (`llama-server`) verify pinned SHA-256 checksums on download and run offline in network-denied sandboxes.
- **Encrypted secret vault.** The broker stores managed credentials in an AES-256-GCM vault. It uses macOS Keychain, Linux Secret Service, Windows DPAPI or a headless Linux master key. Hardware protection depends on the host.
- **OS-enforced sandboxing:** Code execution runs inside a Gondolin Linux VM, while local file workers, document renderers, web/mail relays, local LLMs (`llama-server`), and local ML workers run as sibling OS-sandboxed processes (macOS Seatbelt / Linux Bubblewrap).
- **Multilingual & extensible:** Ships in **English (`en`)**, **Português (Brasil) (`pt-BR`)**, **Български (`bg`)**, **Français (`fr`)**, **Deutsch (`de`)**, **Italiano (`it`)** and **Español (`es`)**, with zero-code Markdown **Skills**, code-backed **Plugins**, and custom HTTP/stdio **MCP servers**.

## Quickstart

### Install, Update, and Uninstall (Recommended)

Prebuilt installs and updates use public downloads. You don't need Git, the GitHub CLI, or a GitHub account. Copy the command for your platform from [Install](https://www.unswitch.com/#download) or run one of the blocks below from a trusted copy of the released version of this README.

The commands check the installer against its pinned SHA-256 digest before running it. The installer checks the release signature with its embedded public key, then verifies each archive. If a check fails, stop and retry from a trusted copy of these instructions.

<details>
<summary>macOS (Apple Silicon) and Linux (x64 and ARM64)</summary>

<!-- BEGIN verified install.sh -->
```sh
(
  set -eu
  tag=v0.1.35
  expected_sh=a347852b3ee08a8126e624e6a31c3a39ea7b1eb8bf4662cbd278fe88357a79df
  dir=$(mktemp -d)
  trap 'rm -f "$dir/install.sh"; rmdir "$dir"' EXIT
  curl --proto '=https' --proto-redir '=https' -fsSL -o "$dir/install.sh" "https://github.com/unswitch-agent/unswitch/releases/download/$tag/install.sh"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$dir/install.sh")
  else
    actual=$(shasum -a 256 "$dir/install.sh")
  fi
  [ "${actual%% *}" = "$expected_sh" ] || { echo "Installer verification failed." >&2; exit 1; }
  sh "$dir/install.sh" --version "$tag"
)
```
<!-- END verified install.sh -->

</details>

<details>
<summary>Windows (PowerShell, x64 and ARM64, WSL 2)</summary>

<!-- BEGIN verified install.ps1 -->
```powershell
& {
  $ErrorActionPreference = 'Stop'
  $tag = 'v0.1.35'
  $expectedPs1 = '978ce0d3ec3f82f11a2ec8d3e03c6048ac3bad8235a1da5cda70f1a93a38bc89'
  $file = Join-Path ([IO.Path]::GetTempPath()) ("unswitch-" + [guid]::NewGuid().ToString('N') + '.ps1')
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/unswitch-agent/unswitch/releases/download/$tag/install.ps1" -OutFile $file
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $actual = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($file))).Replace('-', '')
    } finally {
      $sha.Dispose()
    }
    if ($actual -ne $expectedPs1) { throw 'Installer verification failed.' }
    & $file -Version $tag
  } finally {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  }
}
```
<!-- END verified install.ps1 -->

</details>

Unswitch needs WSL 2 on Windows. If it is missing, installers from v0.1.34 on offer to install it. Windows then asks for administrator permission and usually has to restart. The installation continues when you sign in again.

Windows automatically refreshes the managed WSL guest from the signed release archive when needed. Use the verified Windows installer with `-FromSource -Version $tag` only if no prebuilt guest archive exists for your architecture. Source builds require a local toolchain.

Windows on ARM64, such as a PC with a Snapdragon processor, needs v0.1.29 or newer. Earlier releases have no prebuilt image for it, and their installer reports a missing `wsl-arm64` asset. Prebuilt files for Linux ARM64 also start with v0.1.29.

Pairing a phone from Windows needs a version newer than v0.1.32 and [Tailscale's Windows app](https://tailscale.com/download/windows), installed for the computer and signed in. You don't need Tailscale inside WSL. Up to v0.1.32, Unswitch says that Tailscale isn't installed even when it is.

When you reinstall while Unswitch is running, the installer restarts it in the background and verifies the new build and file worker. This also applies when the version number stays the same. A stopped app stays stopped. On macOS and Linux, `unswitch status` shows whether the running build matches the installed one.

On Linux and Windows, setup adds about 570 MB for local models when it finds a supported NVIDIA graphics card (GTX 16, RTX 20 or newer, driver 580 or newer). To skip it on Linux, set `UNSWITCH_SKIP_GPU=1` for the install command. On Windows, run `$env:UNSWITCH_SKIP_GPU = '1'` first.

You don't need Node.js to install Unswitch. On macOS and Linux, releases after v0.1.28 download the official build they pin (about 26 MB), check it and keep it in `~/.local/lib/unswitch/runtime/node`. They don't use or change a Node.js you already have, and updates replace theirs when a release pins another version. On Linux, setup needs `xz` to unpack it (`xz-utils` on Debian and Ubuntu).

To install directly from a local clone on your machine:
- **macOS & Linux** (prebuilt releases cover `darwin-arm64`, `linux-x64`, `linux-arm64`, and Windows `wsl-x64` and `wsl-arm64`; pass `--from-source` on `darwin-x64`): `sh ./install.sh --local-repo /path/to/unswitch`
- **Windows (PowerShell):** `.\install.ps1 -LocalRepo C:\path\to\unswitch`

The installed copy runs on the pinned Node.js too, also with `--from-source`.

**Everyday commands:**
- **Launch:** Click the **Unswitch** app icon (`/Applications/Unswitch.app` or `~/Applications/Unswitch.app` on macOS, App Launcher on Linux, Start Menu / Desktop on Windows) or run `unswitch`.
- **Update:** Run `unswitch update` (or re-run the install command). Both keep the current and the previous version and remove older ones.
- **Uninstall:** Run `unswitch uninstall` to remove the app, CLI, runtime, and macOS Privacy & Security permissions while keeping your chats and settings — or `unswitch uninstall --purge-data` to confirm deletion of the encrypted profile and its internal backups. System key slots, separate backups and external files remain. Files of your own in the installation folder, and other installations, stay too.

### Prepare for your first meeting

1. Open Unswitch on your computer. Save and confirm your recovery code. Follow the private pairing link if prompted.
2. Choose a model. A local model needs a download. A cloud provider receives the prompt and context you share and may charge for usage.
3. Paste your own agenda or notes into chat. No connected account is required. If you prefer to use a calendar, select the account and meeting and review the requested access.

Try asking, “Using only the material I provided, what decisions do we need to make? Separate suggestions from facts. Flag conflicts and leave unconfirmed names, owners and dates open.”

If you don't have material yet, explore the [fictional website demo](https://www.unswitch.com/?demo=meeting&utm_source=github&utm_medium=referral&utm_campaign=readme). It stays in the browser.

### Encryption and recovery

On first launch, **save and confirm your recovery code** in the host dialog. Keep it separate from your backups. This version can't open a profile from v0.1.3 or earlier: open it once with v0.1.22 first. Ordinary upgrades and reinstalls reuse the existing key. If the key store is locked, unlock it and restart. Never reset to address a missing key.

Stop Unswitch and run `unswitch storage backup NEW_DIRECTORY` to create a verified encrypted backup on another disk. **Export everything** produces a readable ZIP. See [backup, restore, headless setup and key recovery](docs/storage-recovery.md).

### Running from Source

This runs your clone without installing it, on your own Node.js. Requires **Node.js 22.24+ (22.x), 24.24+ (24.x) or 26.15+ (26.x)**, QEMU, **Bubblewrap (`bwrap`)**, FUSE 3 and gocryptfs on Linux (desktop setup also uses Python 3, libsecret and Zenity), and guest build tools (see [CONTRIBUTING.md](CONTRIBUTING.md#building-and-testing-the-agent-guest)):

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run build:guest
npm run build
npm start
```

- **Optional native builds from source:** Run `npm run build:local-llm` to enable local offline chat models (`llama-server`), then `npm run build:local-llm:cuda` on Linux with the CUDA 13.5 toolkit to also use an NVIDIA graphics card, and `npm run build:reviewer` to enable the optional **Local privacy check** (`Settings → Privacy and security`).
- **Pairing:** On startup, open the printed `http://localhost:8787/#k=…` link in your browser once to pair your browser session (see [SECURITY.md](SECURITY.md)).
- **Development mode:** `npm run dev` serves the UI on `http://127.0.0.1:5173` and the runtime on `http://127.0.0.1:8787`.
- **Checks & tests:** `npm run check`, `npm test`, and `npm run build`.
- **macOS App / `.pkg`:** Run `packaging/mac/build.sh` on Apple Silicon (see [packaging/mac/README.md](packaging/mac/README.md)).

## Models, Connections & Everyday Use

| Capability | How it works |
|---|---|
| **AI Models** | Connect **OpenRouter** (Zero Data Retention routing by default), **ChatGPT**, **Claude** (API key or local Claude Code CLI), **Google Gemini**, **Mistral** (Studio API key), **Azure AI Foundry** (GPT, Claude and DeepSeek deployments with an API key), **TrustedRouter** (API key, Zero Data Retention routes only), your own **OpenAI-compatible servers** (vLLM, llama.cpp, Ollama, LM Studio, or a gateway such as AgentGateway, on this or other computers), or **Local offline models** (`llama-server` with hardware fit guidance, on Apple Metal, an NVIDIA card with CUDA 13, or the processor). |
| **Connected Apps** | Search Connections by app, account or purpose. Connect Gmail, Outlook, Google Calendar/Docs/Sheets/Slides/Drive, OneDrive, Slack, Notion, [Google Meet, Microsoft Teams and Zoom](docs/connecting-apps.md#meetings-and-teams-chats) or **Other apps** through Composio. Connect **iCloud Mail/Calendar/Drive**, **Proton Mail Bridge** and **Yahoo Mail** directly from this computer. |
| **[Direct mail and calendars](docs/connecting-apps.md#direct-mail-and-calendars)** | Add multiple mailboxes under **IMAP / SMTP**. Gmail and Outlook settings fill in automatically. Under **CalDAV → Calendar provider**, choose Google Calendar, Outlook, iCloud, Fastmail, Yahoo, Nextcloud or another server. Unswitch fills in known calendar paths. Google sign-in depends on the build. Outlook needs a DavMail site. Other servers can use automatic discovery by hostname. |
| **[Mac Calendar](docs/connecting-apps.md#mac-calendar)** | On supported Macs, connect calendars already in Apple Calendar, including Google and Outlook. Confirm each calendar on the Mac. List events and create, edit or delete individual personal events. macOS manages sign-in. |
| **[Dropbox](docs/connecting-apps.md#dropbox)** | Sign in directly to find, read, save, move, copy, delete, restore and share files, including in shared and team folders. Sign-in depends on the build. |
| **[Messaging](docs/connecting-apps.md#messaging-on-this-computer)** | Chat with Unswitch through a dedicated Telegram bot. Choose when to approve reads of recent messages visible to your bot. |
| **[OpenBudget](plugins/openbudget/README.md)** | Read balances and bank transactions across US accounts. With Investor, review holdings, trades and dividends. |
| **Local Folders & Files** | Share specific host folders as **Read only**, **Ask me before each change** *(default)*, or **Allow changes without asking**. Unswitch also creates Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), PDF, and charts right inside chats (**Files** library). |
| **Calendar, Inbox & Tasks pages** | Choose which connected calendars and mailboxes to show. Search and open mail, reply with attachments, and turn a message into a task or an event. Events can repeat. **Tasks** shows the checkboxes of your to-do note. |
| **Notes & Scheduled Tasks** | Use built-in Markdown **Notes** or connect an Obsidian vault, and turn any workflow into a recurring **Scheduled task** (Computer Use always stays off in schedules; actions needing approval pause with **Needs approval**). |
| **Custom MCP (Advanced)** | Attach remote `https://`/loopback Streamable HTTP or offline guest stdio MCP servers under **Settings → Advanced → Custom MCP servers**. |
| **Remote Phone/Tablet Access** | Generate a 60-second **Tailscale HTTPS** pairing link and QR code (`https://<machine>.<tailnet>.ts.net:<port>`) under **Settings → Privacy and security** or the macOS menu bar (**Generate Pairing Link…**). On Windows, it uses Tailscale’s Windows app. Live Desktop, and signing in to Oura, OpenBudget and Telebee, require the browser on the host computer. |

See [docs/connecting-apps.md](docs/connecting-apps.md) for app permissions, [docs/memory-and-voice.md](docs/memory-and-voice.md) for memory & voice, and [SECURITY.md](SECURITY.md) for the full threat model.

## Repository Structure

```text
cli/            Cross-platform CLI wrapper (`unswitch`, `unswitch update`, `unswitch uninstall`)
skills/         65 zero-code Markdown skills (+ locales/)
plugins/        Code-backed plugins: podcast, standup, music, visuals, fastforward, browser, garmin, oura, openbudget,
                shop, slack-channel, telebee, telegram
shared/         Brand config, i18n, local model catalog, WAV encoder, shared types
server/         Hono runtime on loopback (127.0.0.1 and ::1, bound by the broker), Vault Broker,
                Gondolin VM guest, local-llm, voice, memory, disclosure, and egress workers
src/            React 19 + Vite + Tailwind v4 frontend
docs/           Architecture, app connections, memory/voice, and customization guides
packaging/      Installers & builders for macOS, Linux, Windows (WSL 2), Guest VM, and QEMU
scripts/        Developer utilities (`doctor`, `reset-data`, `check-locales`, `new-skill`)
tests/          Automated unit and UI test suite (`npm test`)
```

## Documentation

- [Release Notes](RELEASE_NOTES.md) — Highlights and changes by version
- [Privacy Policy](PRIVACY.md) — What stays on your computer, what each online service receives, and how to delete it
- [Security Policy & Model](SECURITY.md) — Privacy principles, process isolation, vault encryption, and reporting
- [Architecture Overview](docs/architecture.md) — Processes, trust boundaries, tool gate, and storage
- [Start, tabs and tiles](docs/canvas/start-and-tiles.md) — What each tile shows at each size, and how tiles are filled and updated
- [Connecting Apps & Custom MCP](docs/connecting-apps.md) — OAuth, direct connections, shared folders, and schedules
- [Memory, Voice Mode and Live Desktop](docs/memory-and-voice.md) — Local speech, memory and what the experimental screen-sharing mode sends to Google
- [Extending & Customizing](docs/extending.md) — Rebranding, languages, skills, plugins, and providers
- [Contributing](CONTRIBUTING.md) & [Code of Conduct](CODE_OF_CONDUCT.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)

## Acknowledgement

Unswitch would not be possible without amazing tools and services, such as:

- OpenRouter
- Composio.dev
- pi.dev
- Gondolin
- Whisper voice model
- tinyasr
- Qwen
- Kokoro
- Supertonic
- ElevenLabs
- Alpine Linux
- QEMU
- Bubblewrap
- llama.cpp
- ONNX runtime
- TugaPhone
- Windows WSL
- Vercel `agent-desktop`
- PDF.js
- Apache ECharts
- TipTap
- Tailscale

And many others. Read more in our [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).


## License

MIT License — Copyright (c) 2026 Mat Velloso. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
