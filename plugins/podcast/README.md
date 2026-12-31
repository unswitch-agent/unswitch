# Podcast Plugin

The **Podcast** plugin (`plugins/podcast/`) turns articles, documents, meeting notes, or email summaries into a two-host audio episode between **Alex** and **Sam**, playable right inside the chat and downloadable as an audio file.

It also serves as the reference implementation of Unswitch's `HarnessPlugin` SDK — demonstrating custom tools, plugin-scoped HTTP routes, private BYOK secrets, audio artifact storage, localized metadata, and a custom React settings panel.

## Voice Quality Modes

Configure under **Skills & Plugins → Podcast → Details**:

| Mode | Standard quality (default) | Hyper-realistic quality |
|---|---|---|
| **Engine** | Local voices on this computer: Kokoro-82M (Apache-2.0) and Supertonic 3 (OpenRAIL-M) | ElevenLabs Text to Dialogue (`eleven_v4`) |
| **Account needed** | None | Your own ElevenLabs account & API key |
| **Privacy** | Script never leaves this computer | Script is sent to ElevenLabs |
| **Languages** | English, French, German, Italian, Portuguese (Brazil) and Spanish | Multilingual |
| **Output format** | `.mp3` | `.mp3` |

### Local Mode
Uses the same local voices as Voice Mode: Kokoro-82M (with CMUdict EN and TugaPhone `pt-BR`) for English and Portuguese, Supertonic 3 for French, German, Italian and Spanish. Stage directions such as `[laughs]` are removed. Scripts in both modes are capped at ~15 minutes.

### ElevenLabs Mode (BYOK)
Your ElevenLabs API key is verified before saving, stored in the broker's encrypted vault (`<DATA_DIR>/broker-private/vault.enc`, protected by your OS keychain) under secret ID `elevenlabs`, sent only to ElevenLabs from the vault broker (no redirects followed), and never returned to the runtime or browser. You can set **Sensitive data check** to **Ask first** (default, showing a review card with the destination and script preview before sending) or **Always trust** directly in the plugin settings or review card. An automatic task stops when it reaches this review. Removing the key reverts automatically to standard local quality.

- **One conversation.** Text to Dialogue gets many turns in one request, so the hosts react to each other. ElevenLabs asks for at most 2,000 characters in a request. A longer episode is divided into requests of similar length that join where a turn ends. Only a single turn above 2,000 characters is cut, at the end of a sentence.
- **Cues.** The voices act out `[laughs]`, `[sighs]`, `[exhales]`, `[whispers]`, `[curious]`, `[excited]` and `[sarcastic]`. No other brackets are sent, because the model would also perform a sound effect or an accent that came from a source. The review card shows the cues, since they are sent and count as characters. The transcript leaves them out.
- **Price.** ElevenLabs lists `eleven_v4` at $0.08 for 1,000 characters, twice the price of `eleven_v4_turbo` (December 2026). Five minutes are about 4,000 characters, so about $0.32.

## Files in This Plugin

- `manifest.ts` — Metadata, localized overlay loader (`locales/*.json`), and `hasSettings: true`.
- `server.ts` — `HarnessPlugin` definition: registers the `create_podcast` tool, `/api/plugins/podcast/voice` (`GET`/`POST`), `/api/plugins/podcast/voice/disclosure` (`DELETE`), and `/api/plugins/podcast/voice/key` (`DELETE`) routes, dynamic instructions based on voice mode, and `onReset` cleanup.
- `local.ts` — Synthesizes dialogue turns via the local voice worker and encodes PCM audio into a compact `.mp3` file.
- `elevenlabs.ts` — Chooses the two voices and divides the conversation into Text to Dialogue requests. `server/voice/elevenlabs-dialogue.ts` sends them, also for Standup Comedy.
- `sanitize.ts` — Removes Markdown and stage directions, and keeps the cues that ElevenLabs acts out.
- `settings.ts` — Persists the podcast voice preference (`standard` or `hyper`) inside plugin settings.
- `client.tsx` — React settings panel registered with `registerPluginSettings("podcast", PodcastQualityPanel)`.
