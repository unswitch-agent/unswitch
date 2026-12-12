# Standup Comedy Plugin

The **Standup Comedy** plugin (`plugins/standup/`) turns articles, documents, meeting notes, or unread emails into a performed standup comedy audio set recorded via **ElevenLabs Text-to-Dialogue (`eleven_v4`)**, playable right in chat and downloadable as an MP3.

## Requirements & Shared ElevenLabs Key

- **ElevenLabs only:** Unlike the Podcast plugin, Standup Comedy does not use local Kokoro voices — it relies on ElevenLabs `eleven_v4` Text-to-Dialogue for expressive inline performance tags (`[laughs]`, `[sighs]`, `[sarcastic]`, `[whispers]`, etc.).
- **Single shared API key:** Reuses the same encrypted `elevenlabs` vault secret configured in **Settings → Voice** (also shared with Podcast and Music Generator). If your key is already saved in Voice, Standup Comedy is ready immediately with no extra key setup.
- **Privacy & disclosure:** Before sending a script to `https://api.elevenlabs.io`, Unswitch shows an outbound review card (or skips it when **Sensitive data check** is set to **Always trust** under **Skills & Plugins → Standup Comedy → Details**). Replacing or removing the ElevenLabs key automatically resets saved disclosure trust.

## Files in This Plugin

- `manifest.ts` — Metadata, comedian writing/performance guidelines, and `locales/pt-BR.json` loader.
- `script.ts` — Line sanitizer, speaker-prefix cleanup, oversized-input splitting, dialogue chunking, brisk-cadence cue injection, and request batching.
- `elevenlabs.ts` — Voice resolution and ElevenLabs `POST /v1/text-to-dialogue` synthesis with retry and ID3 tag stripping.
- `settings.ts` — Per-plugin disclosure trust and optional comedian voice preference backed by the shared ElevenLabs vault enrollment.
- `server.ts` — `HarnessPlugin` export (`create_standup` tool, `/api/plugins/standup/*` routes, and cleanup hooks).
- `client.tsx` — React settings panel registered with `registerPluginSettings("standup", ...)`.
