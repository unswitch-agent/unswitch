# Local Runtime (`server/`)

The Unswitch backend serves HTTP and SSE using Hono. In production the broker listens on loopback (`127.0.0.1` and `::1`), serves the built UI and forwards API requests to the runtime over a private socket. In development the runtime inherits the loopback listeners. The sandboxed runtime owns chat state, model orchestration and tool approvals. The Vault Broker holds credentials, starts sandboxed workers and makes authenticated provider requests.

## Layered Module Architecture

Both model runners use the same tool and permission layers.

```text
server/index.ts        Bootstrap, API listener, graceful shutdown
server/app.ts          Security middleware and route mounting
       │
server/routes/         Thin HTTP route handlers grouped by domain (chats, settings, mcp, skills, ...)
       │
  ┌────┴──────────────────────────────┐
  │                                   │
server/engine/                 server/connectors/
  Turn orchestration,            Composio Connect OAuth + MCP,
  RunSession.gate(),             Custom MCP (HTTP + stdio),
  Pi & Claude Code runners,      Per-app access & review cards
  Provider sign-ins & renewal
  │
  ├── server/tools/            Core built-in tools (artifacts, memory, chat search)
  ├── server/pages/            Calendar, Inbox and Tasks, read and changed without a model
  ├── server/tiles/            Saved tiles, their schedules and the assistant's tile tools
  ├── server/files/            Sandboxed local folder access + worker
  ├── server/memory/           Note store, injection guard, notetaker, semantic recall
  ├── server/voice/            Local Whisper & tinyasr STT, Kokoro-82M and Supertonic 3 TTS (GPL-free) engine + workers
  ├── server/local-llm/        Offline GGUF chat model runner (`llama-server`, hardware fit)
  ├── server/disclosure/       Deterministic disclosure pre-checks & offline llama.cpp 4B reviewer
  ├── server/egress/           Isolated HTTP & mail byte-relay workers, pinned sockets, signed approvals
  └── server/workers/          Shared isolated child-process worker host
       │
server/core/           Skills loader, Plugin registry, Provider registry, Tool helpers
       │
server/store/          State persistence, vault implementation and audio storage
       │
shared/                Shared brand config, i18n, WAV encoder, and TypeScript types
```

## Directory Guide

