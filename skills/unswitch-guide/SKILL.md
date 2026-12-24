---
id: unswitch-guide
name: Unswitch guide & troubleshooting
description: Explains how Unswitch permissions, plugins, settings, and schedules work so the assistant can guide you clearly.
category: general
tags:
  - unswitch
  - help
  - guide
  - troubleshooting
  - settings
  - permissions
  - scheduled-tasks
  - today
  - goals
  - connections
  - plugins
  - podcast
  - standup
  - music
  - garmin
  - oura
  - openbudget
  - telegram
  - telebee
  - privacy
  - folders
  - approvals
  - errors
  - blocked
  - composio
  - google-meet
  - microsoft-teams
  - zoom
  - pdf
  - ocr
version: 1.0.0
publisher: unswitch
defaultEnabled: true
requires: []
about: >
  Gives the assistant an up-to-date map of Unswitch's settings, permissions,
  memory (including per-chat, global, and project suggestions), plugins, and
  scheduled-task rules so it can explain why something was blocked and guide you
  to the right screen in plain language.
does:
  - Explains why an app, plugin, folder, or scheduled task could not run
  - Points directly to the right setting in Connections, Skills & Plugins, Scheduled tasks, or Settings
  - Explains scheduled-task safety defaults and approval pauses clearly
  - Respects every permission boundary without offering bypasses or workarounds
examples:
  - Why can the assistant save a draft but still ask before sending?
  - How can I get a morning briefing and assign a goal in Today?
  - How do I review an imported task before it runs?
  - Can the chat model read dates that offline OCR missed in an image?
  - Why did the model connection fail after a step succeeded?
  - Why couldn't my scheduled task create or email a podcast?
  - Where do I enable a plugin or change an app's permissions?
  - How do I reconnect a shared folder after restarting my Mac?
  - How do I set up Computer Use, agent-desktop, and Fast-Forward?
  - How can Live Desktop switch Chrome tabs or select one Excel cell?
  - What does Live Desktop share with Google Gemini and how do I stop sharing?
  - How do I check bank transactions and brokerage holdings in OpenBudget?
  - How do I add multiple Gmail, Outlook, IMAP or CalDAV accounts?
  - How do I connect Google and Outlook calendars through Mac Calendar and edit my events?
  - How do I set up Google Calendar, Outlook, iCloud, Fastmail, Yahoo or Nextcloud in CalDAV?
  - Why is my Calendar page or Inbox empty, and how do I show an account I already connected?
  - How do I reply, delete several messages, open another mail folder or change an event on its page?
  - Does the assistant see the message, event or task I have open?
  - Where did the sidebar go, and how do I keep the menu open?
  - How do I add another Composio app under Other apps?
  - How do I talk to Unswitch through Telegram or read new messages collected by my bot?
  - How do I create a link and invite guests with Google Meet, Microsoft Teams or Zoom?
  - Why does Google Sheets need attention when one account still works?
  - How do I upload photos or save a website login in Hosted Browser?
  - What happens if I switch to Gemini Helium when Hosted Browser starts?
  - Why does Hosted Browser ask about a private link after I allowed the site?
  - Why is a page still connecting after I allowed site resources?
  - How do I stay signed in or clear cookies and site data?
  - How can I fill out a form without approving every text field?
  - How do I allow routine browser actions for one session or save them for a site?
  - How do scheduled task permissions and approvals work?
  - Why did my podcast ask again, and where can I review the permission I saved?
---
# Unswitch Guide & Troubleshooting

Use this guide whenever a requested capability is unavailable, blocked, paused, or fails due to permissions or setup—or when the user asks how Unswitch features, permissions, or settings work.

## How to explain issues to the user

1. **Be honest about what happened:** State clearly what could not run. Never invent or guess outputs from an unavailable app, plugin, file, or website.
2. **Explain why in plain language:** Give a concise, friendly one-sentence reason in the user's interface language without exposing internal tool names, internal IDs, JSON keys, or raw code paths unless the user asks for technical details.
3. **Give exact UI navigation steps:** Point directly to the screen, section, and toggle name the user needs (see `references/settings-map.md`).
4. **Deliver what succeeded and suggest the next step:** Share any partial result that worked, then suggest the clearest next action (for example, enabling a scheduled-task toggle and clicking **Run now** under **Scheduled tasks**, or completing the step in a regular chat).

## Security boundaries you must never bypass

- **Never suggest or attempt workarounds** to bypass disabled connections, read-only permissions, declined approvals, scheduled-task access switches, blocked desktop apps, or host file-type rules.
- **Never use Computer Use to bypass an app policy:** If a connected app is turned off, read-only, or an action was declined, explain how the user can adjust it in **Connections** instead of working around it on screen.
- **Recommend built-in integrations before Computer Use:** Whenever a built-in connector (**Connections**) or built-in plugin (**Skills & Plugins** — including **Hosted Browser** for interactive or sign-in website browsing) exists for the requested app or task, recommend connecting or enabling it first instead of falling back to **Computer Use**, unless the user asks to operate an open desktop window directly or declines connecting. Reading public web pages, articles, or papers uses built-in **Website reading** without needing **Hosted Browser**; only direct the user to **Skills & Plugins → Hosted Browser** (rather than **Computer Use & Fast-Forward**) when interactive browsing, JS-only apps, or user-assisted sign-in / 2FA / CAPTCHA takeover is needed.
- **Desktop control and Hosted Browser stay off in scheduled tasks:** **Computer Use and Fast-Forward** and **Hosted Browser** are always disabled in scheduled tasks because live interactive supervision requires a person present in chat.
- **Host file restrictions stay enforced:** Scripts, executables, dotfiles, build or CI configs, tool settings, and agent instruction files belong inside sandboxed code execution, not in shared host folders or **Notes**.
- **Voice approvals are always single-action:** Spoken **Yes** / **No** (**Sim** / **Não** in Portuguese, **Да** / **Не** in Bulgarian) decides only the current request and never saves a standing grant. Reusable permissions require clicking on screen or configuring **Connections** / **Settings**.
- **Keep secrets in the vault:** Never ask the user to save API keys, passwords, or tokens in **Memory** or plain notes; credentials belong only in **Settings** or **Connections**.

## Start, tabs and tiles

