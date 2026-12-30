# Scripts

Cross-platform maintenance, testing, and contributor helper scripts (run via `tsx` so they work on macOS, Linux, and Windows).

## Available Scripts

| Command | Script | What it does |
|---|---|---|
| `npm run reset-data` | [`reset-data.ts`](reset-data.ts) | Wipes all local user data (chats, memory, projects, settings, encrypted vault, OS keyring entry, Claude Code chat history, and custom user skills) back to **state zero** for clean first-run testing. Prompts for confirmation before deleting. Refuses a folder with an encrypted profile, which Unswitch creates at its first start. |
| `npm run doctor` | [`doctor.ts`](doctor.ts) | Checks Node.js version, live OS file sandbox confinement (macOS Seatbelt / Linux Bubblewrap), OS keyring backend, data directory permissions, Claude Code CLI, and discovered skills/plugins. |
| `npm test` | [`run-tests.mjs`](run-tests.mjs) | Runs every file in `tests/`. `TEST_SHARD=2/3 npm test` runs one of three shares, and `TEST_ONLY="notes.test.ts" npm test` only the named files, as CI does. |
| `npm run check:required -- <job>` | [`check-required-tests.ts`](check-required-tests.ts) | Runs the tests that one CI job must not leave out, listed in [`required-tests.mjs`](required-tests.mjs). Fails if one is skipped, missing, unfinished or runs twice. |
| `npm run build:browser-image` | [`install-browser-image.ts`](install-browser-image.ts) | Builds the Hosted Browser image for the tests with the installer that people get, in `server/guest/build-browser`. Needs the base guest. |
| `npm run check-locales` | [`check-locales.ts`](check-locales.ts) | Audits brand copy, UI and runtime catalogs, plural forms, placeholders, copy lengths and skill and plugin translations. |
| `npm run test:locales` | [Translation checklist](../docs/extending.md#2-adding-a-new-language-locale) | Runs the locale audit and focused translation, plugin discovery and voice approval tests without a guest build. |
| `npm run check:arch` | [`check-invariants.ts`](check-invariants.ts) | Enforces AST/architecture/security/PII/consent-registry/installer invariants and [`quality-ratchet.json`](quality-ratchet.json), invoking [`security-ast-rules.ts`](security-ast-rules.ts), [`permission-ownership-check.ts`](permission-ownership-check.ts), and [`win-bridge-contract-check.ts`](win-bridge-contract-check.ts). |
| `npm run new-skill -- <id>` | [`new-skill.ts`](new-skill.ts) | Scaffolds a Markdown skill and starter JSON files for every registered translation in `skills/` or your personal `<DATA_DIR>/skills/` folder (`--user`). |
| `TSX_DISABLE_CACHE=1 node --import tsx scripts/smoke-guest.mjs` | [`smoke-guest.mjs`](smoke-guest.mjs) | Boots the packaged Gondolin guest VM and exercises the host/guest policy channel end to end. |
| `node scripts/smoke-wsl-image.mjs packaging/windows/build` | [`smoke-wsl-image.mjs`](smoke-wsl-image.mjs) | CI only: runs `smoke-guest.mjs` inside the Windows ARM64 image, in a container on a Linux ARM64 runner. |
| `node scripts/smoke-production.mjs` | [`smoke-production.mjs`](smoke-production.mjs) | Starts the production broker + sandboxed runtime on a scratch data directory and verifies session pairing, isolation, and clean shutdown. |
| `npm run build:tinyasr` | [`build-tinyasr.mjs`](build-tinyasr.mjs) | Builds `server/voice/tinyasr.wasm` from one pinned commit. `--check` builds it again and compares. Needs the Rust toolchain of the policy kernel. |
| `node scripts/prefetch-voice-models.mjs` | [`prefetch-voice-models.mjs`](prefetch-voice-models.mjs) | Pre-downloads checksum-pinned Whisper, tinyasr and Kokoro-82M weights into a bundle directory for macOS packaging. |
| `node scripts/verify-installer-voice.mjs` | [`verify-installer-voice.mjs`](verify-installer-voice.mjs) | Verifies GPL-free offline voice assets (Whisper, tinyasr, Kokoro, CMUdict EN, TugaPhone `pt-BR`) for packaged installers. |
| `tsx --no-cache scripts/evaluate-disclosure.ts` | [`evaluate-disclosure.ts`](evaluate-disclosure.ts) | Evaluates the offline disclosure reviewer against the multilingual qualification cases in [`disclosure-qualification.ts`](disclosure-qualification.ts). |

## Resetting User Data for Testing

This script only works on a folder without an encrypted profile, and Unswitch creates an encrypted profile at its first start. To reset one, use **Start over** in Settings, or stop Unswitch and run `unswitch storage purge`.

Preview what would be removed without deleting anything:

```bash
npm run reset-data -- --dry-run
```

Reset user data back to state zero (defaults to the OS app data folder — `~/Library/Application Support/Unswitch` on macOS, `%LOCALAPPDATA%\Unswitch` on Windows, `~/.local/share/unswitch` on Linux — and preserves downloaded chat, voice, search, and disclosure models by default):

```bash
npm run reset-data
```

Useful flags:
- `--keep-keys` — Wipe chats, setup, memory, projects, settings, connector sign-ins (Composio, direct mail/calendar, Telegram, Slack DM, OpenBudget, Telebee), custom MCP tokens, browser sessions, Claude link state, and broker policies while keeping your saved model API keys, model sign-ins, Claude CLI sign-in, and plugin keys (ElevenLabs, Oura, Garmin).
- `--include-models` — Also delete downloaded local chat, voice, search, and disclosure models (`models/`, `broker-private/local-models/`, and `broker-private/reviewer-models/`).
- `--mac-app` — Reset the installed macOS app's data folder (`~/Library/Application Support/Unswitch`).
- `--data-dir <path>` — Target a custom data folder.
- `--yes` — Skip the interactive `"reset"` confirmation prompt (for CI/automation).
