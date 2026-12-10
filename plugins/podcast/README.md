# Podcast Plugin

The **Podcast** plugin (`plugins/podcast/`) turns articles, documents, meeting notes, or email summaries into a two-host audio episode between **Alex** and **Sam**, playable right inside the chat and downloadable as an audio file.

It also serves as the reference implementation of Unswitch's `HarnessPlugin` SDK — demonstrating custom tools, plugin-scoped HTTP routes, private BYOK secrets, audio artifact storage, localized metadata, and a custom React settings panel.

## Voice Quality Modes

Configure under **Skills & Plugins → Podcast → Details**:

| Mode | Standard quality (default) | Hyper-realistic quality |
|---|---|---|
| **Engine** | Local Kokoro-82M (Apache-2.0) voices on this computer | ElevenLabs v4 Turbo (`eleven_v4_turbo`) |
| **Account needed** | None | Your own ElevenLabs account & API key |
| **Privacy** | Script never leaves this computer | Script is sent to ElevenLabs |
| **Languages** | English and Portuguese (Brazil) | Multilingual (including Portuguese, Spanish, etc.) |
| **Output format** | `.mp3` | `.mp3` |

### Local Mode
Uses the same GPL-free local Kokoro-82M voice model (with CMUdict EN and TugaPhone `pt-BR` G2P) used by Voice Mode. Scripts are sanitized (stage directions like `[laughs]` are stripped) and capped at ~15 minutes.

### ElevenLabs Mode (BYOK)
Your ElevenLabs API key is verified before saving, stored in the broker's encrypted vault (`<DATA_DIR>/broker-private/vault.enc`, protected by your OS keychain) under secret ID `elevenlabs`, sent only to ElevenLabs from the vault broker (no redirects followed), and never returned to the runtime or browser. You can set **Sensitive data check** to **Ask first** (default, showing a review card with the destination and script preview before sending) or **Always trust** directly in the plugin settings or review card. An automatic task stops when it reaches this review. Removing the key reverts automatically to standard local quality.

## Files in This Plugin

- `manifest.ts` — Metadata, localized overlay loader (`locales/pt-BR.json`), and `hasSettings: true`.
- `server.ts` — `HarnessPlugin` definition: registers the `create_podcast` tool, `/api/plugins/podcast/voice` (`GET`/`POST`), `/api/plugins/podcast/voice/disclosure` (`DELETE`), and `/api/plugins/podcast/voice/key` (`DELETE`) routes, dynamic instructions based on voice mode, and `onReset` cleanup.
- `local.ts` — Synthesizes dialogue turns via the local voice worker and encodes PCM audio into a compact `.mp3` file.
- `elevenlabs.ts` — Verifies API keys and records dialogue turns with ElevenLabs v4 Turbo.
- `sanitize.ts` — Normalizes host names, strips bracketed stage directions, and enforces length caps.
- `settings.ts` — Persists the podcast voice preference (`standard` or `hyper`) inside plugin settings.
- `client.tsx` — React settings panel registered with `registerPluginSettings("podcast", PodcastQualityPanel)`.
