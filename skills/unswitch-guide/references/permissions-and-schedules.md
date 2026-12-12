# Permissions, Plugins & Scheduled Task Rules

Use this reference when explaining why a scheduled task, connected app, plugin, web lookup, model request, or file action was blocked or paused, and which exact permission controls apply.

## 1. Scheduled Task Access (`Connections → Scheduled task access`)

Scheduled tasks use the same permission checks as interactive chats, plus an extra per-connector eligibility gate under **Connections → Scheduled task access** (*Acesso das tarefas agendadas*).

### Tools (`Tools` / `Ferramentas`)

| UI Label (EN / pt-BR) | Scheduled Default | Behavior & Notes |
|---|---|---|
| **Web search** / *Busca na web* | **On** | Uses saved search rules under **Built-in connectors**. Unapproved queries stop unattended runs with **Needs approval**. |
| **Website reading** / *Leitura de sites* | **On** | Read-only GET of public pages using saved site/domain rules under **Built-in connectors**. Unapproved URLs stop unattended runs. |
| **Shared folders** / *Pastas compartilhadas* | **On** | Reads/writes inside shared folders according to each folder's permission (**Read only**, **Ask me before each change**, or **Allow changes without asking**). |
| **Notes** / *Notas* | **On** | Read, search, and create/edit non-executable Notes in the configured Notes workspace. |
| **Documents** / *Documentos* | **On** | Creates downloadable Word, PDF, Excel, PowerPoint, and image artifacts, and reads text from supported chat files, email attachments and Drive files. PDFs, Office documents and image OCR run in the offline sandboxed document worker. |
| **Skills catalog** / *Catálogo de habilidades* | **On** | Allows `search_skills` and `load_skill` for ready, schedule-eligible skills and plugins. |
| **Memory** / *Memória* | **On** | Reads/searches saved memories in scheduled runs (automatic post-turn memory extraction and in-chat memory suggestions stay off in schedules). |
| **Code execution** / *Execução de código* | **On** | Runs sandboxed Python/code inside the isolated Linux guest VM. |
| **Connected app discovery** / *Busca de aplicativos conectados* | **On** | Lets the assistant look up tools for enabled Composio apps before calling them. Choose **Same as chat** (*Igual às conversas*, default), **Ask first** (*Perguntar antes*), or **Always trust** (*Sempre confiar*) for scheduled Composio lookups; chat default is **Ask first** under **Connections → Composio connections → Tool discovery & sensitive data**. |
| **Podcasts** / *Podcasts* | **Off** | Audio episode generation via the **Podcast** plugin. Must be enabled here **and** turned on under **Skills & Plugins → Podcast**. |
| **Visuals** / *Recursos visuais* | **Off** | Interactive charts, KPI cards, timelines, and diagrams via the **Visuals** plugin. |
| **Garmin** / *Garmin* | **Off** | Read-only Garmin Connect fitness & sleep tools (requires **Garmin Connect** enabled and connected under **Skills & Plugins**). When turned on, choose **Same as chat**, **Ask before reading**, or **Allow reads without asking** for scheduled runs. |
| **Oura** / *Oura* | **Off** | Read-only Oura Ring health tools (requires **Oura Ring** enabled and signed in under **Skills & Plugins**). When turned on, choose **Same as chat**, **Ask before reading**, or **Allow reads without asking** for scheduled runs. |
| **HTTP requests** / *Solicitações HTTP* | **Off** | Custom HTTP requests (`POST`/`PUT`/custom headers or guest HTTP). Always requires one-time approval, so calls stop unattended runs. |
| **Manage schedules** / *Gerenciar agendamentos* | **Off** | Lets a scheduled run create, update, pause, or list scheduled tasks. |
| **Computer Use and Fast-Forward** / *Controle do computador e Fast-Forward* | **Always Off (locked)** | Cannot be turned on for scheduled tasks; desktop automation requires a person present in an interactive chat. |

### Shared Folders in Scheduled Tasks (`Shared folders` / `Pastas compartilhadas`)

- Each folder shared under **Settings → Privacy and security → Folders on this computer** also appears under **Connections → Scheduled task access → Shared folders** with an independent permission for scheduled runs:
  - **Same as chat** (*Igual às conversas*, default) — follows the folder's chat permission (updates to existing files after reading outside email/web still ask).
  - **Off for scheduled tasks** (*Desativado em agendamentos*) — scheduled tasks cannot read or modify files in that folder.
  - **Read only** (*Somente leitura*) — scheduled tasks can read and search files without changing anything (available when the folder allows changes in Settings).
  - **Ask before changes** (*Perguntar antes de alterar*) — automatic runs stop for approval before making file changes (available when the folder allows changes in Settings).
  - **Allow updates without asking** (*Permitir atualizações sem perguntar*) — lets scheduled tasks create or edit allowed files unattended even after reading email/calendar/web (deletes, renames, scripts, dotfiles, and active payloads still pause/refuse).
