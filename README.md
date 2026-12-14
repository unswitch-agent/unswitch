# Unswitch

An open-source, minimalistic, local-first experimental personal assistant designed to run on your own computer, be easy to install and use out of the box. Unswitch believes that privacy and security should be built into the tool, easy to manage and open source so it is verifiable.

Unswitch connects to your choice of local offline models or cloud AI providers, integrates with everyday apps (Gmail, Outlook, Calendar, Drive, OneDrive, Slack, Notion, iCloud, Proton Mail, Yahoo Mail, and custom MCP servers), remembers context across chats, supports live local voice, and asks before taking external or destructive actions. It also allows you to easily pair your phone and other devices using Tailscale, a secure vpn solution.

Learn more and see demos at www.unswitch.com

## Key Capabilities & Privacy Principles

- **Local-first data.** Chats, transcripts, memories, notes and files live in your local data folder. They can contain plaintext. Use full-disk encryption (FileVault, LUKS or BitLocker) and protect exported backups. Cloud models and connected apps can receive conversation context and files according to your permissions.
- **Today** prepares a morning briefing and tracks decisions, meetings and [background goals](docs/connecting-apps.md#today-and-background-goals). Choose sources and timing, review progress, and enable private alerts on your desktop.
- **Integrated notes:** Connect your Obsidian, Notion or let Unswitch manage your notes directly, all without leaving the app. Allow your agent to update your to-do lists, notes and anything else that is relevant to you.
- **Computer use with "fast-forward":** Sometimes it is easier to show than tell. Computer use with fast-forward allows you to demonstrate on screen what task you are trying to complete, and let Unswitch take it from there, using your LLM model of choice (results vary by model).
- **Cloud retention.** Unswitch requests Zero Data Retention routing and denies data collection for OpenRouter models. Connected services, including Composio and custom MCP servers, have their own policies. Check provider settings, logs and plan terms before sharing sensitive data.
- **Human-in-the-loop approvals:** Sending emails or messages, sharing files, deleting items, modifying host folders, and sending sensitive context default to **Ask first** with inspectable review cards. Built-in web search uses DuckDuckGo (with Wikipedia fallback).
- **Self explanatory:** Don't know how to do a thing? Ask Unswitch and let it guide you.
- **Personalized memory:** Unswitch learns with you and keeps important things in mind, with your authorization and control. Remember personal preferences, or memories per project. It associates entities and maps them. For example, where do you keep your shopping lists, todo items, which email account you use for what, which projects are you working on, etc.
- **Plugins, skills and connectors:** Want to receive a morning podcast with your agenda for the day and unread emails? This and many more capabilities are built in functionality that you can enable, both with local voice models or with high quality cloud models.
- **Offline voice, search, and chat models:** Whisper transcription, Kokoro-82M speech playback (`Apache-2.0`, GPL-free), `multilingual-e5-small` semantic search, optional `Qwen3.5-4B` **Local privacy check**, and optional local offline chat models (`llama-server`) verify pinned SHA-256 checksums on download and run offline in network-denied sandboxes.
- **Encrypted secret vault.** The broker stores managed credentials in an AES-256-GCM vault. It uses macOS Keychain, Linux Secret Service, Windows DPAPI or a headless Linux master key. Hardware protection depends on the host.
- **OS-enforced sandboxing:** Code execution runs inside a Gondolin Linux VM, while local file workers, document renderers, web/mail relays, local LLMs (`llama-server`), and local ML workers run as sibling OS-sandboxed processes (macOS Seatbelt / Linux Bubblewrap).
- **Multilingual & extensible:** Ships in **English (`en`)**, **Português (Brasil) (`pt-BR`)** and **Български (`bg`)**, with zero-code Markdown **Skills**, code-backed **Plugins**, and custom HTTP/stdio **MCP servers**.

## Quickstart

### Install, Update, and Uninstall (Recommended)

Prebuilt installs and updates use public downloads. You don't need Git, the GitHub CLI, or a GitHub account. Copy the command for your platform from [Get started](https://www.unswitch.com/#start) or run one of the blocks below from a trusted copy of the released version of this README.

The commands check the installer against its pinned SHA-256 digest before running it. The installer checks the release signature with its embedded public key, then verifies each archive. If a check fails, stop and retry from a trusted copy of these instructions.

<details>
<summary>macOS (Apple Silicon) and Linux (x64)</summary>

<!-- BEGIN verified install.sh -->
```sh
(
  set -eu
  tag=v0.1.4
  expected_sh=41ab2e60e79bcc8ac64d43c83d37eb61e00e530356b9f90ae7dd90fb18dbf9ba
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
<summary>Windows (PowerShell, x64, WSL 2)</summary>

<!-- BEGIN verified install.ps1 -->
```powershell
& {
  $ErrorActionPreference = 'Stop'
  $tag = 'v0.1.4'
  $expectedPs1 = 'e6a5baabee3c0273c9dd92fe40f9aeabb4c83cb8a7cb557c3e938409a59aa3fc'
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

If you're upgrading from v0.1.1, run the new installer once to switch to account-free updates. Earlier updaters still use GitHub CLI verification. Windows stops before switching versions if the managed WSL guest is incompatible. Use the verified Windows installer with `-FromSource -Version $tag` to rebuild it for the same release. Source builds require a local toolchain.

To install directly from a local clone on your machine:
- **macOS & Linux** (prebuilt releases cover `darwin-arm64`, `linux-x64`, and Windows `wsl-x64`; pass `--from-source` on `darwin-x64` or `linux-arm64`): `sh ./install.sh --local-repo /path/to/unswitch`
- **Windows (PowerShell):** `.\install.ps1 -LocalRepo C:\path\to\unswitch`

**Everyday commands:**
- **Launch:** Click the **Unswitch** app icon (`/Applications/Unswitch.app` or `~/Applications/Unswitch.app` on macOS, App Launcher on Linux, Start Menu / Desktop on Windows) or run `unswitch`.
- **Update:** Run `unswitch update` (or re-run the install command).
- **Uninstall:** Run `unswitch uninstall` to remove the app, CLI, runtime, and macOS Privacy & Security permissions while keeping your chats and settings — or `unswitch uninstall --purge-data` to delete local data and logs too.

### Running from Source

Requires **Node.js 22.24+ (22.x), 24.24+ (24.x) or 26.15+ (26.x)**, QEMU, **Bubblewrap (`bwrap`)** on Linux, and guest build tools (see [CONTRIBUTING.md](CONTRIBUTING.md#building-and-testing-the-agent-guest)):

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run build:guest
npm run build
npm start
```

- **Optional native builds from source:** Run `npm run build:local-llm` to enable local offline chat models (`llama-server`) and `npm run build:reviewer` to enable the optional **Local privacy check** (`Settings → Privacy and security`).
- **Pairing:** On startup, open the printed `http://localhost:8787/#k=…` link in your browser once to pair your browser session (see [SECURITY.md](SECURITY.md)).
- **Development mode:** `npm run dev` serves the UI on `http://127.0.0.1:5173` and the runtime on `http://127.0.0.1:8787`.
- **Checks & tests:** `npm run check`, `npm test`, and `npm run build`.
- **macOS App / `.pkg`:** Run `packaging/mac/build.sh` on Apple Silicon (see [packaging/mac/README.md](packaging/mac/README.md)).

## Models, Connections & Everyday Use

| Capability | How it works |
|---|---|
| **AI Models** | Connect **OpenRouter** (Zero Data Retention routing by default), **ChatGPT**, **Claude** (API key or local Claude Code CLI), **Google Gemini**, or **Local offline models** (`llama-server` with hardware fit guidance). |
| **Connected Apps** | Search Connections by app, account or purpose. Connect Gmail, Outlook, Google Calendar/Docs/Sheets/Slides/Drive, OneDrive, Slack, Notion, [Google Meet, Microsoft Teams and Zoom](docs/connecting-apps.md#meetings-and-teams-chats) or **Other apps** through Composio. Connect **iCloud Mail/Calendar/Drive**, **Proton Mail Bridge** and **Yahoo Mail** directly from this computer. |
| **[Messaging](docs/connecting-apps.md#messaging-on-this-computer)** | Chat with Unswitch through a dedicated Telegram bot. Choose when to approve reads of recent messages visible to your bot or a locally linked Signal account. |
| **[OpenBudget](plugins/openbudget/README.md)** | Read balances and bank transactions across US accounts. With Investor, review holdings, trades and dividends. |
| **Local Folders & Files** | Share specific host folders as **Read only**, **Ask me before each change** *(default)*, or **Allow changes without asking**. Unswitch also creates Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), PDF, and charts right inside chats (**Files** library). |
| **Notes & Scheduled Tasks** | Use built-in Markdown **Notes**, connect an Obsidian vault or Notion, and turn any workflow into a recurring **Scheduled task** (Computer Use always stays off in schedules; actions needing approval pause with **Needs approval**). |
| **Custom MCP (Advanced)** | Attach remote `https://`/loopback Streamable HTTP or offline guest stdio MCP servers under **Settings → Advanced → Custom MCP servers**. |
| **Remote Phone/Tablet Access** | Generate a 60-second **Tailscale HTTPS** pairing link and QR code (`https://<machine>.<tailnet>.ts.net:<port>`) under **Settings → Privacy and security** or the macOS menu bar (**Generate Pairing Link…**) with zero browser certificate warnings. |

See [docs/connecting-apps.md](docs/connecting-apps.md) for app permissions, [docs/memory-and-voice.md](docs/memory-and-voice.md) for memory & voice, and [SECURITY.md](SECURITY.md) for the full threat model.

## Repository Structure

```text
cli/            Cross-platform CLI wrapper (`unswitch`, `unswitch update`, `unswitch uninstall`)
skills/         60 zero-code Markdown skills (+ locales/)
plugins/        Code-backed plugins: podcast, standup, music, visuals, fastforward, browser, garmin, oura, openbudget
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
- [Security Policy & Model](SECURITY.md) — Privacy principles, process isolation, vault encryption, and reporting
- [Architecture Overview](docs/architecture.md) — Processes, trust boundaries, tool gate, and storage
- [Connecting Apps & Custom MCP](docs/connecting-apps.md) — OAuth, direct connections, shared folders, and schedules
- [Memory & Local Voice](docs/memory-and-voice.md) — Memory notes, semantic search, Whisper STT, and Kokoro-82M TTS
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
- Qwen
- Kokoro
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
