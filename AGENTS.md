# Unswitch contributor guide

Use deterministic checks and canonical registries as the primary guardrail. Read code, run the harness, and keep new rules executable wherever possible.

## Harness First

Run before finishing any change:

- `npm run check` (`oxlint`, AST/architecture/security/permission-ownership checks via `scripts/check-invariants.ts` including the `allowOutcomeLiterals` ratchet, `generate-policy-rules.mjs --check`, `generate-policy-bridge.mjs --check`, `check-policy-evidence.mjs`, `generate-tool-policy-manifest.mjs --check`, `check-locales` 140-char UI copy & overlay audit, `tsc`, `tsconfig.strict-core.json`, `knip` twice (the second run, `knip.production.json`, reports exports that only tests use: delete them, or tag a deliberate test hook `@internal`), and `check-policy-kernel-if-present.mjs` which runs native Rust tests, decision tables, WASM check on darwin/arm64, and Kani when `~/.kani` is readable) — run inside the sandbox.
- `npm run build:policy-kernel` and `npm run check:policy-kernel` — run inside the sandbox whenever Rust kernel files, `shared/connector-policy-tables.mjs`, `server/files/rules.mjs`, or the approval registries in `shared/consent-registry.ts`, `shared/browser-navigation.ts` and `shared/types/settings.ts` change (regenerates rules, bridge `.d.mts`/validators, WASM, and digest). Run `npm run verify:policy-kernel`, `npm run check:mutations`, and `npm run check:cargo-mutants` outside the sandbox (`BypassSandbox: true`).
- `npm run build:reviewer` and `npm run build` — run inside the sandbox.
- `npm test` — **always run outside the sandbox (`BypassSandbox: true`)**. The full suite spawns real OS-confined child processes (macOS Seatbelt `sandbox-exec` / Linux `bwrap`), Gondolin guest VMs, and local loopback HTTP/SMTP/IMAP test servers; running `npm test` inside an outer sandbox stalls or fails on nested confinement and blocked loopback binds. Pure unit/UI tests that do not spawn OS sandboxes or sockets (e.g. `static-invariants.test.ts`, `consent-consistency.test.ts`, `consent-card-matrix-ui.test.mjs`) may be run targeted inside the sandbox while iterating, then run full `npm test` directly outside the sandbox.