- A folder's scheduled permission can never exceed its host access configured under **Settings → Privacy and security → Folders on this computer** (read-only folders remain read-only for schedules too).

### Apps & Custom MCP Servers in Scheduled Tasks

- **Built-in apps** (**Gmail**, **Google Calendar**, **Outlook**, **Google Docs**, **Google Sheets**, **Google Slides**, **Google Drive**, **OneDrive**, **iCloud Mail**, **iCloud Drive**, **iCloud Calendar**, **Proton Mail**, **Yahoo Mail**, **Slack**, **Notion**): Eligible in scheduled tasks by default once connected and enabled, with per-app switches under **Connections → Scheduled task access → Apps**.
- **Other apps** (additional Composio apps) and **Custom MCP servers**: Each added app or MCP server has its own toggle under **Connections → Scheduled task access**.

### How Scheduled Runs Behave

- **After import.** Tasks start paused. Open **Scheduled tasks → Edit**, check the instructions, project, model, timing and allowed access, then save. Choose a project explicitly if the original is unavailable. Review the destination before enabling the task or using **Run now**.
- **Time changes and retries.** Cron uses local wall time. A repeated hour can match twice and skipped local times have no match. Retrying a scheduled chat uses one of the same two scheduled run slots.

- **Automatic vs manual (`Run now`):** Automatic background runs stop immediately whenever an action, web URL, model context transfer, or sensitive check requires human approval, setting status to **Needs approval** with an interactive summary card both in **Scheduled tasks** and inside the run's chat. Clicking **Run manually now** clears the **Needs approval** banner and updates the task status while it runs interactively. Always recommend clicking **Run now** once manually on newly created schedules (and after macOS updates/rebuilds) so any OS folder/FileProvider permission popup or Unswitch approval card can be confirmed live. Timeout cards also show which stage held (startup vs. active tool vs. model wait) alongside a **Run manually now** button.
- **Background execution:** Automatic scheduled runs have no live user present to answer confirmation questions; the assistant completes every allowed step end-to-end, lets Unswitch pause automatically if approval is needed, and leaves a plain summary if a step cannot run (such as a missing detail, disabled permission, or an attachment exceeding the 20 MiB email limit). Chat-generated podcasts and Office/PDF files (up to 20 MiB) can be attached to Gmail and direct mail (**iCloud Mail**, **Proton Mail**, **Yahoo Mail**) once the recipient is allowed under **Sensitive changes** and private-data sharing is trusted if applicable.
- **Runtime limits:** Scheduled tasks run only while the local Unswitch service is open, with up to **2 concurrent scheduled runs** and a **30-minute** default timeout for automatic runs (configurable from **1 to 180 minutes** per task in **Scheduled tasks**).
- **Turning a chat into a scheduled task:** Opening **Turn into scheduled task** (`Transformar em tarefa agendada`) from the chat header or `...` menu analyzes the conversation under **Chat model permissions** to draft a repeatable prompt, falls back to local messages if private data is blocked from cloud transfer, and preserves the source chat's disclosure evidence on the saved task.
- **Deleted project:** Deleting a task's project pauses the task until the user picks a new **Project** (or **None (main chat list)**) in **Scheduled tasks**.

---

## 2. Built-in Plugins (`Skills & Plugins` / `Habilidades e Plugins`)

