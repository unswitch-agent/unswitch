# Memory, Voice Mode and Live Desktop

Memory notes stay on your computer. Ordinary Voice Mode transcribes microphone audio locally. **[Live Desktop](#live-desktop)** is a separate, experimental mode that streams audio and selected apps to Google.

## Memory

Unswitch maintains transparent, inspectable notes about lasting preferences, facts, people, projects, and decisions. Everything lives on the **Memory** page, where you can search, edit, pin, mark out of date, forget, or export.

Forgetting a memory removes its saved text, memory cards and generated context from future replay. Removing an attachment clears its generated excerpt. Independently written messages, previous replies, tool results, external services and older backups can still contain copies. Review those separately. A turn that was using the deleted material may ask you to retry.

### How Notes Work
- **Always in mind (pinned profile):** A curated set of high-signal notes (capped at 1,400 characters) included in ordinary chat prompts when memory is on so the assistant knows who you are and how you work without bloating context.
- **Brought in when relevant:** All other personal and project-scoped notes are ranked and recalled automatically when a conversation touches them.
- **Post-turn notetaker (`server/memory/notetaker.ts`):** After eligible chat exchanges, a lightweight pass compares the conversation against existing notes to add grounded facts, update wording (preserving history), or supersede outdated notes.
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

## Voice Mode

Click the waveform icon in the message composer to open **Voice Mode**. In a conversation it fills the window. On any other page it opens as a bar at the bottom, so the page stays in view. The buttons **Shrink to a bar** and **Fill the window** switch between the two.

### Use Unswitch by voice

Ordinary Voice Mode works on Unswitch itself, in place of a mouse or touch. Other apps on your computer are for Computer Use and [Live Desktop](#live-desktop).

- **Go anywhere.** “Go to my inbox”, “next tab”, “open the second one”, “scroll down”, “back”, “dark mode” and “undo” are understood on your computer and carried out at once, in every language of the app. No model is asked.
- **Say it your own way.** Anything else goes to the assistant, which can take the same steps for you: “make the calendar bigger and put it first on Start”, “move lunch with Ana to three tomorrow” or “find the email about the garden room”. When you talk from a page, what is open there goes along, as the message box shows. Switch it off there. When the page has no button for it, the assistant uses its other tools, as it does for a typed message: tick two emails and say “add them as tasks”.
- **Write mail.** Open a message and say “reply”. What you say next is written down, and none of it goes to the assistant. “New line”, “new paragraph”, “scratch that”, “send” and “that’s all” are the words that aren’t written down when you say them alone.
- **Your own Yes.** Sending mail, and adding, moving or deleting an event, always asks first and shows exactly what will happen. **Yes** or a button carries it out. A change to the message takes the question away. The question is about this one thing and never saves a permission. What you ask for yourself in the inbox, such as “archive it”, happens at once and can be undone. When the assistant wants to do it, it asks. If an account refuses a change, Voice Mode says so aloud.
- **Any button by its name.** Every control on the page can be used by voice: “filter unread emails”, “turn off unread”, “click New message” or only “Unread”. Said by you, it is pressed at once. Where a slip would matter, such as a button that deletes, use its whole name.
- **When the assistant presses.** It opens, closes, filters and chooses what is shown right away. Anything else it presses waits for your own Yes. Four things only count when you press them on the screen: approvals, permissions, passwords and keys, and links that leave Unswitch. It can't write in the message box either.
- **What the assistant learns.** Along with something you say from a page, and after each step, it gets the page's name and the app's own names for the controls there, such as “Unread (toggle, off)”. A name counts only when it is one of the app's own texts, so what people wrote in a subject, an event or a file is left out: “Choose Ana, Garden room” becomes “Choose …”. Its `screen` tool hears back one of a few fixed words, such as “done” or “several match”. Addresses are looked up in the window.

The steps are listed in `shared/screen.ts`. Each page registers what it can do with `useScreenPart` (`src/lib/screenParts.ts`), and `src/features/screen/` carries the steps out. The phrases are in `src/features/voice/spoken.ts`. A new button needs nothing: `src/features/screen/controls.ts` finds it, and the assistant asks before it presses it unless its text is on the `HARMLESS` list there. Whatever edits a permission or a secret carries `data-hands` or `voice="hands"`, which `scripts/permission-ui-check.ts` enforces. A Settings section is closed to voice until it says `voice="ask"` or `voice="free"`.

### A quick model for talking

Someone who talks waits for every answer. As voice starts, Voice Mode suggests a quick model at low effort when the chat uses a slower one or more effort:

| Your chat uses | Suggested |
|---|---|
| GPT | **GPT-6.1 Terra** |
| Claude | **Claude Haiku 5.5** |
| Gemini, or a model without a quick one of its own | **Gemini Helium**, through Google or OpenRouter |

The first two stay with the provider that already has the conversation. Through OpenRouter, they are suggested only while it lists someone who answers without keeping your data. Voice Mode never switches by itself. The model that answers is shown next to what Voice Mode is doing, or on a phone in the full view; the message box of the page can show another one, which is for what you type there.

Your answer is kept for new voice chats and can be changed under **Settings → Voice → Model for new voice chats**. A chat with a model on this computer gets no suggestion.

### Talk and listen

- **Speak naturally.** When you finish speaking, Voice Mode transcribes it on this computer and sends the text directly to the chat. To include files, attach them before speaking.
- **Approving a request.** Voice Mode asks a brief question and accepts **Yes** or **No** (**Sim** or **Não** in Portuguese, **Да** or **Не** in Bulgarian, **Oui** or **Non** in French, **Ja** or **Nein** in German, **Sì** or **No** in Italian, **Sí** or **No** in Spanish). You can also say the single-word action, such as **Send**. Use **No** to decline. The two buttons answer immediately. The account, fields, message body and full payload are available on the card. Once you answer, the assistant continues the same conversation. Anyone within microphone range can answer while it is listening. Mute the microphone to use the buttons only.
- Local speech playback uses **Kokoro-82M** (`onnx-community/Kokoro-82M-v1.0-ONNX`, Apache-2.0) running directly on `onnxruntime-node` (MIT), with CMUdict English G2P (ISC) and TugaPhone Brazilian Portuguese G2P (Apache-2.0) — zero GPL dependencies. French, German, Italian and Spanish are spoken by **Supertonic 3** (`Supertone/supertonic-3`), also on `onnxruntime-node`. It is about 400 MB, is in no installer, and downloads only when someone who speaks one of these languages chooses **Download**. Its license (OpenRAIL-M) has rules of use, which stand beside that button and are downloaded with the voice. The Mac installer pre-bundles Whisper, tinyasr and Kokoro (~342 MB total) so local transcription and spoken replies work immediately offline. On source installs, opening Voice Mode performs a one-time SHA-256-pinned download from Hugging Face (`huggingface.co` / `hf.co`) to `<DATA_DIR>/models/`, after which inference runs offline with no network access. Selecting ElevenLabs streams reply sentences that pass the local privacy check to its speech service. The app’s own set phrases, such as **Send this message?**, use it too once it is allowed. A question that names someone or something, and a reply held back for privacy, use the local voice, or a voice of the device when that one can’t speak. The bar and the full view both say why a reply was read locally. If local audio is unavailable, the text stays on screen and voice mode can still accept your answer.
- **Choosing a voice.** The voice picker shows only voices compatible with the selected voice provider (local or ElevenLabs) and active speech language. The selection is saved per provider and language on this computer. For Bulgarian, local speech uses a matching offline voice installed on the device or shows captions when one is unavailable. Heart (`af_heart`) is the English default and Dora (`pf_dora`) is the Brazilian Portuguese default. French, German, Italian and Spanish each have a woman, who is the default, and a man. Amounts, dates and times are written out in words before Supertonic reads them (`server/voice/written-out.mjs`), because it misreads figures.
- **What waits for your OK.** Before text goes to ElevenLabs or to a model for the first time, Unswitch asks on screen. While Voice Mode is a bar, the question opens over the page and the bar says **I need your OK**. Answer it by hand: the microphone is off until then, and speech goes on afterwards.
- **Remembering a model permission.** A model review in chat or voice shows what **Don’t ask again** will save. A category review can allow the listed data categories for your chosen chat model. When those categories are already allowed and only an optional privacy check asked for review, the button sets the model’s **Sensitive data check** to **Always trust**. **Manage chat model permissions** opens the same controls as **Connections → Chat model permissions** inside the card. A spoken **Yes** approves one request. High-risk detections such as credentials require a fresh decision.
- **Turn-taking and desktop barge-in:** Start talking to interrupt the assistant while it speaks or works. Its voice falls silent at once, the turn stops, and your whole sentence is heard. After a noise, a nod such as “okay” or its own echo, it goes on with the sentence it was in. This needs a browser that takes the loudspeaker out of the microphone (echo cancellation) and a reply in a voice of Unswitch or ElevenLabs. On Android, and with a voice of the device itself, the microphone stays off while it speaks. Android browsers report echo cancellation too, but leave it to the phone, and enough of the voice can remain for the assistant to interrupt itself. Tapping the orb, **Stop** and **Space** always work. Pausing in the middle of a sentence is fine: the microphone stays open while the first part is turned into text, and what follows joins the same message. Said after the message was sent, it stops that turn and starts a new one. What is said over the assistant never answers an approval. While **Computer Use** desktop actions are running, Voice Mode keeps the microphone open in **barge-in mode** (easy to mute with one tap): as soon as you begin speaking, pending desktop actions are held immediately. If the sound turns out to be noise, the hold releases automatically. Saying **Stop** (**Parar** / **Pare** in Portuguese, **Спри** / **Стоп** in Bulgarian) cancels the turn; any other spoken instruction cancels the active desktop action and redirects the assistant with a summary of what already completed (starting a fresh turn for Claude Code chats with invalidated element refs stripped). Audio captured during barge-in can only hold, stop, or redirect — it can never approve a card. Whenever an approval or commit card opens, Voice Mode immediately turns the microphone off, discards any in-progress barge-in clip or transcript, reads the spoken prompt, and only then reopens the microphone in decision mode for that card.
- **Resource cleanup:** The voice worker shuts down automatically after 10 minutes of idle time.
- **Speech language.** Choose any supported app language or Detect language in Voice Mode. The default follows the app language unless you set `UNSWITCH_VOICE_LANGUAGE` in `.env`. Detect language uses the local Whisper model on each utterance.
- **Who listens.** [tinyasr](https://github.com/dkaraush/tinyasr) (Apache-2.0) turns English, Bulgarian, French and German sentences into text. Whisper listens to Portuguese, Spanish and Italian, where tinyasr can lose a zero in an amount, and to every other language. It also hears your answer to a card, and whatever tinyasr wrote nothing for, such as some single words. Both run offline in the same sandboxed worker. After an update that adds languages or voices, Voice Mode asks once to download what is missing.
- **Answers to a card.** Approval commands follow the language displayed on the card. If the transcription matches none of the commands, the card stays open. Repeat the answer or use the buttons.

Model data-category permissions and the sensitive-data check apply independently. Background memory extraction skips an exchange when its privacy evidence is incomplete or when its prompt and recalled notes require a fresh decision. Moving a chat stops its active turn and discards pending background memory work for its previous project. A schedule created in chat shows its destination project for review and runs there. Earlier-chat passages, chat-to-schedule drafts, and schedule previews carry their privacy checks into the receiving conversation. Chat model review cards display the outgoing data. Saved chats and exports keep the decision receipt and omit the payload.

## Live Desktop

**Experimental · macOS and Windows · off by default.** Use this mode when you want to talk to Gemini while it watches and operates apps on your computer. It uses continuous cloud streaming and separate session permissions. For local microphone transcription, stay in ordinary Voice Mode.

### Start a session

1. Connect a Google Gemini API key. On your computer, open **Skills & Plugins → Computer Use & Fast-Forward → Details**. Live requires **Full control**, a working global **Esc** key and the native sharing indicator. Enable **Live Desktop (experimental)** and confirm on that computer.
2. Open **Voice Mode → Live Desktop** on the host. Ordinary listening and playback stop immediately while you choose permissions. Live is unavailable on a paired phone, in external or local-only chats and in scheduled tasks. If you used an earlier experimental version, enable Live again in the plugin settings to confirm the updated permission.
3. Select apps or use **Choose windows instead**. Review what Google will receive and start the session. Changing the selection requires starting a new session. Finish or stop an ordinary chat turn first.

### What goes to Google

Unswitch selects the models automatically and keeps your ordinary chat model unchanged. Google API charges may apply.

| Permission | Data and access |
| --- | --- |
| Start Live Desktop | **Gemini Live 1** receives microphone audio, selected app names, up to one image per second, window and tab titles, visible and off-screen text, field values and desktop action results. It can read, navigate, click and type within the selection. |
| Allow sending, deleting, paying or publishing (optional, off by default) | Live can perform recognized actions of these kinds without further confirmation. You still handle unidentified controls and unlabeled buttons. This choice is independent of ordinary Computer Use and connected app permissions. |
| Allow delegated tasks (optional, off by default) | **Gemini Helium** can receive a task proposed by Gemini Live, a fresh masked screenshot when requested, tool descriptions and task results from permitted sources such as connected apps or shared files. Existing tool permissions still apply and can include accounts and files outside your screen selection. |
| Share delegated answers (optional, off by default) | **Gemini Live 1** can receive eligible answers after privacy checks. Otherwise it gets a status update, and you can read the answer in chat. Ordinary Voice Mode does not read delegated replies aloud or forward them to ElevenLabs. |

These choices last for one session. The **Always trust** setting for your ordinary chat model cannot authorize either Live model. A delegated task appears as a model proposal in chat. Delegation omits earlier chat history and cannot operate the desktop, manage schedules or save memories.

**Selecting a browser shares more than the current page.** Sharing the whole browser includes other windows and tabs. Choosing individual windows excludes new windows but still includes other tabs in each selected window. Live can keep showing the last selected window while another app is in front. If Gmail is open in a shared browser, Gemini can see those messages even with delegation off. Unswitch masks detected password fields in images and blocks protected apps, but other confidential information can be visible.

### On Windows

- Keep part of the window in view. Browsers stop drawing a window that is fully covered, so Live pauses its picture until you bring the window forward.
- If Live cannot check for password fields, it pauses the picture. This includes apps running as administrator and apps that do not describe their controls to Windows. Audio and permitted actions can continue. Choose **Pause** to suspend the session.
- Live selects several separate cells with one Ctrl+click at a time. Batches of checked steps are available only on macOS.
- Windows can click a verified drawing surface. Typing by position still requires a verified writable field. If Windows cannot inspect the target, complete the step yourself.
- In formatted boxes on web pages, such as chat boxes and online documents, Live presses real keys so the page notices. It adds to text already there. Ask it to select everything first if you want to replace it.
- The picture also pauses on the lock screen and during administrator prompts.

### Check a tab switch or a refusal

You can ask Live to switch to another named Chrome tab even while the protected Unswitch tab is in front. Name the window if two tabs have the same title. If the tab changed or closed, ask Live to check the current tabs. Refreshing a tab list does not require a new permission.

The Live bar shows the latest action and any problem Unswitch detected. After stopping, expand **Live Desktop activity** in chat. It lists the last 80 steps, times and outcomes. A tab click means Unswitch sent the click. Check that the page you wanted opened. If Gemini never tried a tool, the log says so. A spoken refusal alone does not mean your computer denied access.

The activity log omits window titles, page content and screenshots. Recent speech transcripts appear only in the initiating browser tab, in memory. Reloading the page or signing out clears them. Gemini generates the captions and can mishear you.

### Supervise and stop sharing

- The red indicator on your screen stays visible while you work in other apps. **Mute** stops microphone sharing. **Pause** suspends the stream and desktop actions. **Stop** or hardware **Esc** ends the session. If the initiating tab disconnects, Live stops when the loss is detected or the short session lease expires. Start again to reconnect after expiry.
- If Unswitch cannot confirm a control request within four seconds, it stops renewing the session and tries to end it. Sharing can continue until ten seconds after the last renewal. Press **Esc** on the host if the indicator stays visible. Removing or replacing the saved Google key also ends Live, even during a pause.
- After five minutes without detected speech, sharing and desktop actions pause until you choose **Resume**. Background frames and model replies do not count as user activity.
- Routine desktop actions run without repeated questions. By default, complete detected sends, deletions, payments and posts yourself. Detection can miss actions, and an app can transmit a draft as you type.
- A delegated task may need a review under its own permissions. Audio and video pause. Review the full request in the tab that started Live. Other tabs and paired devices see only the review status. The delegated task and its answer remain in chat.
- Speak over Gemini, tap the orb or press **Space** to interrupt playback. On browsers with echo cancellation and AudioWorklet support, except on Android, a local detector listens during playback. It stops playback before streaming the detected speech. Mute and approval disable this detector.
- Name the Chrome tab or Excel cell you mean. For a transfer, identify both tabs and the destination fields. Ask Live to stop before submitting if you want to check the result first. If Live pauses after repeated steps or a connection delay, check what already happened before choosing **Resume**. Stopping cannot undo completed actions or recall data already sent.