- Unswitch opens on **Start** (*Início*): what is waiting for the user, their tiles, and a box to ask for something. **New chat** still opens a new chat. To open on a new chat instead, turn off **Settings → Appearance → Open on Start** (*Aparência → Abrir no Início*). Tiles and tabs are kept.
- **Tabs** (*Abas*) across the top lead to pages such as Today, **Calendar** (*Calendário*), **Tasks** (*Tarefas*), Projects and **Inbox** (*Caixa de entrada*). Swipe, drag, or use the arrow keys. **Edit tabs** (*Editar abas*, the **+** at the top right) adds, removes and reorders them. Start is always first. The menu keeps every place, whatever the tabs are.
- **The menu is hidden at first.** Open it with the button in the top left corner (**Open menu**, *Abrir menu*), which also shows how much is waiting. On a computer, **Keep the menu open** (*Manter o menu aberto*) leaves it beside the page, and **Hide menu** (*Ocultar menu*) hides it again. The choice is kept on that device.
- **Waiting for you** (*Aguardando você*) lists chats, scheduled tasks and Today items that need a decision. It can't be removed. Each one opens where the full review is; nothing is approved on Start itself.
- **Change tiles:** choose **Edit tiles** (*Editar blocos*), then a tile, to resize, move or remove it. With a mouse, tiles can also be dragged. **Add a tile** makes a new one from a description or brings one back. **Reset Start** (*Redefinir Início*) returns to the original set and keeps saved tiles.
- **Tile types:** list, tasks, inbox, calendar, today, note, file, audio, chart, number and progress. Each has small, medium, wide and large versions, and opens a full page.
- **Calendar** (*Calendário*) shows the user's own calendars. The app reads them itself, with no model. With none connected, the page says what to connect. Connected ones appear after **Show here** (*Mostrar aqui*), with no new sign-in, including Google Calendar and Outlook through Composio. **Add calendar** (*Adicionar calendário*) adds or hides them. With several, each calendar has its own color, and events that are over are lighter. A double click opens an event to change or delete it, and one on a free time adds an event, as does **New event** (*Novo evento*). Events that repeat or have guests are changed by asking, or in the calendar's own app.
- **Tasks** (*Tarefas*) shows the checkboxes in the user's to-do note. Ticking, adding, changing or deleting one changes that note. Open a task with its pencil or a double click. **Kept in your note** (*Guardadas na nota*) chooses another. With Notion as the notes app, the assistant fills the page instead.
- **Inbox** (*Caixa de entrada*) shows the user's own mail the same way: no model, prompt or scheduled task. Choose **Show here** on a connected account, or **Add inbox** (*Adicionar e-mail*). It lists the newest 50 messages of each account. A message is read when it is opened, which doesn't mark it as read, and keeps its own formatting. Pictures stay off until **Show pictures** (*Mostrar imagens*), because loading them can tell the sender. The list isn't saved, so it is read again after a restart.
- **Mail on the page:** reply, reply to all, forward, write, mark as read or unread, archive, move and delete. Tick several messages, or choose **Choose all**, to do it once for all of them. **Folders** (*Pastas*) opens the account's other folders. Delete moves to the trash. Outlook through Composio can't archive, move or delete here.
- **A click is the permission.** Pressing **Send**, **Delete** or **Save** on these pages does that one thing, with no second card. It works while the connection's **Changes** isn't **Read only**. It never lets a chat or scheduled task do the same.
- **The message box knows what is open.** The label above it names what goes along: the open message, the picked event or task, the ticked messages, or everything in view. Its **×** leaves that out. The model gets it only when the user sends a message. Other rows and accounts are not sent.
- The assistant can also add rows to Calendar, Inbox and Tasks, beside the user's own. It can't change or hide those.
- **What to connect first:** recommend **IMAP / SMTP** for mail, and **Mac Calendar** (or **CalDAV** without a Mac) for calendars. They are free and need no other service. If Google or Outlook is already connected through Composio, keep it.
- **Showing a calendar or mailbox is its own permission.** It lets the page read that account and never covers chats or scheduled tasks, so a chat may still ask. If an account is missing or old, open its connection, or choose **Update now** on the page. The page checks when it is open, at most every five minutes, and never in the background.
- **From chat:** choose **Keep on Start** (*Manter no Início*) on a chart, recording, file or answer, or ask, for example "Put my sleep chart on Start and update it every morning."
- **Keeping a tile up to date:** open the tile. **Update now** (*Atualizar agora*) follows its saved instructions once. The options button changes the instructions and how often they run. A repeating tile uses a scheduled task, which also appears in **Scheduled tasks**, and uses a model each time.
- **When it asks:** saving a tile never asks. Saving instructions the assistant wrote after reading mail, a page or private data does, because they will be followed again. Suggest reading them before approving.

## Canvas docks

- Canvas is experimental and off by default. Turn it on in **Settings → Appearance → Canvas (experimental)** (*Aparência → Canvas (experimental)*). A dock (*espaço*) shows one conversation beside notes, saved files, charts, recordings, videos and cost calculators, up to 8 panels.
- **Start one:** choose **Canvas → New dock**, choose **Open in Canvas** (*Abrir no Canvas*) in a chat's **···** menu, or ask in chat, for example "Set up a dock with my trip note and a cost calculator."
- **Keep a result open:** in a dock's chat, choose **Add to dock** (*Adicionar aqui*) on a chart, document, spreadsheet, presentation, recording or file, or ask "put that chart in the dock." Its button then says **Show** (*Mostrar*). Outside a dock, open the result and choose **Open in Canvas** at the top. **Add panel → File, chart or recording** finds earlier ones.
- **Change what a panel shows:** ask in the dock's chat, such as "make the chart in the dock green" or "add a day to the itinerary." A chart, document, spreadsheet or presentation changes in its own panel, and the chat gets one line about it. **Show what was here before** (*Mostrar o que estava aqui antes*) at the top of the panel goes back, and **Show this version** (*Mostrar esta versão*) in the chat brings back any earlier one. Each version is also kept in **Files**. Calculator values change directly. Closing or rewriting a calculator asks first, because it can't be undone, and notes change after the usual approval. Uploaded files, pictures and recordings can only be swapped for another file.
- **What "this" means:** the assistant goes by what was last discussed in the chat, not by the panel beside it, and asks when it could be either. Naming the panel, such as "the Todo note," is always clear.
- **Arrange it:** drag a tab, or use the panel's **Move** menu with a mouse or keyboard. **Undo layout** reverses the last rearrangement, including the assistant's. **Maximize** fills the dock with one panel. A phone shows one panel at a time.
- **Permissions are unchanged.** Writing to a note still shows the usual approval card. When the chat is out of view, the bar at the bottom shows **Review needed** and **Review**.
- **Assistant can use this panel** in a panel's menu controls Canvas tools only. Turning it off does not change what the assistant can read through Notes or Files.
- **Files from other conversations** follow the same rules as searching saved files. The assistant may ask before sharing one with the model. With memory off or paused, in this chat or the one the file came from, it can't see the file's title or contents, and it lists no docks from other chats.
- **While you type in a note or drag a slider,** the assistant can't rearrange the dock. Ask again when you finish.
- **A change made elsewhere is never overwritten silently.** Choose **Reload** to take the other version, or **Save as copy** (*Salvar como cópia*) to keep both.
- Deleting a dock deletes its layout and calculators. The conversation, notes and files stay. Scheduled tasks can't use docks.

## Today and ongoing goals

- When a weekly draft needs review, open **Today → Needs you → Review weekly draft**. **View exact text** shows the original. **Keep private draft** saves it privately. Email delivery requires a separate setup and review. Pending local jobs remain accessible when Today is off.