| Folder | Responsibility |
|---|---|
| `broker/` | Private IPC and request dispatch (`protocol.ts`, `service.ts`, `http-mcp.ts`, `spawner.ts`), desktop inventory (`desktop-authority.ts`, `desktop-inventory.ts`), host permission confirmation (`host-permissions.ts`), start at login on Windows and Linux (`autostart.ts`), direct accounts, page reads, page changes and pictures in mail (`page-reads.ts`, `page-changes.ts`, `mail-pictures.ts`), files sent from the file manager and the menus there (`handed-files.ts`, `file-menu.ts`), sign-in renewal (`token-renewal.ts`), Composio, browser sessions and provider proxies |
| `store/` | Encrypted state (`db.ts`, `sealed.ts`), one file for each chat (`chat-logs.ts`), profile setup, checks and key recovery (`profile.ts`, `profile-setup.ts`, `profile-verify.ts`), encrypted credential vault and keyring (`credentials.ts`, `keyring/`), audio and chat-file storage (`audio.ts`, `chat-files.ts`), encrypted caches (`sealed-vector-cache.ts`, `sealed-mail-cache.ts`), and runtime copy of broker-committed web policy and saved-grant labels (`web-permissions.ts`) |
| `core/` | Declarative `SKILL.md` parser & discovery (`frontmatter.ts`, `skills.ts`), `HarnessPlugin` registry (`plugins.ts`), model provider metadata (`providers.ts`), tool response helpers (`tools.ts`), async serialization (`async-lock.ts`) |
| `security/` | Browser session and origin checks (`gate.ts`), process isolation (`process-sandbox.ts`, `sandbox-platform.ts`, `isolation.ts`), shared secret patterns (`secret-patterns.ts`), Web Policies (`web-policy.ts`, `web-policy-ops.ts`), SSRF and HTTP gateways (`ssrf.ts`, `http-gateway.ts`, `mcp-http.ts`) |
| `disclosure/` | Deterministic secret/token/injection/encoded-payload pre-checks (`precheck.ts`), policy gating (`policy.ts`), and offline native `llama.cpp` 4B disclosure reviewer (`reviewer.cpp`, `service.ts`, `worker.ts`) |
| `local-llm/` | Offline GGUF chat model execution (`service.ts`, `openai-payload.ts`, `sse-stream.ts`, `hardware.ts`) using sandboxed `llama-server`. On Linux and WSL 2, `build/cuda/` holds the build for NVIDIA cards, which setup adds (`cli/cuda-runner.mjs`). The ordinary build takes over when the card does not start |
| `egress/` | Broker-owned signed web approvals (`approval.ts`, `request.ts`), address-pinned socket dispatch (`dispatch.ts`, `http-worker.mjs`), isolated mail relay (`mail.ts`, `mail-relay.mjs`), and local Ghost Text completion bridge (`local-completion.ts`) |
| `engine/` | Active chat run session & approval gate (`session.ts`), system prompt builder (`prompt.ts`), Pi runner (`pi-runner.ts`), Claude Code subprocess runner (`claude-code/`), OAuth sign-in & token renewal (`signin.ts`, `renewal.ts`, `models.ts`, `errors.ts`) |
| `guest/` | Gondolin Linux VM bundle verification (`verify-bundle.mjs`), monitor/controller launch (`launch.ts`, `controller.mjs`), and guest runtime client |
| `connectors/` | Composio client and provider-issued read references (`composio/`, `composio/tool-response.ts`, `composio/other-apps-status.ts`), custom MCP (`mcp.ts`), action and account-read policies (`access.ts`, `read-policy.ts`, `review-card.ts`), direct IMAP, CalDAV, Mac Calendar, Drive and Dropbox operations (`direct/`) |
| `files/` | Folder picker and enrollment checks (`picker.ts`), path and shared host-write rules (`paths.ts`, `rules.mjs`), platform sandbox drivers (`sandbox/`), isolated file operations (`worker.mjs`, `target.mjs`) |
| `notes/` | Built-in and Obsidian vault note workspace store, search, and approval-gated note tools (`store.ts`, `tools.ts`) |
| `pages/` | Calendar, Inbox and Tasks without a model: reading the shown accounts (`refresh.ts`, `calendar.ts`, `inbox.ts`), one opened event (`event-details.ts`), the to-do note (`tasks.ts`, `todo-note.ts`), mail HTML (`mail-html.ts`), changes (`mail-changes.ts`, `event-changes.ts`) and what goes along with a chat message (`context.ts`) |
| `screen/` | The assistant's tool for Unswitch's own pages while the person talks (`tools.ts`), asking the open window (`window.ts`), and the control names it is told (`sight.ts`) |
| `tiles/` | Saved tiles and the Start layout (`store.ts`), the assistant's tile tools (`tools.ts`), filling and schedules (`update.ts`, `schedule.ts`) and older tiles at startup (`settle.ts`) |
| `docks/` | Canvas docks and their tools |
| `today/`, `jobs/`, `triggers/` | Daily brief and goals, background work with its reviews, and watching for changes |
| `saved-skills/` | Skills that people make from their chats: writing the first text (`draft.ts`), checking and keeping it (`check.ts`, `store.ts`), what the model is told (`prompt.ts`), opening the review from a chat (`tools.ts`), and files (`transfer.ts`) |
| `desktop/` | Computer Use and Live Desktop helpers |
| `documents/` | Offline OS-confined Office & PDF document renderer (`render.ts`, `worker.mjs`, `renderer.mjs`, `prose.mjs`) |
| `schedules/` | Scheduled task persistence, cron evaluation, and unattended run engine (`store.ts`, `runner.ts`, `tools.ts`) |
| `tools/` | Built-in assistant tools (artifacts, chat search, web search/fetch) |
| `memory/` | Memory CRUD & history (`store.ts`), prompt-injection guard (`guard.ts`), post-turn extractor (`notetaker.ts`), blended keyword + semantic recall (`recall.ts`, `search.ts`, `index-worker.mjs`) |
| `voice/` | Local Whisper, tinyasr and Kokoro-82M worker manager (`engine.ts`, `worker.mjs`, `tinyasr.mjs`, `kokoro.mjs`), Supertonic for French, German, Italian and Spanish in a worker of its own (`supertonic-host.ts`, `supertonic-worker.mjs`, `supertonic.mjs`, with figures written out by `written-out.mjs`), GPL-free English CMUdict & Brazilian Portuguese TugaPhone G2P (`en-g2p.mjs`, `pt-br.mjs`, `pt-br-g2p.mjs`), ElevenLabs client (`elevenlabs.ts`), and PCM/WAV/MP3 utilities (`wav.ts`, `mp3.ts`) |
| `workers/` | Shared sandboxed child-process host (`host.ts`, `runtime.mjs`, `worker-frame.mjs`, `framing.mjs`) used by voice and memory search |
| `models/` | Checksum-pinned ML model manifest (`pinned.mjs`), shared provider/ZDR/Pi model registries & stream diagnostics (`pi-models.ts`, `google-models.ts`, `openrouter-models.ts`, `stream-errors.ts`, `failure-classification.ts`), download lock helpers (`weights-lock.ts`), and broker-proxied verified download client (`download-adapter.ts`, `download-client.ts`) |
| `routes/` | Domain route modules (`session`, `settings`, `providers`, `chats`, `connections`, `mcp`, `folders`, `notes`, `schedules`, `skills`, `memory`, `projects`, `artifacts`, `pages`, `tiles`, `docks`, `today`, `jobs`, `triggers`, `saved-skills`, `live-desktop`, `screen`, `uploads`, `system` and others) + shared validation helpers |
| `alerts/` | Notifications when something needs the person: raising one (`index.ts`), turns that end (`runs.ts`), and what the Mac app waits for. Phones get theirs from `broker/web-push.ts` |
| `system/` | Start-at-login status where the app does not write the startup entry itself (`autostart.ts`) |
