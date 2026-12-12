# Music Generator Plugin

The **Music Generator** plugin (`plugins/music/`) turns prompts, study notes, documents, or briefings into original vocal songs or instrumental MP3 tracks via **ElevenLabs Music (`music_v2_5`)**, playable in chat and downloadable as an MP3.

## Requirements & Shared ElevenLabs Key

- **ElevenLabs only (paid plan required):** Unlike the Podcast plugin, Music Generator does not use local Kokoro voices — it uses ElevenLabs Music (`POST /v1/music`), which requires a paid ElevenLabs subscription (and Music Generation permission if using a restricted key).
- **Single shared API key:** Reuses the same encrypted `elevenlabs` vault secret configured in **Settings → Voice** (also shared with Podcast and Standup Comedy). If your key is already saved in Voice, Music Generator is ready immediately with no extra key setup.
- **Copyright & originality guardrails:** Instructions enforce original, non-referential lyrics and generic style descriptors. If ElevenLabs still returns `400 bad_prompt` with a `prompt_suggestion`, the plugin retries once automatically with ElevenLabs' safe suggestion.
- **Privacy & disclosure:** Before sending the style and lyrics to `https://api.elevenlabs.io`, Unswitch shows an outbound review card (or skips it when **Sensitive data check** is set to **Always trust** under **Skills & Plugins → Music Generator → Details**). Replacing or removing the ElevenLabs key automatically resets saved disclosure trust.

## Files in This Plugin

- `manifest.ts` — Metadata, songwriting & copyright guardrails, and `locales/pt-BR.json` loader.
- `prompt.ts` — Style/lyrics validation (4,100-char limit), transcript section parser, and multi-shape ElevenLabs Music error parser.
- `elevenlabs.ts` — ElevenLabs `POST /v1/music` client with single-attempt `bad_prompt` recovery and bounded MP3 storage.
- `settings.ts` — Per-plugin disclosure trust backed by the shared ElevenLabs vault enrollment.
- `server.ts` — `HarnessPlugin` export (`create_music` tool, `/api/plugins/music/*` routes, and cleanup hooks).
- `client.tsx` — React settings panel registered with `registerPluginSettings("music", ...)`.