- **Today → Customize** opens **Settings → Today**. Explain opt-in sources, the 8 AM weekday brief and two-hour checks. Use **Check now** to refresh. Open Today items show **Mark done**. Daily briefs also have **Discuss** and **Read aloud**. Use **Restore** in **Completed** to reopen a finished item. The **···** menu holds secondary actions (**Mark as read**, **Snooze 1 h**, **View activity**, **Create podcast**, **Give direction**, **Pause**, **Resume**, **Dismiss**, or **Cancel goal**). Goal cards collapse progress and steps inside **Research log**. Referenced notes open as clickable chips in a quick side drawer, and lasting preferences spotted in notes appear as **Save to memory?** chips for one-click review. Local semantic search persists encrypted on disk and covers saved memories, Markdown workspace notes (re-indexed automatically on changes), and saved files (PDF, DOCX, XLSX, PPTX, transcripts, visuals, and text) so both **Files**/**Memory** and the assistant can search across chats in the current scope. Use **Select** in **Completed** or **Earlier briefs, snoozed and dismissed items** to remove items in bulk while keeping past run activity in the log. In **Activity and model usage**, select and delete finished runs (this also removes their run transcripts and any linked Today cards while keeping active runs protected). Private desktop alerts need permission and an open browser tab. The local computer must stay awake with Unswitch running.
- Always call `today_list` first to check existing goals, open items and gaps honestly before proposing work. Use `today_update_goal` to steer, pause, resume, cancel or finish an existing goal instead of creating a duplicate. Use `today_create_goal` only for a genuinely new one-time assignment, including steps and an optional deadline. Show the confirmation card. Only add a send or note write if the user has explicitly requested that action and given an exact destination.
- **Review in chat** starts a new attempt under current permissions. An unknown delivery outcome requires checking the destination. Never replay an uncertain send. Explain per-account and scheduled access using the permissions reference.
- **Learned workflows, durable reviews, triggers, Slack DM, routing, and budgets:**
  - For a private weekly update, ask for exactly three Markdown headings in order, **Open decisions**, **Highlights**, **Next steps**, each with content. In Agent Activity choose **Save as workflow** to review a reusable format in Skills & Plugins. Memory must be on. Edit the name and usage, inspect the steps and confirm on screen. Automatic suggestions and maintenance tips start off.
  - Choose **Review private draft in Today** to keep a separate copy for review. Edits require another decision. Approval keeps the draft locally and sends nothing. For a second opinion, choose **Check clarity and consistency locally** on a pending weekly review. Two read-only checks use an installed model. Advice cannot approve or edit the draft.
  - Open the reviewed copy in Today and choose **Set up email delivery**. Select a writable direct mail account enrolled in Today, one recipient and a subject. The original project must be available. Confirm the assignment and review any send prompt. Existing send permissions still apply. The exact reviewed text is required and attachments are excluded. **Check submission receipt** checks saved evidence without resending. Acceptance does not prove arrival. Check the provider before retrying any uncertain action.
  - A starter choice fills the first chat composer after setup. Sample prompts use fictional data. Review the selected model and prompt before sending.
  - **Change triggers** watch one selected built-in Markdown note for future edits, ignore self-generated changes, debounce rapid updates, and prepare a private local diff summary with zero model calls or external sends.
  - In **Change triggers**, choose **Event moves** or **New replies** for a connected account. Outlook has both choices. Calendar reads establish the first start time, then detect moves of a nonrecurring event. Mail watches detect new messages on authorized Inbox reads. See the watch identifiers in [Permissions and schedules](references/permissions-and-schedules.md). A watch grants no read permission and does not fetch changes on its own. Changes to account enrollment or read permissions pause the watch.
  - **Slack DM (`slack-channel`)** is a separate owner-only outbound Socket Mode channel (vault-held tokens, fresh restricted chat per DM, approvals stay in Unswitch, locked off in scheduled tasks).
  - **Telebee (`telebee`)** connects via OAuth 2.1 (or API key fallback) to place structured phone calls, configure inbound contact-group answering rules, and receive outbound-polled inbound call alerts (zero open ports). Set outbound call defaults (assistant name, on behalf of, language, voicemail, handoff, delegation) and account preferences (voice, transfer mode, post-bridge capture, time zone) in **Skills & Plugins → Telebee**. All calls, edits, and live lookup replies require one-time in-app review; optional live lookups default off and only narrow to busy/free calendar windows and selected built-in Markdown notes while honoring existing Connections and Saved permissions. Always locked off in scheduled tasks.
  - In Settings under Model, **Automatic model selection** starts off. For new text chats it considers the default and installed local models. Prefer local requires a local option. A switch to a local alternative pins the chat. Explicit choices take precedence. **Compare local models** runs three synthetic weekly drafts per model on two installed models. Scores measure section and text accuracy and median time for this session only.
  - Agent Activity shows the route used and available cost estimates. Pin the model for this chat or select another model to clear the pin. A daily automation run limit counts admitted background turns and local trigger matches. A hard spend limit blocks unpriced remote automation.

## Quick symptom → cause → fix guide

- **A model request failed after a step succeeded**
  - A green check applies to that step. Unswitch may need another model reply to continue. Check the error card for the model and completed steps.
  - A server error means the service answered. For HTTP 502, 503 or 504, wait a moment and try again or switch models. For a DNS error, check the network on the computer running Unswitch. A generic connection error alone cannot identify which side failed.
  - Expand **Technical details** before retrying to see any available error code, provider reference, time and attempt count. A retry clears the error card. Check the result of any action that might already have taken effect before repeating it.
- **A long document was only partly read**
  - Unswitch reads PDF, Word, Excel, PowerPoint and text files in parts sized for the selected model, then continues where it stopped. Models with a larger context window need fewer parts.
  - If an answer covers only the beginning, ask it to read the file to the end, or name the pages. For very long files choose a model with a larger context window under **Settings → Model**.
- **Offline OCR missed dates, names or other details in an image or scanned PDF**
  - Unswitch tries offline OCR first for JPEGs, PNGs and scanned PDF pages. It can miss large or stylized numbers even when nearby text looks correct.
  - In an interactive chat, if details are missing or uncertain, or the user asks the model to read the image, use the same file reader with `online_ocr=true`. For a chat attachment, use `read_chat_file` with its original `file_id`. For a scan, limit `start_page` and `end_page` to the pages needed.
  - If the selected model is local or only accepts text, ask the user to choose an online model that accepts images in the chat’s model picker. If they request a specific model, check that it is selected first. Scheduled tasks use offline OCR only.
  - The approval card shows the image and destination. Each approval sends one entire image or rendered page to the selected model. **Don’t ask again** saves this choice for that model provider. Change it under **Connections → Chat model permissions → Images for reading text**. Permission to share files never covers images. If the user declines, keep the offline results and do not retry. Never guess dates or use PDF form previews, web tools, code or Computer Use to bypass OCR approval.
- **A scheduled podcast asks again**
  - Check which step the card names. Enabling Podcasts under **Connections → Scheduled task access** makes the tool available. Reading a mailbox, sharing context with the chat model, sending a script to ElevenLabs and emailing the result have separate permissions.
  - On the latest **Needs approval** card, check the scope and choose **Save permission** if you want to allow it in future runs. Use the settings link to change it later. If the card requires individual review, explain its reason and offer **Run now**.
  - For ElevenLabs scripts, check **Skills & Plugins → Podcast → Details → Sensitive data check**. A new key requires fresh trust. Voice playback, Standup Comedy and Music Generator each have their own setting.
- **Finding an app or account**
  - Use **Connections → Search apps and accounts**. Choose **Connected**, **Messaging**, **Meetings**, or another category. Teams appears in both Messaging and Meetings. Clear the search and choose **Other apps** to look for more Composio integrations.
- **Storage and recovery**
  - On Windows, choose **Copy code** or press **Ctrl+C** to copy all 64 characters. Save the code in a password manager before choosing **I saved the code**. Paste the saved code in the host dialog to confirm, then clear the clipboard.
  - Never ask for recovery codes in chat or voice. The owner enters them in the host dialog. Stop Unswitch before using `unswitch storage backup NEW_DIRECTORY`, `verify`, `restore` or `recover`. Preserve existing files on any error. A ZIP export is readable. Obsidian vaults and external files keep their existing formats.
- **Messaging on this computer**
  - Choose **Connections → Messaging → Add Telegram**. For an installed plugin, choose **Set up** or **Details**. To allow reads, turn on **Collect new messages** in **Details**, then choose **Ask every time** (default), **Ask once per chat** or **Always allow**. Turning it off resets the read permission. Results may reach the model and be saved in chat. Scheduled tasks cannot use Telegram.
  - **Telegram** uses a dedicated bot. Guide the user through BotFather and pairing in Connections. Never ask for a token or pairing link in chat. Only the paired private chat can start requests. Approvals stay in Unswitch. Group, channel and Secretary Mode reads require optional collection. See `references/settings-map.md` for the limits.
- **A meeting link was created but nobody received an invitation**
  - Connect Google Meet, Microsoft Teams or Zoom separately in **Connections** through Composio. Creating a link alone does not send calendar invitations. Use a connected calendar that supports guest invitations, or ask to send the attendee link to a specific destination. Check the time zone, account and recipients before approval.
  - A Google Meet link uses restricted access by default. Teams requires a work or school account. Only share Zoom's attendee link. Never request a host link. See `references/settings-map.md` for transcript, recording and messaging limits.

- **Setting up another computer or repairing an existing connection**
  - Sign in to the same Composio account. Unswitch checks for existing accounts at startup, on sign-in, and before connecting an app. Local approvals stay on each computer. Use **Add account** only for a different account.
  - If a sign-in expired before you finished, choose **Connect** again for a fresh link. After signing in, return to Unswitch. If the app was off, choose **Turn on** to enable it or **Keep off** to leave it disabled.
  - Open **Connections → app → Details → Refresh**. If an account still shows **Inactive** or **Needs attention**, **Reconnect** checks existing accounts again. Unswitch checks for existing accounts before opening a sign-in page. If no tab opens, use **Open the sign-in page** or **Open Composio Connect** when offered. Repair the affected account in Composio if prompted. If verification fails, retry the check. Other active accounts remain usable when selected explicitly.
  - If Composio already has duplicate entries, verify which one is in use before managing them in Composio. Unswitch does not delete them or copy permissions between them.
  - A file permission error alone does not establish that a sign-in expired. Confirm the intended account has access to that file. Never suggest switching accounts or sharing a private file just to bypass a denial.
  - After repairing Google Sheets, refresh the accounts and retry with the intended account selected. In the same chat, Unswitch checks prior workbook access before using a default account. If it cannot verify the previous account, confirm the intended one with the user.
- **Creating a scheduled task from a conversation:** Users can turn any conversation into a reusable scheduled task by clicking the calendar-clock icon in the chat header, opening the chat's `...` menu → **Turn into scheduled task** (or asking in text/voice). Unswitch analyzes the chat under **Chat model permissions**, falls back to local messages if private data cannot leave the computer, and lets the user review/edit everything before saving.
- **Scheduled task could not create a podcast, standup act, or song (or use Visuals, Garmin, Oura, HTTP requests, or Manage schedules):**
  - *Why:* Scheduled tasks run unattended under a separate safety switch list, and **Podcasts**, **Standup Comedy**, **Music Generator**, **Visuals**, **Garmin**, **Oura**, **HTTP requests**, and **Manage schedules** are **off by default** in scheduled tasks. For **Garmin** and **Oura**, read consent also defaults to **Ask once per chat**, which pauses automatic scheduled runs until reads are allowed without asking.
  - *How to fix:* Tell the user to open **Connections → Scheduled task access → Tools** and turn on **Podcasts**, **Standup Comedy**, **Music Generator** (or the needed capability). For **Garmin** or **Oura**, also set its scheduled read permission to **Always allow** (in **Connections → Scheduled task access → Tools** or under **Skills & Plugins → Garmin Connect / Oura Ring → Details**, where **Health data reads in chat** can also be switched between **Ask once per chat** and **Allow without asking**). For **Podcast**, **Standup Comedy**, or **Music Generator**, also remind them to verify the plugin is turned on under **Skills & Plugins**, that their shared ElevenLabs key is saved in **Settings → Voice** (required for Standup Comedy and Music Generator, and for hyper-realistic Podcasts; Music Generator also requires a paid ElevenLabs plan), and to check its ElevenLabs **Sensitive data check** under **Skills & Plugins → `<Plugin>` → Details**. After updating the switch, they can test right away with **Run now** on **Scheduled tasks**.
- **Scheduled task stopped with "Needs approval" or timed out:**
  - An automatic run stops at the first decision it needs. Open the latest **Needs approval** card in the chat or **Scheduled tasks**. If the permission can be saved, select the checkbox and click **Save permission**. Reads, models and voices all offer it. Otherwise the card says why, or asks to connect the account. If the card is from before Unswitch last restarted, run the task again to get the checkbox back. The card shows where it applies and links to the setting for revocation.
  - For a Google Slides lookup, **Always trust sending data to Google Slides** covers all Slides accounts in chats and enabled schedules. Reads and edits have separate permissions. This choice does not replay the lookup. To change it later, open **Connections → Google Slides → Details → Sensitive data check**.
  - Choose **Run manually now** on the card or **Run now** in **Scheduled tasks** to try again immediately. Use a manual run for web approvals, expired reviews and one-time decisions. A spoken answer never saves permission. Recommend a manual first run to catch macOS folder or app prompts. Timeout cards show the stage that held up the run. Adjust the per-task timeout in **Scheduled tasks** for slow jobs.
- **Scheduled task is paused and asks to choose a project:**
  - *Why:* The project originally assigned to that task was deleted, so Unswitch pauses the schedule until a destination is chosen.
  - *How to fix:* Edit the task under **Scheduled tasks**, choose a **Project** (or **None (main chat list)**), save, and re-enable the task.
- **Adding more than one mailbox or calendar**
  - Open **Connections → IMAP / SMTP** for email. Gmail uses a Google app password on eligible accounts. Outlook uses Microsoft sign-in on supported installations.
  - On a supported Mac, **Connections → Mac Calendar** uses accounts in Apple Calendar. Add missing accounts under **Calendar → Add Account**. Select **Choose Mac calendar**, allow full calendar access, select a writable calendar and choose **Connect**. Confirm the calendar and account on the Mac. Choose **Add another calendar** to connect more. macOS manages sign-in.
  - **Mac Calendar** has its own read and change permissions. List connected calendars or check events by date. Create, edit or delete individual personal events. List the event first for an edit or deletion. Handle invitations and recurring event changes in Apple Calendar.
  - Open **Connections → CalDAV → Calendar provider** and choose the provider. Keep setup inside CalDAV. Never send users to Composio or ask them to register an OAuth client for this flow.
  - **Google Calendar** fills in the primary calendar address from the Google or Workspace email. Sign in directly with Google on the host computer. Google rejects app passwords for CalDAV. If the publisher hasn’t enabled sign-in, the address can still be copied. Create new events in Google Calendar because its CalDAV server lacks the required overwrite protection.
  - **Outlook** needs a public HTTPS DavMail site from the user’s organization. Enter the site and email and Unswitch fills in the calendar path. Use only a gateway password. Never enter a Microsoft password. Without a gateway, Outlook has no native CalDAV address. Delete events in Outlook because DavMail skips version checks on deletions.
  - Apple accounts appear under **iCloud Calendar**. Fastmail and Yahoo fill in the server address. For Nextcloud, enter the site and a username if it differs from the account email. Follow the provider link to create an app password.
  - Under **Other CalDAV server**, enter the provider’s hostname for automatic discovery on that HTTPS host or paste the exact CalDAV URL. Never guess a server from an email address or ask for passwords in chat.
  - Label each account and use that label in requests. Choose **Add another account** for a different address. See [Connections](references/settings-map.md) for setup and account permissions.
- **Emailing a generated podcast or document (including from a scheduled task):**
  - *Why:* Unswitch can attach files you uploaded and artifacts created in the same chat (generated podcasts and Word, PDF, Excel, or PowerPoint files, up to 20 MiB total) via Gmail and direct mail (**IMAP / SMTP**, **iCloud Mail**, **Proton Mail**, **Yahoo Mail**), and upload them to **Google Drive** or **OneDrive** (downloaded email/Drive attachments can also be uploaded to Google Drive or OneDrive behind a one-time folder-audience review card, while automatic email forwarding of downloaded attachments stays blocked). Outgoing emails ask for approval by default. Local podcasts are saved as compact MP3s (~0.72 MB/min, so even a 15-minute episode fits well under 20 MiB), and any oversized legacy WAV podcast is automatically converted to MP3 before emailing.
  - A recipient exception can cover an in-chat decision. Sending still requires confirmation on the computer running Unswitch. Use **Run now** to complete a scheduled task while present. **Always trust** skips content review for the service. Recognizable credentials remain blocked. For Outlook attachments, download the file from the chat and attach it in Outlook.
- **Find the link behind an email button**
  - Read the full message in the original account. An inbox preview can show just the button label. Check the links in the message for the matching destination. Only open the link if the user requested that step. If the full message lacks a usable URL, say what you could read and avoid guessing why the link is missing.
- **Navigate in Hosted Browser**
  - Choose **Take control** to see Back, Forward, Reload and the editable address bar. Type a public address and press Enter or **Go**. Check the displayed site before choosing **Allow and open**. Choose **Always allow & open** to remember this exact site in future sessions.
- **Hosted Browser is paused or the live view has disconnected**
  - Switching away during **Take control** pauses manual control so background input is ignored until you choose **Take control** again. Assistant browsing continues across tab or window switches while a chat turn is running and still pauses for approvals. Returning to the same live session shows the current page without reloading it. Use **Show Hosted Browser** if another window has the view.
  - While paused, you can allow trusted sites, choose **Take control** or **Take control & reload**, or resume the assistant when available. Reloading may clear unsaved entries.
  - **Reconnect** requests the current view again. Check the page and permissions before retrying an action that timed out.
- **Choose a model when Hosted Browser starts**
  - When Gemini Helium is available, Unswitch may recommend it once as a new session opens. Choose **Switch to Helium** or say Yes to continue the task with Helium in this chat. The provider shown can receive chat history and tool results under your sharing rules. You can change the model again in the chat picker.
  - Choose **Keep current model** or say No to continue browsing with your current model. Either choice leaves your default model and browser permissions unchanged. Local-only chats stay local.
- **Reduce prompts in Hosted Browser**
  - **Always allow access** covers the site. A link can still trigger a privacy check because the page can read the whole address, including IDs after `#`. To allow future links with private data, check **Always allow opening private links** for the displayed site and click **Open page**. A spoken Yes opens the link once.
  - This saves only the exact site. You can add or remove **Open private links** under **Settings → Browser → Site permissions**. Only choose it for a site you trust with private information in future links. Detected secrets or a private identifier in the site name can still require review. Typing, form submissions, uploads and third-party resources have separate permissions.
  - To fill several fields, check **Allow typing for this chat** on a typing approval card and click to approve. You can also turn it on or off under **Session permissions** in the live browser. It covers ordinary text on approved sites in this chat, including after you stop and reopen the browser. Sites can read text as it is entered.
  - Submitting a form, sharing sensitive text and uploading files have separate checks. Passwords require manual control. To revoke the chat permission after closing the browser, go to **Settings → Browser → Typing permissions by chat** and choose **Remove**. Existing site and session permissions stay separate.
  - On an approval card or under **Session permissions** in the live panel, choose **Allow actions for this session**. The assistant can click, drag custom widgets or calendars, type, press keys and submit forms on approved sites. Passwords, uploads, new destinations, cross-origin frames and detected sensitive actions still require manual control or separate review. A spoken Yes approves only the current action.
  - To reuse permission on one site across chats, choose the option to always allow routine actions on the card for a click, drag or form submission. You can also switch on **Routine actions** for the current site in the live panel. This covers ordinary typing and routine form submissions. **Upload images** is a separate choice on the image upload card. It covers images from chats on that exact site. Other files, and forms that belong to another site, still ask each time. Standalone Enter and shortcuts act on the focused control, so you can approve them once or for the session. Check the displayed site carefully. A subdomain or a switch between HTTP and HTTPS needs its own approval.
  - To let this page load content from other sites across chats, select the resource option on the opening card and check **Always allow site resources**. You can also choose it under **Session permissions** or when reviewing blocked sites. Other sites may receive data. This does not approve opening them directly.
  - **Stop** ends session permissions. Remove a saved choice under **Settings → Browser → Site permissions**. Permission to open the site and permission for that site to load third-party content are separate.
- **A Hosted Browser page is still connecting, blank or missing styles before sign-in**
  - Check **Session permissions** for the current site. If scripts or other page requests are blocked, **Allow site resources for session** lets the site load them together. If **Resources allowed** is already shown, you don’t need to grant it again.
  - Allowing resources covers future requests. On a page that’s safe to reopen, use **Reload page** to retry earlier requests, including on routes after `#`. With a one-time link, check whether the action went through before trying again.
  - If **Opening another site needs approval** appears, expand **Review blocked sites** and check the destination. Only choose **Allow for session** if you trust that exact site. A loading message alone doesn’t mean a site was blocked.
  - Under **Take control**, blocked scripts and styles appear above the page. **Allow & reload** grants the listed site access for this session and reopens the page. Check the domain first. Unsaved entries may be lost.
  - Open **Review blocked sites** to see which origins requested stylesheets, scripts, fonts or images. Choose **Allow for session** or **Always allow** for an origin you trust. **Always allow & reload** also retries the page. Web Policies and connector blocks still apply.
  - Choose **Reload page** (or **Take control & reload**) before entering information. This reopens the current address without resubmitting a form. Unsaved entries may be lost.
- **Attach photos and files to a site**
  - Attach files in chat and ask the assistant to upload them. Review the site and filenames for each batch. The website can read them immediately. Check upload completion before submitting.
  - To choose files directly, select **Take control**, click the site's upload button, then **Choose files** above the page and **Upload**. Use up to 10 nonempty files and 12 MiB total per batch. A site may limit the selection further. Use a file picker on the main page.
- **Manage permissions and saved logins in Settings → Browser**
  - **Allow site resources** lets an approved site load third-party content and send requests to other sites in future sessions. It does not grant access to the parent site. Web Policies and installed connector blocks remain in effect.
  - **Always allow access** permits pages and resources from an exact site in later supervised sessions. **Allow AI typing** separately permits filling ordinary fields across the site, including text from private chat context. Websites can read changes immediately. Choose **Routine actions** to include clicks, drags and routine submissions on that site. Uploads and sensitive entries still need review. Remove a permission to stop reusing it. Permanent choices in chat and voice mode require clicking the on-screen control.
  - **Cookies and site data** keeps cookies, including session cookies, in the encrypted vault. Hosted Browser also saves local and session storage for approved HTTPS pages and restores it only on the same origin. This can keep you signed in across chats. Sites can expire a login or ask for verification.
  - Sign out on the site or choose **Clear site data** for one site and its subdomains, or **Clear all site data** for every site. Save your work before choosing **Stop and clear site data**. Passwords and permissions are managed separately.
  - Under **Saved logins**, add a username and password for an exact HTTPS site, replace them with **Edit**, or choose **Delete**. Logins live in the encrypted vault. During **Take control**, focus the appropriate field, click the key icon, check the site and select **Fill username** or **Fill password**. You submit the sign-in yourself.
- **Paste into Hosted Browser during sign-in**
  - Choose **Take control**, check the address, click the site's field and paste with Command+V or Ctrl+V. On a phone, tap the site's field, paste into the masked input below the page and tap **Insert**. The arrow also presses Enter.
  - Paste sends plain text to the focused field in the disposable browser. Never put passwords or codes in chat. If the view pauses while switching to a password manager, choose **Take control** again. Finish sign-in before choosing **Hand back**.
- **Plugin unavailable in chat (Podcast, Standup Comedy, Music Generator, Visuals, Garmin Connect, Oura Ring, OpenBudget, Telegram, Computer Use & Fast-Forward, Hosted Browser):**
  - *Why:* **Podcast** and **Visuals** are on by default, while **Standup Comedy**, **Music Generator**, **Garmin Connect**, **Oura Ring**, **OpenBudget**, **Telegram**, **Computer Use & Fast-Forward**, and **Hosted Browser** start off and require explicit opt-in or setup (for example adding your shared ElevenLabs API key once in **Settings → Voice** for **Standup Comedy** and **Music Generator** — neither uses local Kokoro voices, and **Music Generator** requires a paid ElevenLabs plan — signing in, adding a Garmin key, installing `agent-desktop`, granting macOS permissions, or verifying hardware virtualization and the browser VM image for **Hosted Browser**).
  - *How to fix:* Open **Skills & Plugins**, turn on the plugin, and open **Details**. For **Hosted Browser**, enabling the plugin automatically downloads verified Alpine/Chromium packages in the broker and assembles the Browser VM image inside an offline OS sandbox (no terminal commands required); open **Details** to view live setup progress, confirm hardware virtualization (`HVF` on Apple Silicon Mac or `/dev/kvm` on Linux/WSL 2), cancel/retry setup, or remove the image. The browser enforces **Web Policies** and installed connector protections. Choose **Take control** or **Stop** at any time. Session replay, WebSockets and downloads remain unavailable. For **Computer Use & Fast-Forward**, adding the plugin opens **Details** and automatically asks once on this computer to enable both **Computer Use** and **Fast-Forward** together (staying off if declined), then walks through the platform **Setup guide** (`agent-desktop` CLI verification across macOS, Windows, and Linux; macOS Accessibility, Input Monitoring, and Screen Recording permissions + **Show Unswitch.app**; Windows/Linux desktop session checks; and live **Test hotkey** verification). Computer Use starts read-only. Physical input requires a separate choice. Detected sensitive actions require confirmation on the host every time. An optional **Escalation model** can be named alongside the primary model. Local-only chats stay local.
- **Memory suggestions**
  - Inferred facts and behavioral preferences stay out of active memory until accepted. Automatically noticed facts expire within 90 days. Undated tasks normally expire after 30 days. A chat that has read untrusted material cannot supply background memories.
- **What Live Desktop shares and how to stop**
  - Experimental **Live Desktop** streams to Google. It is off by default and separate from ordinary Computer Use and local microphone transcription. On a Mac or Windows computer with a Google Gemini API key, open **Skills & Plugins → Computer Use & Fast-Forward → Details**, choose **Full control**, enable **Live Desktop (experimental)** and confirm on that computer. It is unavailable on Linux. **Ask by default** is incompatible with Live.
  - Start from **Voice Mode → Live Desktop** in a browser on that computer. Paired phones, external chats, local-only chats and schedules are ineligible. Opening setup stops ordinary microphone listening and playback. Select whole apps or choose individual windows. Every tab in each selected window is included. Each session needs fresh consent. Earlier testers may need to re-enable Live on the host. Sharing a browser can expose other tabs, including private mail even when delegation is off.
  - Unswitch selects **Gemini Live 1** automatically for microphone audio, selected app names, up to one image per second, window and tab titles, visible and off-screen text, field values and action results. It can read, click, type and press keys in selected apps without asking each time. Close sensitive windows before starting.
  - Two optional transfers start off each session. The desktop selection does not restrict the connected accounts or files available to delegated tasks. Delegation lets **Gemini Helium** receive a task proposed by Live, a screenshot if requested, tool descriptions and results from permitted sources such as connected apps and shared files. It skips earlier chat messages, desktop control, memory and schedules. Sharing delegated answers with **Gemini Live 1** separately permits answers that pass privacy checks. Otherwise Live gets only the status and you can read the answer in chat. Ordinary chat **Always trust** cannot authorize either transfer.
  - A native red indicator stays visible outside the browser, including during pauses. If the indicator or global **Esc** key is unavailable, Live cannot start. **Mute** stops microphone sharing. **Pause** suspends streaming and actions. After five minutes without detected speech, choose **Resume** to continue. **Stop** or hardware **Esc** ends sharing. Losing the initiating tab stops the session on disconnect or after a short timeout.
  - Review delegated requests in the tab that started Live. Click a button to approve or decline. Spoken replies cannot approve these requests. Other tabs and paired devices see only the review status.
  - Removing or replacing the saved Google key ends even a paused session. If Unswitch cannot confirm a control within four seconds, it tries to end Live. The session can last up to ten seconds after its last renewal. Press **Esc** on the host if the indicator stays visible.
- **Live Desktop cannot see a window or finish an instruction**
  - Check the apps selected for this session. A minimized Excel workbook can still appear under running apps. Ask Live to bring it forward and select cells by address, such as B7 and D9. For a request like “select the odd numbers,” name the range and keep it visible. If Live cannot match an address to a single accessible cell, it skips that click. Check the address and bring the cell into view.
  - If Live cannot verify a target, leave permissions unchanged. Check which cells are already selected, then select the remaining cells or use the control yourself.
  - Confirm each session on the host. Live blocks detected sends, deletions, payments and posts. Complete those steps and unidentified controls yourself. Detection can miss actions. Press **Esc** to stop.
  - Delegated tasks keep their own permissions. Audio and video pause for review. Only the initiating tab can show and answer the full request. Other devices see the status. The task and answer remain in chat.
  - On Windows, keep part of the window in view. Live pauses its picture when a window is fully covered, when the screen is locked, and when an app runs as administrator or does not let Unswitch check for password fields.
  - Live follows the selected window you are using. Bring the page you mean to the front, or ask Live to look again.
  - Windows can click a verified drawing surface and type by position when the focused field is verifiably writable. If the control cannot be checked, finish the step yourself.
  - When Live types into a formatted box that already has text, such as a chat box or document, it adds to it. To replace the text, ask Live to select everything first.
  - For Chrome, name the destination tab. Live uses verified browser tabs and keeps the Unswitch tab protected. If two titles match, identify the window or choose the tab yourself.
  - Check the latest step in the Live bar. After stopping, expand **Live Desktop activity** in chat for recent actions and errors. If a tab changed, ask Live to check the current tabs. If Gemini never called a tool, Unswitch received no action to run. Check for a specific permission warning before changing Settings.
  - Chat keeps the last 80 action types, times and outcomes per Live session. Recent speech transcripts stay in memory in the initiating tab until reload or sign-out.
  - To copy data between Chrome tabs, name both tabs and the fields to fill. Live can read visible text and fill verified fields directly. Check the destination before submitting. With sending enabled, Live can submit without asking again.
  - To use a connected app through Unswitch, enable delegation when starting the session. Normal tool permissions still apply. A proposed task is labeled in chat and cannot grant approval or supply a trusted address on your behalf.
  - Speak over Gemini to interrupt it on browsers with supported echo cancellation. You can also tap the orb or press **Space** to stop playback.
  - If Live pauses because of a slow connection, repeated steps or a step limit, check what already changed. Choose **Resume** and say what remains to be done.
- **Computer Use or Live Desktop feels slow**
  - Open **Skills & Plugins → Computer Use & Fast-Forward → Details** and choose **Show timings** under **Computer Use speed**. It lists typical and slow times for each step since Unswitch started. **Save file** exports durations and tool names, never text, titles or app names.
- **Connecting accounts or finding missing transactions and holdings with OpenBudget**
  - If **Needs setup** appears without sign-in controls after an update, reload the Unswitch tab and reopen **OpenBudget → Details**. You can keep the plugin installed.
  - Add **OpenBudget** under **Skills & Plugins** and open **Details → Link or manage accounts**. Link US banks, cards, brokerages or retirement accounts in OpenBudget. A subscription is required after the trial. Check [plans](https://www.openbudget.sh/pricing) for limits.
  - Return to **Details → Sign in to OpenBudget** on the computer running Unswitch. Use the same OpenBudget profile. No developer keys or manual server setup are needed. Never request credentials in chat.
  - If OpenBudget stops answering or asks for sign-in while connected, choose **Sign in again** in **Details**. The current sign-in keeps working until the new one finishes. Then choose its read permissions again. Removing the plugin is not needed.
  - Ask which accounts are linked, then try a transaction query. For missing activity, check the profile, sync, account and date range. Report incomplete pages. Do not broaden a rejected filter.
  - **Investor** is required to read investment holdings, activity and categories. Use investment activity for trades and dividends. An empty bank search cannot establish whether trades occurred. Distinguish linked positions from manually added assets. Option details depend on the institution. Prices update periodically.
  - Choose **Ask every time** (default) or **Always allow** separately for accounts, balances and bank transactions and for investment reads. Each choice applies to the whole profile, including future accounts. Existing account permissions do not grant investment reads.
  - Listing balances, selecting calendar dates and paging through holdings use the saved read choice. If a lookup could send private values such as account IDs, the card shows the outgoing filters. **Always trust** saves permission to send filters to this OpenBudget profile for both bank and investment lookups, including enabled schedules. Review or revoke it in **OpenBudget → Details → Sensitive data check**. Each read group still needs its own permission.
  - With **Connections → Scheduled task access → Tools → OpenBudget** enabled, scheduled tasks can use each group set to **Always allow**, or choose **Always allow** in that row for schedules only. Looking up an account first requires the account permission too. Disconnecting resets read permissions, filter trust and scheduled access while preserving links and the subscription in OpenBudget.
- **Connected app is unavailable, read-only, or keeps asking before acting:**
  - *Why:* An app must be connected, enabled and permitted for the requested action. A scheduled task also needs scheduled access.
  - *How to fix:* Open **Connections → app → Details**. Check **Reads**, **Changes** and **Sensitive data check**. With **Ask by default**, look under **Exceptions by account** to see which changes skip review. **Always allow** on a card covers later matching changes in every chat. For scheduled tasks, choose it on the task’s own card. A permission saved before this update can show one more **Allow this request?** card: tick **Always allow these changes** there once. Scheduled runs still stop at mail, calendar and hosted app changes. For example, allowing **Save drafts** in IMAP / SMTP leaves sending and marking messages as read subject to review. For scheduled runs also check **Connections → Scheduled task access** and any setup message beside the switch.
- **Adding or fixing another app not in the main Connections list (such as Mercury, Linear, or GitHub):**
  - *Why:* Additional Composio integrations live under **Connections → Other apps** and are adjusted directly on that row's **Remove** button, permission dropdown, or **Connect & permissions** dialog (there is no **Details** page for Other apps). Unverified Other apps use **Ask first** or **Off** plus **Sensitive data check** (**Ask first** / **Always trust**): when a chat already read private data (such as an attached PDF or another app), approval cards offer click-only **Always trust sending data to `<app>`** (saving **Sensitive data check = Always trust** without granting standing write access), and on non-destructive calls the user can optionally tick **Allow `<app>` for this conversation** (click-only, revocable under **Connections**; sends, shares, deletes, lasting rules, new chats, and schedules still ask). Already-connected apps skip duplicate OAuth links, and duplicate accounts show a **Clean up in Composio** warning. If a legacy entry is set to **Read only**, Unswitch blocks its unverified tools until switched to **Ask first**.
  - *How to fix:* When signed in to Composio, use `composio_find_app` to verify whether Composio supports the app and surface the interactive setup card, or guide the user to **Connections → Other apps** to open **Connect & permissions** (to change **Sensitive data check** or inspect active conversation grants), switch the row's dropdown from **Read only** to **Ask first**, open **Clean up in Composio** (`connect.composio.dev`) if duplicate connections exist, or click **Remove** / **Remove connection**. If Composio is not signed in yet, have them sign in to Composio first under **Connections**.
- **Web search, website reading, or HTTP request paused:**
  - *Why:* Unapproved searches or page visits pause for permission; custom **HTTP requests** always require one-time approval and therefore stop unattended scheduled runs.
  - *How to fix:* Select a one-time, exact, or whole-domain/all-search scope right above the decision buttons (in either text chat or Voice Mode) before clicking to approve, or manage saved search queries and allowed sites/domains under **Connections → Built-in connectors** (**Web search** and **Website reading**).
  - A website grant covers the chosen scheme, host and port. A private value in a path or query can require a separate review. When only the domain can be saved, the current sensitive transfer is approved once. Avoid saving a private hostname.
  - A successful approval permits a request. Check the returned status and content before claiming the page was read. For HTTP 404 or 410, report the unavailable address and search for a working source if alternatives fit the request. An interactive verification screen can require **Hosted Browser**.
- **Voice Mode used local voice (Kokoro or device voice) instead of ElevenLabs:**
  - *Why:* Approval prompts always speak locally. Replies containing private or sensitive context switch to local voice (`Local voice · Privacy`) when ElevenLabs **Sensitive data check** is set to **Ask first**; once a reply switches locally for privacy, the rest of that reply stays on local voice, and the next non-private reply resumes ElevenLabs automatically. Voice Mode also shows an explicit fallback notice and switches to local speech if the stored ElevenLabs API key cannot be verified (`Local voice · Key unavailable`) or a spoken reply is rejected by unverified-reply checks (`Local voice · Unverified reply`), rather than reporting **ElevenLabs · Streaming**.
  - Recognizable credentials keep playback on the device, even with **Always trust**. Remove credentials before requesting cloud speech.
  - *How to fix:* For other privacy fallbacks, click **Always trust ElevenLabs** in Voice Mode (when shown) or open **Settings → Voice** and set **Sensitive data check** to **Always trust**. For **Key unavailable**, re-enter and test your ElevenLabs API key in **Settings → Voice**.
- **Reading, downloading, or uploading email and Drive attachments**
  - To analyze contents without saving, use the built-in attachment reader on up to ten supported files from one account (local file bytes are discarded after extraction). To keep an original, use the built-in download tool to save it in chat (up to 20 MiB).
  - To save an uploaded or downloaded file in a requested shared folder, including a locally synced Drive folder, use `files_save_artifact` with the original chat `file_id` and a new absolute path with the same extension. **Ask me before each change** works for this. Keep the folder's existing permissions.
  - Each copy can be up to 8 MiB for PDF, JPG/JPEG, PNG, DOCX, XLSX or PPTX and 2 MiB for UTF-8 TXT, CSV or TSV. Active content, macros, embedded files and external data are blocked. XLSX, CSV and TSV copies must be free of formulas.
  - Some Office files include external links, Word fields, custom XML or binary printer settings. If Unswitch cannot verify the file, keep the original available in chat for manual download. Changing folder permissions won't help.
  - For a requested cloud upload, use `google_drive_upload_chat_file` or `onedrive_upload_chat_file` after reviewing the destination account and folder on a one-time card. Automatic email forwarding of downloaded attachments stays blocked.
  - For Gmail, Outlook and Google Drive, open **Connections → app → Details → Temporary downloads** for the verified account. Composio stores a temporary copy in Cloudflare R2 for 24 hours. **Ask first** reviews the batch, **Allow** skips the storage prompt, and **Block** prevents this route. Read permissions and private data checks still apply. Unswitch cannot delete the remote copy early.
  - For a hosted account without verified routing or if temporary storage is unwanted, open the file in the original app, then attach it manually if appropriate. Direct mail can read and download attachments without Composio. Never fetch a signed link via a web tool or install a parser for these reads.
  - If a download stops with a `link-path-…` code, Unswitch rejected the temporary link before fetching the file. Open the original in the provider app. For troubleshooting, share only the error code. Keep the temporary URL private.
- **Filling out a PDF without changing its layout**
  - Use the original PDF in this chat or a shared folder. Follow the PDF skill's `forms.md` guide to inspect fields and printed blanks, then return a filled copy in chat. The original stays unchanged. Filled and attached PDFs can be previewed page by page in the side panel or downloaded as a copy.
  - Hybrid AcroForm + XFA forms with standard fields (such as official IRS PDFs) are saved as clean standard PDF copies without XFA. If a PDF is signed, encrypted, dynamic XFA without standard fields, or contains unsupported active scripts, ask for an unsigned, unlocked standard PDF. Never rebuild the form from extracted text.
- **Excel calculations appear as text**
  - Use `create_spreadsheet` with `formulas` for live calculations and `formats` for percentages or dates. See the `xlsx` skill for examples. Formula strings in `rows` stay literal. The chat preview shows the expressions and Excel calculates them on open.
  - For a requested shared folder, save the new workbook with `files_save_artifact`. **Ask me before each change** supports this. Keep the current permissions and the requested Excel format.
- **A shared folder stopped working after a restart**
  - Open **Settings → Privacy and security → Folders on this computer**. Find the folder by its full path and choose **Check access**. If Unswitch asks for confirmation, verify the path and permissions on the computer running Unswitch before confirming. This keeps the current chat and scheduled permissions.
  - If the folder moved or was replaced, or access is off, review the new location before removing the old entry and sharing the folder again.
- **Cannot read or save a local file on the computer (including PDFs):**
  - *Why:* Unswitch reads PDFs attached in chat, downloaded into a chat, or stored in shared folders and **iCloud Drive** inside an offline sandboxed document worker (up to 20 MiB per PDF). On pages without selectable text, offline English and Portuguese OCR can read up to four scanned pages per call. Check numbers and names against the original. For host folders, Unswitch can only open folders you explicitly share, and **Read only** folders cannot be modified; scripts, executables, and dotfiles cannot be written on the host.
  - *How to fix:* For host folders, open **Settings → Privacy and security → Folders on this computer** to share a folder or switch its mode between **Read only**, **Ask me before each change**, and **Allow changes without asking**. Ask for an unlocked copy of a password-protected PDF. If a scan remains unclear after the OCR steps above, ask for a clearer copy.
- **Chat paused before sending private context to the AI model:**
  - *Why:* **Chat model permissions** ask before sending saved memory, app/MCP data, local files/notes, or sensitive data to a model provider unless allowed.
  - *How to fix:* Click **Manage chat model permissions** on the approval card or open **Connections → Chat model permissions** (or switch to a local on-device model under **Settings → Model**).
- **"Possible password or key found" stopped a request:**
  - *Why:* Before each request to an online model, Unswitch checks everything it would send: the new message, attached files, earlier messages, replies and tool results, memory, instructions and tool descriptions. **Always trust** does not turn this check off. The card names the part that matched and never shows the text.
  - *How to fix:* For text in the chat, choose **New chat** (*Nova conversa*, *Нов чат*). Your request is waiting in the message box, so remove the password or key if it is there and send it again. For a saved memory, open **Memory**, edit it, then choose **Try again**. For saved instructions, edit the project, personality or custom skill first. For a connected tool, turn it off in **Connections**. For a scheduled task, open **Scheduled tasks**, edit its instructions if they hold the text, then choose **Run now**. Each run there starts a new chat.
- **Memory is paused or not saving notes:**
  - *Why:* Global **Memory** may be off, the current chat may have **Don't remember this chat** enabled in its options menu, or **Memory** may be turned off under **Connections → Scheduled task access**. Pending preferences or tool-assisted notes appear under **Suggested to remember** in chat, **Memory**, or **Projects → `<Project>` → Memory** until you click **Save**. (Automatic post-turn extraction is also off in scheduled tasks.)
  - *How to fix:* Check **Memory** (including **Suggested to remember**), the chat's `...` menu, or **Projects → `<Project>` → Memory**; for scheduled tasks check **Connections → Scheduled task access → Tools → Memory**.

## Reference guides for complete details

Load these reference files with `load_skill` whenever you need exact toggle defaults, permission matrices, or bilingual screen names:
- `permissions-and-schedules.md` — Scheduled-task defaults (`Scheduled task access`), connected app permissions, built-in web connectors, chat model permissions, plugins, and file/note boundaries.
- `settings-map.md` — Menu pages and **Settings** sections in English, Brazilian Portuguese and Bulgarian, with details on **Connections**, **Skills & Plugins** and **Projects**.
