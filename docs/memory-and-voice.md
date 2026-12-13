# Memory & Local Voice

Memory notes are stored on your computer. Voice Mode transcribes microphone audio locally.

## Memory

Unswitch maintains transparent, inspectable notes about lasting preferences, facts, people, projects, and decisions. Everything lives on the **Memory** page, where you can search, edit, pin, mark out of date, forget, or export.

Forgetting a memory removes its saved text, memory cards and generated context from future replay. Removing an attachment clears its generated excerpt. Independently written messages, previous replies, tool results, external services and older backups can still contain copies. Review those separately. A turn that was using the deleted material may ask you to retry.

### How Notes Work
- **Always in mind (pinned profile):** A curated set of high-signal notes (capped at 1,400 characters) included in every chat prompt so the assistant knows who you are and how you work without bloating context.
- **Brought in when relevant:** All other personal and project-scoped notes are ranked and recalled automatically when a conversation touches them.
- **Post-turn notetaker (`server/memory/notetaker.ts`):** After each exchange, a lightweight pass compares the conversation against existing notes to add grounded facts, update wording (preserving history), or supersede outdated notes.
- **Entity Map:** Notes record the people, organizations, projects, places, events, and topics they mention and how they relate, rendered interactively under **Memory → Map**.
- **Chat search (`search_chats`):** When you reference an earlier conversation, the assistant can search past chats in the current project (or outside any project when the current chat has none, matching memory recall and excluding any chat with memory paused).

### Safety & Control
- **Prompt-injection guard (`server/memory/guard.ts`):** Every model-written note is validated before saving — imperative instructions, URLs, and credentials/secrets are rejected, and behavior-steering notes must be grounded in your own words.
- Only the person can edit a pinned or always-in-mind memory. Background extraction leaves its text, status and links intact.
- **Approval for high-impact notes:** Using the `remember` tool to pin a note to *Always in mind*, save an inferred note, or forget a note asks for your OK first. The background note-taker saves non-steering grounded facts without a card (marked as inferred when not explicitly stated by you) and skips extraction whenever the chat has read outside content.
- **Off means off:** Turning memory off globally (or pausing it on a single chat) removes memory tools completely and prevents the chat from being searched later.

### Optional: Find Skills, Tools, and Notes by Meaning
Under **Skills & Plugins** or **Memory → What I remember**, you can download the local multilingual semantic search model (`Xenova/multilingual-e5-small`, MIT license, 100 languages including English and Portuguese, ~129 MB one-time SHA-256-pinned download from Hugging Face `huggingface.co` / `hf.co`):
- Runs in a separate isolated worker (`server/memory/index-worker.mjs`) with no API keys in its environment. The controller streams the pinned E5 model through the outside Vault Broker (`models.openPinned` / `models.readPinned`), verifies every file's SHA-256 into the local cache, and then asks the broker to start the worker strictly offline inside an OS sandbox (`wrapMlWorkerCommand` with no network access) that can read only the model folder and write only its own index folder (`notes_vectors` per user and isolated `catalog_vectors` namespaces for built-in vs user skills).
- Notes in `state.json` remain the single source of truth; the index only improves recall ranking and is kept in sync when you edit or forget notes. When semantic search is available, `search_skills` blends lexical and multilingual semantic matching (Reciprocal Rank Fusion) and turn-start hinting can surface up to 4 high-confidence relevant skill IDs per turn without injecting full `SKILL.md` bodies.
- Stops automatically after 15 minutes of inactivity.

## Local Live Voice

Click the waveform icon in the message composer to open **Voice Mode**.

- **Speak naturally.** When you finish speaking, Voice Mode sends your local Whisper transcript directly to the chat. To include files, attach them before speaking.
- **Approving a request.** Voice Mode asks a brief question and accepts **Yes** or **No** (**Sim** or **Não** in Portuguese, **Да** or **Не** in Bulgarian). You can also say the single-word action, such as **Send**. Use **No** to decline. The two buttons answer immediately. The account, fields, message body and full payload are available on the card. Once you answer, the assistant continues the same conversation. Anyone within microphone range can answer while it is listening. Mute the microphone to use the buttons only.
- Local speech playback uses **Kokoro-82M** (`onnx-community/Kokoro-82M-v1.0-ONNX`, Apache-2.0) running directly on `onnxruntime-node` (MIT), with CMUdict English G2P (ISC) and TugaPhone Brazilian Portuguese G2P (Apache-2.0) — zero GPL dependencies. The Mac installer pre-bundles both Whisper and Kokoro (~238 MB total) so local transcription and spoken replies work immediately offline. On source installs, opening Voice Mode performs a one-time SHA-256-pinned download from Hugging Face (`huggingface.co` / `hf.co`) to `<DATA_DIR>/models/`, after which inference runs offline with no network access. Selecting ElevenLabs streams reply sentences that pass the local privacy check to its speech service. Approval questions and replies that need privacy review use an installed local voice. If local audio is unavailable, the text stays on screen and voice mode can still accept your answer.
- **Choosing a voice.** The voice picker shows only voices compatible with the selected voice provider (Local Kokoro or ElevenLabs) and active speech language. The selection is saved per provider and language on this computer. For Bulgarian, local speech uses a matching offline voice installed on the device or shows captions when one is unavailable. Heart (`af_heart`) is the English default and Dora (`pf_dora`) is the Brazilian Portuguese default.
- **Remembering a model permission.** A model review in chat or voice shows what **Don’t ask again** will save. A category review can allow the listed data categories for your chosen chat model. When those categories are already allowed and only an optional privacy check asked for review, the button sets the model’s **Sensitive data check** to **Always trust**. **Manage chat model permissions** opens the same controls as **Connections → Chat model permissions** inside the card. A spoken **Yes** approves one request. High-risk detections such as credentials require a fresh decision.
- **Half-duplex turn-taking:** The microphone is muted while the assistant is thinking or speaking. Tap the orb or press **Space** to interrupt immediately.
- **Resource cleanup:** The voice worker shuts down automatically after 10 minutes of idle time.
- **Speech language.** Choose any supported app language or Detect language in Voice Mode. The default follows the app language unless you set `UNSWITCH_VOICE_LANGUAGE` in `.env`. Detect language uses the local Whisper model on each utterance. Approval commands follow the language displayed on the card. If the transcription matches none of the commands, the card stays open. Repeat the answer or use the buttons.

Model data-category permissions and the sensitive-data check apply independently. Background memory extraction skips an exchange when its privacy evidence is incomplete or when its prompt and recalled notes require a fresh decision. Moving a chat stops its active turn and discards pending background memory work for its previous project. A schedule created in chat shows its destination project for review and runs there. Earlier-chat passages, chat-to-schedule drafts, and schedule previews carry their privacy checks into the receiving conversation. Live model review cards display the outgoing data. Saved chats and exports keep the decision receipt and omit the payload.