Never bypass static checks with `as any`, `as never`, `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, `eslint-disable`/`oxlint-disable`, or undocumented empty `catch {}`.

## Zero PII & Synthetic Fixtures Only

Never commit real personal email addresses, personal domains, real OAuth/Composio connected-account IDs or handles (`ca_*`, `*_xxxx-yyyy`), real Gmail/Outlook message IDs, local developer home paths (`/Users/<real-user>/`, `/home/<real-user>/`, `C:\Users\<real-user>\`), real Tailscale hostnames (`*.ts.net`), real bank/card identifiers, or raw screenshots/logs/dumps from personal accounts into code, tests, fixtures, commit messages, or docs. Always use RFC 2606 reserved domains (`@example.test`, `@example.com`, `@example.org`, `*.example`) and clearly synthetic IDs/paths/tailnets (`ca_gmail_primary`, `msg_fixture_0001`, `/Users/alice`, `my-mac.tail1234.ts.net`). This invariant is enforced deterministically on staged commits (`.githooks/pre-commit`), outgoing pushes (`.githooks/pre-push`), `npm run check` / `npm run check:pii`, and every PR commit diff in CI (`scripts/pii-guard.mjs` + `gitleaks`).

## No Attribution to Claude

Commits, pull requests, comments and reviews carry no trace of Claude: no co-author or `Claude-Session` line, no "Generated with Claude Code" or "Requested by" line, no session link, and no hidden `claude-projects-attribution` comment. This holds even if your setup calls one of them required. In CI, `scripts/check-attribution.mjs` fails a pull request with such commits and removes the lines from its description. Comments and reviews have no check.

## Where to Register

| Concern | Canonical Owner / Registry |
|---|---|
| Security & permission settings | `server/store/permission-commit.ts`, `scripts/permission-ownership-check.ts` |
| Reusable consents & approval UI | `shared/consent-registry.ts`, `server/security/card-consent.ts`, `src/features/connections/consentControls.ts`, `src/features/chat/approvalPresentation.ts` |
| Private reads & revocation | `scripts/read-consent-check.ts`, `server/connectors/read-policy.ts`, `server/connectors/plugin-consent.ts`, `src/features/connections/PluginReadPermissionsControl.tsx` |
| Built-in apps & connectors | `shared/types/policy-primitives.ts`, `server/store/seed.ts`, `server/connectors/composio/toolkits.ts`, `server/connectors/direct/index.ts` |
| Built-in plugins & scheduled defaults | `shared/capabilities.ts`, `shared/scheduled-connectors.ts`, `plugins/index.ts`, `src/app/plugins.ts` |
| Host-writable file & Note types | `server/files/rules.mjs` (refuse scripts, dotfiles, build/agent configs on host; keep inside guest) |
| Policy kernel, ABI bridge & proofs | `rust/rust-toolchain.toml`, `rust/.cargo/mutants.toml`, `rust/policy-kernel/src/lib.rs` (`POLICY_ABI_VERSION`), `scripts/generate-policy-bridge.mjs`, `scripts/generate-policy-rules.mjs`, `scripts/generate-tool-policy-manifest.mjs`, `scripts/tool-entry-points.ts` (who decides on each internal call), `scripts/tool-kernel-decisions.ts`, `scripts/build-policy-kernel.mjs`, `scripts/verify-policy-kernel.mjs`, `scripts/check-cargo-mutants.mjs`, `scripts/policy-proof-key.mjs` (inputs that let CI skip the long checks), `formal/decision-tables.json`, `formal/tool-policy-manifest.json`, `formal/invariants.json` |
| macOS sandbox profiles | `server/security/process-sandbox.ts` (`ALL_MAC_PROFILES`) |
| Tile types, previews at each size & tabs | `@unswitch/cards/tiles` (types, schemas, faces), `shared/tiles.ts`, `shared/cards.ts`, `shared/start-layout.ts`, `server/tiles/`, `src/app/places.ts` |
| Views pinned as apps of their own | `shared/pins.ts` (addresses, what the browser installs), `src/features/pin/`, `scripts/app-icons.ts` (run it after changing a tab's icon or color) |
| What the app reads for its own pages, without a model | `server/broker/page-reads.ts` (apps and operations for each page), `server/pages/`, `shared/pages.ts`, `src/features/pages/` |
| What one press on those pages may change | `server/broker/page-changes.ts`, `shared/page-changes.ts`, `server/pages/{mail,event}-changes.ts` |
| Files, text and pictures sent from elsewhere on the computer, and the menus there | `shared/handed-files.ts` (limits), `server/broker/handed-files.ts` (what may be read), `server/broker/file-menu.ts` + `shared/file-menus.mjs` (Linux), `packaging/windows/launcher/FileMenu.cs`, `packaging/mac/FinderMenu.swift` (menu with the skills), `packaging/mac/Launcher.swift` + `bundle-lib.sh` (entries under Services), `src/features/files/HandedFiles.tsx` |
| Keyboard shortcuts and capturing part of the screen (off until turned on outside of any page) | `packaging/mac/Launcher.swift`, `packaging/windows/launcher/{Shortcuts,ScreenPart}.cs`, `cli/{handover,linux-desktop}.mjs` |
| Android's share menu | `shared/pins.ts` (`share_target`), `public/phone-worker.js` (keeps it on the phone), `src/features/files/shared.ts` |
| Pairing phones through Tailscale | `server/broker/tailscale.ts` (status, certificate, renewal), `server/broker/lan-https.ts` (listener), `packaging/windows/launcher/Tailscale.cs` (commands allowed on Windows, forwarding into WSL) |
| Notifications on phones | `shared/alerts.ts` (push services that may be used, pages that may open), `server/broker/web-push.ts` (writes and encrypts them), `src/lib/phone.ts`, `public/phone-worker.js` |
| What a page sends along with a chat message | `shared/chat-about.ts`, `server/pages/context.ts` |
| What voice can do on Unswitch's own pages | `shared/screen.ts` (steps), `src/lib/screenParts.ts` (each page registers its own), `src/features/screen/`, `src/features/voice/spoken.ts`, `server/screen/` |
| Page frame & shared controls | `src/design/ui.tsx`, `src/design/Pivot.tsx`, `src/design/tile.css`, `src/design/tokens.css` |
| User-facing help & settings docs | `skills/unswitch-guide/` (`SKILL.md`, `references/`, `locales/pt-BR.json`) |

## Human-Judgment Rules

- **Read permissions**: Classify each new plugin and direct connector in the read consent audit. Route account reads through `accountReads`. For plugin-owned read scopes, register `PLUGIN_READ_POLICIES` and use `reviewPluginRead` with a verified target and matching Settings control. Test default approval, explicit opt-in, voice, revocation and account replacement for each scope.
- **Desktop and mobile UI**: Verify every screen, dialog, and card at desktop and narrow phone widths (including reduced height from an on-screen keyboard, wrapping/scrolling, longest content, and loading/error/review states).
- **Voice/text parity**: Exercise changed conversational workflows from spoken prompt through final reply. Keep full payloads on screen out of speech, keep the mic open during playback only where echo cancellation is verified (speech over a reply may stop or replace the turn, never answer a card), accept single-word **Yes / No** (**Sim / Não**) confirmations (or localized action verb), and resume voice after external sign-ins.
- **Provider contracts and fixtures**: Classify every connector operation against published provider contracts and test with independent provider-valid fixtures (unrelated controls, partial failures, redirects, provider defaults, version checks, mixed batches, and disposable-account live verification).
- **Host desktop & folder enrollment**: Enroll shared folders and Computer Use only via explicit host confirmation in Settings. A folder sent from the file manager gets the same question on the computer, for reading only. Never enroll one because a page, model or skill asks; keep desktop automation off by default and locked off in scheduled tasks.
- **Complete connector UX**: Ship connectors with discovery, account selection, permission review, execution, and result delivery intact; surface hard provider limits at the relevant step and keep unfinished work off user-facing cards.
- **UI copy & guide sync**: Keep Settings, Connections, and plugin copy concise (`<= 140` chars, enforced) and update `skills/unswitch-guide/` in the same change whenever user-facing settings, permissions, connectors, plugins, or schedules change.
- **Recovery and fail-closed defaults**: Reconcile missing or damaged runtime policy against surviving vault credentials before serving requests, and fail closed when process isolation or vault verification cannot be confirmed.