| Plugin | Default State | Requirements & Common Issues |
|---|---|---|
| **Podcast** (*Podcast*) | On | Can be disabled in **Skills & Plugins** or blocked in schedules by **Scheduled task access → Tools → Podcasts**. Uses local Kokoro voices by default (Standard) or an ElevenLabs API key (Hyper-realistic) configured in **Podcast → Details**. Sending private sources to ElevenLabs follows the Podcast **Sensitive data check** (**Ask first** / **Always trust**). |
| **Visuals** (*Visualizações*) | On | Requires **Visuals** enabled in **Scheduled task access → Tools** when used in scheduled runs. Mode (**Smart** vs **Only when I ask**) lives in **Visuals → Details**. |
| **Garmin Connect** (*Garmin Connect*) | Off | Opt-in in **Skills & Plugins**. Requires connecting Garmin credentials in **Details**. Configure **Health data reads** (**Ask once per chat** default or **Allow without asking**, also selectable via click-only checkbox on the consent card) and **Allow in scheduled tasks** (**Same as chat**, **Ask before reading**, or **Allow reads without asking**) in **Details** (or **Connections → Scheduled task access**). Reconnecting or disconnecting resets read permissions to ask; per-chat health access can be revoked under **Connections → Chats with access to health data**. |
| **Oura Ring** (*Oura Ring*) | Off | Opt-in in **Skills & Plugins**. Requires OAuth sign-in in **Details**. Configure **Health data reads** (**Ask once per chat** default or **Allow without asking**, also selectable via click-only checkbox on the consent card) and **Allow in scheduled tasks** (**Same as chat**, **Ask before reading**, or **Allow reads without asking**) in **Details** (or **Connections → Scheduled task access**). Reconnecting or disconnecting resets read permissions to ask; per-chat health access can be revoked under **Connections → Chats with access to health data**. |
| **Computer Use & Fast-Forward** (*Uso do Computador e Fast-Forward*) | Off | Opt-in in **Skills & Plugins**. Desktop features stay off until confirmed on the host: adding the plugin in **Skills & Plugins** opens **Details** and automatically asks once on this computer to turn on both **Computer Use** and **Fast-Forward Prompt Preparation** by default (remaining off if declined), while **Inline Ghost-Text Writer** stays opt-in (macOS only). Enabling them opens a platform setup guide: on **macOS**, `Unswitch.app` is signed with a persistent per-user local code-signing identity (so reinstalls and updates preserve granted macOS permissions automatically), `agent-desktop` v1.4.0 is installed automatically into `Unswitch.app` and `~/.local/bin/agent-desktop` (manual fallback: `brew install vercel-labs/tap/agent-desktop`), and macOS prompts for **Accessibility** (**Device Control & Data Access** on macOS 27+), **Input Monitoring**, and **Screen Recording**, with **Right Option** (or **⌥⇧F**) to capture and **Esc** to stop; on **Windows**, launch Unswitch from the Start Menu or Desktop shortcut (`Unswitch.exe`)—`install.ps1` installs `agent-desktop.exe` v1.4.0 to `%LOCALAPPDATA%\Unswitch\bin\` (fallback: `npm install -g agent-desktop`)—and the **Windows desktop bridge** handles confirmation dialogs, UI Automation, the top-of-screen native observation indicator banner, redacted keyframe screenshots + click/keyboard activity capture in memory, the 2-tap global **Alt+Shift+F** Fast-Forward shortcut (first press starts observing open apps in memory, second press opens New Chat and drafts your prompt), and hardware **Esc** abort/cancel; on **Linux**, `install.sh` installs `agent-desktop` v1.4.0 to `~/.local/bin/agent-desktop` (fallback: `npm install -g agent-desktop`), checks an active Wayland/X11 session with **AT-SPI2** accessibility (sandboxed inside Bubblewrap with network and Secret Service isolated), and uses 2-tap **Alt+Shift+F** inside Unswitch (first press starts observing, second press drafts your prompt) and **Esc** in the UI to stop. Blocked apps (terminals, password managers, script runners, system credential/control dialogs, Unswitch) stay protected on all platforms. Active per-chat Desktop read and **Full desktop control** grants can be inspected and revoked under **Connections → Per-chat read access**. Always disabled in scheduled tasks. |

---

## 3. Connected App Permissions (`Connections → <App> → Details`)

- **On/Off switch & status:** Apps can be **Ready**, **Needs setup**, **Disabled**, or **Needs attention** (expired sign-in; click **Reconnect**). Multiple accounts can be connected per app (with custom labels like Work or Personal).
- **What the assistant may do:**
  - **Off** — App is inaccessible and hidden from the assistant.
  - **Read only** — Can look up data; cannot send, write, invite, share, or delete.
  - **Ask first** *(default)* — Shows an approval card before sending, sharing, inviting, changing, or deleting. Ordinary write changes can use standing rules per account; high-risk effects—including per-recipient **Send emails and chat attachments**—are configured explicitly under **Sensitive changes**.
  - **Read and write** — Ordinary changes run automatically; sensitive changes are controlled separately.
- **Reads:** **Allow** *(default)*, **Ask once per chat**, or **Ask every time** (revocable under **Connections → Per-chat read access**).
- **Temporary downloads** / *Downloads temporários* applies per verified Gmail, Outlook or Google Drive account. Composio holds a copy on Cloudflare R2 for 24 hours. Each request covers up to ten listed files of up to 20 MiB each. **Ask first** reviews storage with any required read approval. **Allow** remembers storage permission until revoked or the account connection changes. **Block** stops these downloads. Mail and drive permissions, sensitive data checks and model approvals still apply. A chat read approval alone never allows future temporary copies. Automatic tasks also need scheduled access to the app, Composio when used, and Documents. A required review stops unattended access.
- **Provider retention.** Check the Composio account plan and the connected service’s retention settings before sharing private data. OpenRouter routing preferences cover model calls only.
- **Composio tool discovery & sensitive data (`Connections → Composio connections`):** **Ask first** *(default)* or **Always trust** for Composio tool/schema/app lookups (`COMPOSIO_SEARCH_TOOLS`, `COMPOSIO_GET_TOOL_SCHEMAS`, `composio_find_app`, and known-toolkit connection checks). Users can also opt in via the click-only checkbox on a Composio lookup card (never by voice speech alone), configure an independent scheduled override (**Same as chat**, **Ask first**, or **Always trust**) under **Connections → Scheduled task access → Tools → Connected app discovery**, or revoke anytime. Signing out of Composio resets saved discovery trust; per-app permissions, disabled/read-only limits, and unknown-toolkit connection checks still apply.
- **Sensitive data check:** **Ask first** *(default)* or **Always trust** for that service. Always trust skips sensitive-data checks for that destination while preserving all non-disclosure limits (disabled apps, read-only limits, and action approvals).
- **Sensitive changes:** Per-account rules for audience expansion, visibility changes, destructive updates, or sending emails (scoped to a specific calendar, folder, item ID, or—for **Send emails and chat attachments**—an explicit recipient email address; never account-wide for email sending).
- **Other apps & Custom MCP servers:** **Other apps** (under **Connections**) lets you search for additional Composio apps (when signed in to Composio) and manage each added app directly from its row (**Connect & permissions**, inline permission menu, and **Remove** button—plus **Remove connection** inside **Connect & permissions**, with no separate **Details** page). Already-active connections do not start duplicate OAuth flows, and multiple connected accounts trigger a warning with a **Clean up in Composio** (`connect.composio.dev`) link. Removing an app immediately clears its local permissions, conversation grants, scheduled-task access, and cached status; Unswitch stores no per-app secrets for Composio apps, so the confirmation prompt links to `connect.composio.dev` to unlink third-party tokens in Composio (signing out of Composio erases Unswitch's local Composio OAuth token from the OS vault). Because unverified Composio app operations have no built-in catalog guarantee, they offer **Off** and **Ask first** (plus **Sensitive data check** and **Scheduled task access**): when a chat already read private data, approval cards offer click-only **Always trust sending data to `<app>`** (saving **Sensitive data check = Always trust** in **Connections → Other apps → Connect & permissions** without granting standing write access), and on non-destructive calls they offer an opt-in **Allow `<app>` for this conversation** checkbox (click-only, inspectable and revocable under **Connections**), while sends, shares, invites, deletes, lasting rules, new chats, and scheduled runs still require individual approval. Only catalog-verified search (`composio_search`) supports **Read only**, and legacy **Read only** entries on other apps block calls until switched to **Ask first**. **Custom MCP servers** (under **Settings → Advanced**) have **Off**, **Read only**, **Ask first**, **Sensitive data check**, and **Scheduled task access** controls.

---

## 4. Chat Model & Web Permissions (`Connections` & `Privacy and security`)

- **Chat model permissions (`Connections → Chat model permissions`):** Controls automatic sharing of private context with your chosen chat model provider across three categories—**Saved memory & instructions**, **Connected apps & MCP tools**, **Local files & notes** (**Ask first** vs **Always allow**)—plus **Sensitive data check** (**Ask first** vs **Always trust**). Local on-device models do not send data to external cloud providers.
- **Built-in connectors (`Connections → Built-in connectors` or `Settings → Privacy and security → Web permissions`):**
  - **Web search:** One-time, exact query, or all searches.
  - **Website reading:** One-time, exact page address, or whole-domain HTTP(S) origin (including port).
  - **HTTP requests:** Always one-time review (no standing grant).

---

## 5. Local Files, Folders & Notes (`Settings → Privacy and security` & `Notes & To-Dos`)

- **Folders on this computer:** The assistant can only access folders explicitly shared here, enforced by OS sandboxing. Each folder has **Read only**, **Ask me before each change** *(default)*, or **Allow changes without asking**. Text-based `.pdf` files in shared folders, **iCloud Drive**, and chat attachments/downloads are extracted offline inside the OS-confined document worker (up to 20 MiB); scanned/image-only and password-protected PDFs are reported honestly as unreadable.
- **Blocked host writes:** Scripts, executables, dotfiles, build/CI files, tool configs, and agent instruction files cannot be created, overwritten, renamed, or deleted on the host (use sandboxed **Code execution** inside the Linux guest instead).
- **Notes (`Notes & To-Dos`):** Can point to built-in Markdown Notes, an Obsidian vault, or Notion. Local notes accept `.md`, `.txt`, `.canvas`, `.csv`, `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.heic`, and `.avif`, and refuse executable blocks or active note commands.
