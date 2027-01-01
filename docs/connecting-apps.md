# Connecting Apps & Custom MCP

Unswitch separates everyday app connections (built for non-technical users) from direct Custom MCP servers (built for developers and power users).

Use **Connections** to search by app, account or purpose. Search stays on this computer. **Connected** shows enabled connections, and **Messaging** and **Meetings** both include Microsoft Teams. Clear your search to discover more services under **Other apps**.

**[Live Desktop](memory-and-voice.md#live-desktop) has separate sharing permissions.** For example, if you share Chrome on your computer, Google Gemini can see mail in its tabs even if the Gmail connector is off. Enabling delegation lets Gemini Helium use connected tools under their existing permissions. A second choice controls whether eligible answers go back to Gemini Live. Both choices last for one session.

### Messaging on this computer

Choose **Connections → Messaging → Add Telegram** to chat with Unswitch through a dedicated bot. Telegram is unavailable in scheduled tasks.

#### Telegram

1. Send `/newbot` to [@BotFather](https://t.me/BotFather). Use a dedicated bot without a webhook or another polling client. Enter its token only in the Telegram connection panel. Unswitch saves it in the encrypted local vault after pairing.
2. Choose **Get pairing link**. Keep it private. Whoever uses it can control Unswitch as the paired user. Open the link with your own Telegram account and tap **Start** within five minutes. Return to Unswitch, select **Finish pairing**, and verify the paired user. If anything looks wrong, disconnect and revoke the token with BotFather.
3. Keep Unswitch running and text the bot privately. Only direct, unforwarded texts from that account received within five minutes can start requests. Use `/new` to start a new conversation. Prompts go to your configured model. Saved chat permissions apply, including actions you previously allowed. Computer Use and the code workspace are unavailable. Reviews, including sensitive replies, happen inside Unswitch. If the local sensitive data reviewer is unavailable, even a routine reply needs approval. Requests time out after ten minutes. A text sent during a review starts a separate turn if it is still fresh. It cannot approve the pending action. Bot chats lack end-to-end encryption.

**Collect new messages** is off by default. Enable it only with permission from the participants. Add the bot to a group or channel or enable [Secretary Mode](https://core.telegram.org/bots/features#business-bots) in BotFather and select private chats in Telegram. What arrives depends on Telegram permissions and bot privacy settings. Ask “Which Telegram chats have new messages?” Unswitch keeps at most 100 new texts across these chats in memory for up to 24 hours. In **Details**, choose **Ask every time** (default), **Ask once per chat** or **Always allow** for reads. Approved content can reach your chosen model and remain in chat history. Turning collection off clears this buffer and resets the read permission. It leaves existing Unswitch conversations intact. The bot cannot import your personal inbox history.

### Bank accounts and investments

Add **OpenBudget** under **Skills & Plugins** and open **Details**. Choose **Link or manage accounts** to connect US banks, cards, brokerages or retirement accounts in OpenBudget. Then select **Sign in to OpenBudget** on the computer running Unswitch. Use the same OpenBudget profile. OpenBudget requires a subscription after its trial. Holdings and investment activity require the [Investor plan](https://www.openbudget.sh/pricing).

Choose **Ask every time** (default) or **Always allow** separately for account and investment reads. Each choice applies across the profile, including future accounts. Try “Which accounts have I linked?” or “What trades and dividends did I have last month?” See the [OpenBudget guide](../plugins/openbudget/README.md) for scheduling, missing data and disconnection.

### Built-in web search, page reading and Web Policies

Page and search approvals start with **Allow just this once**. In chat or on the voice screen, select a different scope and press the approval button to save it. A spoken **Yes** approves just the current request.

- **Website reads (`web_fetch`).** Choose **Always allow this exact page** or **Always allow reads on** the site shown. The latter covers every path and query string on that protocol, hostname and port, including in later chats with private context. Subdomains have their own permissions.
- **Web searches (`web_search`).** Remember the exact query or choose **Always allow all web searches**. The built-in search service can then receive future queries, including terms drawn from private chats. Opening a search result uses the website’s permission.
- **Sensitive addresses and searches.** An address or query that contains private information may offer only the public domain or search access for future reads. This sends the current private values once. Sensitive data checks continue on future requests. A private hostname requires individual review.
- **Custom HTTP requests (`web_request`).** Every custom HTTP request always requires a fresh one-time review showing the exact method, destination, headers and body.
- **Web Policies and standardized sensitive-data checks.** Under **Connections → Built-in connectors → Website reading** (also reachable via **Settings → Privacy → Web permissions**), you can configure explicit domain/site `allow` and `deny` rules, and connector protections automatically block raw web access to connected app domains unless explicitly overridden. Every external destination (each connected app, Composio tool discovery, built-in `web_search` / `web_fetch`, the selected chat model, Other apps, custom MCP servers, Podcast ElevenLabs, and Voice ElevenLabs playback) also includes a standardized **Sensitive data check** (**Ask first** by default, or **Always trust**). Setting **Always trust** skips all sensitive-data checks for that destination while keeping all non-disclosure permissions intact. Under **Ask first**, structural secret checks and the optional local `Qwen3.5-4B` reviewer inspect outgoing requests semantically, and you can save trust for a verified destination by clicking its on-screen control (and revoke it anytime in Connections, Settings, or the plugin’s settings panel).

Open **Connections → Built-in connectors → Web search** or **Website reading** to inspect, add or revoke each saved permission. Removing a permission stops queued requests using that grant. Restoring it lets you make a fresh request. Both connectors are always available. **Settings → Privacy → Web permissions** opens the same controls. Saving an exact search or page keeps its text on this computer until you remove the permission, even if you delete the chat.

Open **Connections → Scheduled task access** to choose which apps and tools a scheduled task can use. Saved page, origin, query and all-search permissions apply consistently in interactive chats and scheduled tasks with that connector enabled. Computer Use stays off for all scheduled tasks. When an automatic task needs approval, it stops and shows the action under **Scheduled tasks**. Choose **Run now** to run it again in a fresh chat where you can review the action.

Turning a scheduled connector off cancels its pending permission. Turning it on again applies to fresh requests. Deleting a project pauses its tasks. Open each task in Scheduled Tasks, choose another project or the main chat list, and enable it when ready. Deleting a task prevents future runs. A run already underway can finish in its existing chat.

## Direct mail and calendars

Open **Connections** and choose **IMAP / SMTP** for email, **Mac Calendar** for calendars in Apple Calendar on a supported Mac, or **CalDAV** for calendar servers. You can connect multiple accounts from the same provider. Give each a label such as **Work** or **Home**. For mail and CalDAV, choose **Add another account** for a different address. Reconnecting the same email in the same connector replaces its settings. With multiple accounts, name the account when requesting a change.

### Email

Enter your email address. Unswitch fills in known Gmail and Outlook settings locally. For a work or school address on a custom domain, choose **Gmail / Google Workspace** or **Microsoft 365** under **Mail provider** if appropriate.

- **Gmail** uses a [16-character Google app password](https://support.google.com/accounts/answer/185833?hl=en). Turn on 2-Step Verification, choose **Create a Google app password**, then enter that password in Unswitch. Keep your regular Google password private. If your account cannot create app passwords, connect **Gmail** through Composio.
- **Outlook.com and Microsoft 365** use [Microsoft sign-in](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth) on the computer running Unswitch. Choose **Continue to Microsoft** and select the matching account. The mailbox must allow IMAP and authenticated SMTP. Direct sign-in requires a publisher-provided desktop app ID (`UNSWITCH_MICROSOFT_MAIL_CLIENT_ID`). If unavailable, choose **Outlook** through Composio for mail.
- **Other mail server** requires two public hostnames. Use IMAP over TLS on port **993** and SMTP over TLS on **465** or STARTTLS on **587**. Both servers receive your email address and app password. Check both names against your provider’s instructions before choosing **Test and connect**.

Publishers can enable Microsoft mail for everyone in a build. Register a public desktop application for organizational and personal accounts with the loopback redirect `http://localhost/microsoft/mail`. Request the delegated Exchange Online scopes `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access`. Set the public application ID as the `UNSWITCH_MICROSOFT_MAIL_CLIENT_ID` release variable or build environment setting. Keep client secrets out of desktop builds. The broker renews expiring access tokens on demand. Users sign in with Microsoft and never configure an OAuth client.

For direct IMAP mail, search or read the message before changing it. Moving a message to Trash requires a recognized Trash folder. Permanently deleting a message already there requires a separate confirmation.

### Mac Calendar

Use **Connections → Mac Calendar** on macOS 14 or later when the Mac calendar helper is available. This connection works with calendars in Apple Calendar on the computer running Unswitch. macOS manages sign-in. You don’t need a server URL, app password, OAuth client or Composio account.

1. If your calendar is missing, open Apple Calendar on that Mac and choose [Calendar → Add Account](https://support.apple.com/guide/calendar/add-calendars-and-calendar-accounts-icl4308d6701/mac). Select **Google**, **Microsoft Exchange** for Outlook, or your provider. Sign in and enable Calendars.
2. In **Mac Calendar**, select **Choose Mac calendar**. macOS may ask for [full access to all calendars](https://developer.apple.com/documentation/eventkit/accessing-the-event-store). The picker shows calendar names, accounts and whether each calendar is writable.
3. Select one writable calendar and give it a label if you like. Choose **Connect**. Check the account and calendar in the confirmation on your Mac and choose **Connect** there too. Repeat with **Add another calendar** for each calendar you want to use, including calendars on the same account.

Ask to list connected calendars or check events for a date range. You can create, edit and delete individual personal events. List events before editing or deleting one. If an event changes, list it again. In a chat, use Apple Calendar for meetings with guests and for repeating events. The **Calendar** page can change both. New invitations are sent from Apple Calendar. Changes sync through the calendar account and may be visible to anyone who shares that calendar.

Only the calendars you confirm are connected in Unswitch. **Mac Calendar** has its own read and change permissions. By default, reads ask once per chat and changes ask for review. Requested event details can reach your chosen model and remain in chat history.

If a calendar is missing, check it in Apple Calendar and choose **Refresh list**. After an account or calendar is renamed, reconnect it. Disconnecting removes that connection in Unswitch. To grant or revoke full calendar access on the Mac, open **System Settings → Privacy & Security → Calendars**.

### CalDAV calendars

Open **Connections → CalDAV → Calendar provider** and choose the service that hosts your calendar. Unswitch fills in known calendar addresses. This setup works separately from email and never sends you to Composio. You don’t need to register an OAuth client.

| Calendar provider | How to connect |
|---|---|
| Google Calendar | Enter your Google or Workspace email. Unswitch fills in the [primary calendar address](https://developers.google.com/workspace/calendar/caldav/v2/guide#connect_to_googles_caldav_server). On the computer running Unswitch, sign in directly with the same Google account. Google requires OAuth and rejects app passwords for CalDAV. If the publisher hasn’t enabled Google sign-in in this build, you can still copy the address. |
| Outlook | [Microsoft 365 has no native CalDAV service](https://learn.microsoft.com/en-us/answers/questions/4648141/how-to-connect-and-sync-outlook-365-with-caldav-on). Enter your email and the public HTTPS [DavMail](https://davmail.sourceforge.net/) site your organization provides, including any installation folder. Unswitch adds the [calendar path](https://davmail.sourceforge.net/xref/davmail/caldav/CaldavConnection.html) for that email. Use only a password issued for this gateway. Never enter your Microsoft password. |
| Apple iCloud | Enter your Apple Account email. With two-factor authentication enabled, sign in at [account.apple.com](https://account.apple.com/) and generate an [app-specific password](https://support.apple.com/en-us/102654) under **Sign-In and Security**. Paste it into the form. Unswitch saves this account under **iCloud Calendar**. |
| Fastmail | Unswitch fills in [`caldav.fastmail.com`](https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports). Enter your full Fastmail sign-in address and follow the setup link to create a [Fastmail app password](https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords) with calendar access. Basic plans exclude CalDAV. |
| Yahoo Calendar | Unswitch fills in [`caldav.calendar.yahoo.com`](https://help.yahoo.com/kb/mail/SLN3850.html). Enter your Yahoo email address and follow the link to [Yahoo Account Security](https://help.yahoo.com/kb/account/sln15241.html). Under **External connections**, select **Create app password**. |
| Nextcloud | Enter your Nextcloud site name or paste its HTTPS address, including any installation folder. Unswitch appends `/remote.php/dav/`. Follow the link to your site’s **Personal settings → Security** to [create an app password](https://docs.nextcloud.com/server/stable/user_manual/en/session_management.html). Enter your Nextcloud username if it differs from your email. |
| Other CalDAV server | Enter the server name your provider gives you, such as `calendar.example.com`, or paste its exact HTTPS CalDAV address. Enter your account email and app password. |

For accounts that use a password, check the provider and server name before entering it, then choose **Test and connect**. When you enter a domain under **Other CalDAV server**, Unswitch checks [`/.well-known/caldav`](https://www.rfc-editor.org/rfc/rfc6764.html#section-5) on that domain. Discovery and calendar requests stay on that HTTPS host on port **443**. If discovery fails or points to another host, confirm the exact CalDAV URL with your provider and enter it directly. Private addresses, embedded credentials, queries and fragments are blocked.

For a Google calendar connected this way, create new events in Google Calendar. [Google’s CalDAV server](https://developers.google.com/workspace/calendar/caldav/v2/guide#specifications) lacks the `If-None-Match` check Unswitch uses to prevent overwriting an existing event.

For Outlook, an email address alone cannot identify your gateway. [IMAP and SMTP cover email only](https://support.microsoft.com/en-us/outlook/can-t-sync-calendar-and-contacts-with-my-phone-or-tablet). Delete events in Outlook itself because [DavMail](https://davmail.sourceforge.net/xref/davmail/caldav/CaldavConnection.html#373) skips the version check on deletions.

Ask to list your calendars or check a date range. For edits and deletions, list the event first. Unswitch needs an individual `.ics` address and a strong version tag to check that the reviewed event is still current. If the server does not provide both, make the change in the calendar app.

### The Calendar and Inbox pages

Connected calendars and mail can also appear on the **Calendar** and **Inbox** pages. Unswitch reads them itself, without a chat model, a prompt or a scheduled task. Choose **Show here** on the page, **Show on your Calendar page** or **Show in your Inbox** after connecting, or the switch in the connection's details. This works for every calendar and mail connection, including Google Calendar, Gmail and Outlook through Composio, with the connection you already have.

This choice covers the page alone. Chats and scheduled tasks keep their own **Reads** setting.

You can also change things there. Pressing **Send**, **Delete** or **Save** does that one thing and nothing else, so no second approval follows. Set **Changes** to **Read only** in the connection's details to turn this off.

What you have open goes along when you write in the message box: one message, event or task, the ones you ticked, or everything in view. The label above the box says which, and its **×** leaves it out. Up to five messages go with their text. With more, or with a whole list, only the sender, subject and first words go. Nothing reaches a model until you send.

**Calendar.** Unswitch keeps the last month and the next three months of events in your encrypted profile and deletes them when you turn the calendar off here or disconnect it. Double-click an event to change or delete it, or a free time to add one. On a touch screen one tap opens an event. Drag an event to move it, or its lower edge to change its length. Moving and deleting can be undone for a few seconds.

An open event shows its notes, who takes part and what each person answered, how it repeats and a link to join an online meeting. Unswitch asks the account for these when you open the event. It doesn't keep who takes part, or the notes of a Mac Calendar event. If an event asks you to update Unswitch on the Mac, that brings them there too. Adding or removing people is done in your calendar.

**Repeats** sets how an event comes back: every day, weekday, week, month or year, or your own rule under **Custom**, such as every second week on Monday and Friday. **Stops repeating** ends it on a day or after so many times. If your calendar has a rule that can't be set here, it is shown in words and stays as it is, and only a single one can move to another day.

When an event repeats, choose **Only this one** or **All of them**. Choose all of them to change the rule or move them to another day. Any you changed or deleted separately may then become like the others again. Choosing **Never** keeps the open event and removes all the others. Any other change for all of them leaves alone what you changed for a single one. When an event has guests, the window names who may be told before you save, or how many there are in Mac Calendar. An event that someone else set up stays as it is.

| Account | What you can do with events that are already there |
| --- | --- |
| Mac Calendar, iCloud, CalDAV (including Google and Fastmail) | Change and delete, also when they repeat or have guests, and set how they repeat |
| Outlook through CalDAV | The same, except deleting a whole event or series |
| Google Calendar through Composio | Only look at them. New events can be added, also ones that repeat |
| Outlook through Composio | Only look at them |

Composio can't tell Unswitch whether a Google event changed since you saw it, so those open in Google Calendar instead.

**Inbox.** You see the newest 50 messages of each account, each with its first words, star and files. Press a column's name or **Sort by** to order them by date, sender, subject, unread, starred or files, and choose there how much of each message shows. A message opens beside the list and keeps its formatting, opening it doesn't mark it as read, and pictures stay off until you choose **Show pictures**. **Folders** opens the account's other folders. Tick messages to mark, archive, move or delete several at once. On a touch screen, choose **Select** or rest a finger on a message, then tap the others. **Undo** takes back archiving, moving and deleting for a few seconds, on servers that say where a message went.

**What is kept of your mail.** Unswitch keeps your newest messages with their text in encrypted files on this computer, so they open and can be searched without a connection. It downloads them in the background while a window is open. Attachments aren't kept. Choose how much under **Keep on this computer**, below each account in the list of accounts, or with **Keep more** at the end of the inbox: the newest 50, 500, 2,000 or 10,000 messages, or everything, up to 100,000.

| Account | At first | What it covers |
| --- | --- | --- |
| Connected directly | The newest 2,000 | The inbox and your own folders, but not junk, trash or drafts |
| Gmail and Outlook through Composio | The newest 50 | Only the list, with the text of messages you opened. If you choose more, every 10 messages take one request to Composio, which can count against your plan there. |

A message you delete, or an account you turn off here or disconnect, leaves these files too. Mail that was deleted elsewhere leaves them at the next check, which for Gmail and Outlook through Composio is once a day, or up to once a week when much is kept. The files are never part of a backup or an export. Where Unswitch can't encrypt them, it keeps nothing.

**Search mail** looks through the mail on this computer as you type: sender, subject and every word of the text. Press Enter to search the account itself, also for older messages.

**In chats,** the assistant looks at this copy first when it searches or reads a directly connected mailbox, and goes online for whatever isn't in it. If the mail server can't be reached, it answers from the copy and says how old that is. The account's **Reads** setting applies to the copy as well. Gmail and Outlook through Composio are always read online there.

**Writing.** Messages can have bold, italic and underlined text, links, lists and quotes. Attach up to 10 files with **Attach files**, by dropping them on the window or by pasting a picture: 20 MB in all, or 3 MB with Outlook through Composio. Forwarding takes the original's files along for accounts Unswitch connects to directly.

**From an email to a task or an event.** **Make a task** and **Add to calendar** fill in the details for you to check. The time comes from the email's own words, without a model. The task or event keeps a link, and **Open the email** brings it back.

| Account | Mail on the page | Events on the page |
| --- | --- | --- |
| IMAP / SMTP | Everything | |
| Mac Calendar | | Add, change and delete |
| CalDAV | | Add, change and delete. Google accounts can't add, and Outlook through DavMail can't delete. |
| Gmail through Composio | Everything, but forwarding leaves files behind and received files can't be saved here | |
| Outlook through Composio | Write, reply, forward without files, and mark as read or unread. Received files can't be saved here | Look only |
| Google Calendar through Composio | | Add only |

Replies through Composio go out as new messages, so some mail apps won't show them in the same conversation.

Calendar and Inbox keep themselves up to date while Unswitch is on screen. Direct connections are checked every minute. Reads through Composio can count against your plan, so those accounts are checked every five minutes while their page is open and every 15 minutes while Start shows them. A change made in Unswitch, also by the assistant, shows moments later. To check at once, choose the line beside the page's title, then **Check now**. Apart from the look after a change, nothing is read while the window is hidden.

### Credentials and access

Direct connections bypass Composio. Unswitch keeps passwords and tokens for these connections in the encrypted vault on this computer. It renews Google Calendar and Microsoft mail access as needed. Approved content can still reach your chosen model and remain in chat history. Adding a direct account leaves existing Composio connections intact. If you are switching, remove the old connection and revoke its access with the provider.

## Dropbox

Open **Connections → Dropbox** and choose **Sign in with Dropbox**. Sign in on Dropbox’s page, allow the access it lists, then return to Unswitch. On a paired phone or another computer, Dropbox shows a code instead: copy it, return to Unswitch, paste it and choose **Continue** right away, because the code lasts only a few minutes. You don’t need to register an app or create a password. Choose **Add another account** for a second Dropbox and give each one a label.

Dropbox’s page lists permission to read, change and share files. Allow all of it, or the connection fails. In a chat you can ask Unswitch to:

- **Browse** a folder, including shared folders and your team’s folders, or list what was deleted from it.
- **Search** by name and, where Dropbox indexes it, by content. Up to 50 matches are shown, and very recent changes may be missing.
- **Read** up to ten files at a time: PDF, Word, Excel, PowerPoint, text, and JPEG or PNG through offline OCR. Each file can be up to 20 MiB. Unswitch extracts the text and keeps no copy of the file.
- **Create folders** and **save files** up to 20 MiB: text written in the chat, or a file from the chat, such as a document Unswitch made. Replacing an existing file is always named on the card.
- **Move, rename and copy** files and folders. Nothing at the new path is replaced.
- **Delete** files and folders. A folder is deleted with everything in it.
- **Restore** a deleted file or an earlier version of one. Dropbox keeps them for 30 days or longer, depending on your plan. Restore a whole deleted folder on Dropbox’s website.
- **Share** an item by inviting up to 20 people by email or by creating a link, with view or edit access. If the item already has a link with a password or an end date, Unswitch says so. **Stop sharing** by removing one person, everyone who was invited, or every link.

Paper documents and Google files stored in Dropbox have no file to download, so they open only in Dropbox and can’t be replaced here. Scripts and app settings files can’t be saved to Dropbox. Unswitch can’t delete anything permanently.

**Reads** starts with **Ask once per chat**, and **Changes** with **Ask by default**. **Allow routine edits** covers creating, saving, replacing, moving, copying and restoring in folders that only you can open. A file or folder that you shared only by link counts as one of these, so people with the link can see such edits. Under **Sensitive changes** you can allow each of these separately, for the whole account or for one path: changes in a shared folder, deletion, inviting people, each kind of link, and removing access. Everyone with access to a shared folder sees what changes in it, so the card names that folder. If the item changes between the card and your approval, nothing happens and Unswitch asks again.

A search, or a path you didn’t get from Dropbox, is reviewed first if the chat has read private context from another source. The text Unswitch reads reaches the AI model you chose. Access tokens stay in the encrypted vault on this computer. Disconnecting deletes them here. To withdraw the access at Dropbox as well, open [Connected apps](https://www.dropbox.com/account/connected_apps) in your Dropbox settings.

If sign-in can’t start on the computer running Unswitch, another app may be using ports 28787–28789. Close it and try again. If the window says the publisher hasn’t enabled Dropbox sign-in, this build has no Dropbox app key.

## 1. Everyday Apps via Composio Connect (Primary)

Gmail, Google Calendar, Google Drive, Docs, Sheets, Slides, Google Meet, Outlook, OneDrive, Microsoft Teams, Zoom, Slack and Notion connect through **your own Composio account** using browser OAuth sign-in. Unswitch uses no shared project key, and you can sign in without copying an API key.

### How to Connect
1. Open **Connections** in the menu.
2. Click **Sign in to Composio** and finish signing in (or creating a free account) on Composio's page. You can do this on a paired phone too. Keep Tailscale connected, because Composio returns you to this computer's Tailscale address and so learns its name. If that page doesn't open, copy its whole address, paste it into the field in Unswitch and choose **Continue**.
3. On a new computer, sign in to the same Composio account. Unswitch checks for existing accounts and reuses them. Permissions you granted in Unswitch on another computer stay on that computer.
4. For an app that still needs setup, click **Connect**. Unswitch checks for existing accounts before opening a sign-in page. If no tab opens, use **Open the sign-in page** or **Open Composio Connect** when offered. You have 30 minutes to finish, so there is time to create an account first. Choose **Add account** only to link a different account.
5. Complete sign-in and return to Unswitch. If the app was off, choose **Turn on** to enable it. If your sign-in link expired before you finished, choose **Connect** again for a fresh link.

If one account shows **Needs attention**, open **Details → Refresh**. **Reconnect** rechecks your existing accounts. If prompted, use **Open Composio Connect** to repair the affected account and return to Unswitch. You can keep using other healthy accounts by selecting them explicitly. Unswitch never deletes duplicate entries from Composio.

Connections shows an email address or name when the provider supplies one. Otherwise it uses a name such as **Google Calendar account**, followed by **Google Calendar account 2** for another unnamed account. Choose **Label** in the app’s details to give an account a name such as **Work**.

The broker stores your Composio OAuth session in the encrypted local vault at `<DATA_DIR>/broker-private/vault.enc` (`0600`). Unswitch excludes Composio's remote shell and code-execution tools and checks each requested app action against your access settings. Under **Connections → Composio connections**, **Tool discovery & sensitive data** controls whether free-text tool/schema/app lookups ask first (default) or run under **Always trust** (also configurable via the click-only checkbox on a lookup card, or independently for scheduled runs under **Connections → Scheduled task access → Tools → Composio apps and tool discovery**; signing out of Composio resets saved discovery trust).

### Per-app permissions

Open **Connections → app → Details**. **Reads** controls lookups. **Changes** sets the default for all accounts in this app. **Sensitive data check** controls review of sensitive or cross-app data sent to the app.

| Changes | What happens |
|---|---|
| **Read only** | Blocks changes and clears saved change exceptions. Reads follow their own setting. |
| **Ask by default** | Asks before changes unless a matching exception exists for the account. This is the initial setting. |
| **Allow routine edits** | Replaces ordinary exceptions with automatic routine edits for every account, in chats and enabled scheduled tasks. Sensitive exceptions stay in effect. Other changes ask by default. |

Expand **Exceptions by account** to see what can run without asking. For example, in IMAP / SMTP, turn on **Save drafts** to let one mailbox save drafts. Sending still asks. To allow sending to one address, select **Add recipient** under **Send emails and chat attachments**, enter the full address and choose **Allow without asking**. A folder or destination entered for another action applies only to that action.

Turning off an account-wide rule leaves separately saved destinations in place. **Reset sensitive changes** clears all the listed sensitive rules for that account, including recipients. Bulk approval excludes sending. Removing or reconnecting the account retires its grants.

**Always trust** skips the data check for every account in this app. Action permissions and model sharing rules still apply. Under **Scheduled task access**, a switch makes the app eligible for scheduled use. The connection, app rules and any required permissions still apply. **Same as chat** lets tasks read and make routine edits, such as marking mail as read, wherever chats may do so without asking. **Ask first** pauses the task for both. Sending, deleting, moving and inviting need a permission saved on a task’s own card. Routine edits you allowed earlier count too. If **Changes** shows a **Confirm** button, Unswitch has no confirmed copy of that choice, so select it once.

On an eligible text or voice card, approve once or click **Always allow these changes** to save the displayed scope. A spoken Yes approves only this request. Publishing an event to its calendar’s readers, explicitly making it public, inviting guests and giving them editing rights have separate permissions. The sensitive-data setting still controls disclosure of private context. A scheduled task stops if any required permission is missing. File attachments, new outgoing messages, unverified operations and changes requiring provider handoff keep their existing controls.

Under **Connections → your app → Reads**, choose **Allow**, **Ask once per chat**, or **Ask every time**. **IMAP / SMTP**, **CalDAV**, **Mac Calendar** and **Dropbox** start with **Ask once per chat**. Other built-in app connections default to **Allow**. Read permissions apply independently of change permissions. A chat approval covers the account named on the card. If Composio supplies only a default account with no stable ID, each request needs its own approval in either ask mode. Preparatory reads, such as finding a calendar or mailbox before changing it, follow the same rule. Changing the read setting clears prior chat consent for that app.

With **Allow**, summarizing unread Gmail can look up tools, follow pages, and narrow a search to senders returned by the same mailbox during the turn. Ordinary search options such as page size and how much detail to return work silently. If a read would send private text from another source to a provider or account, a one-time lookup card shows the destination and outgoing details. Sending information or writing it into another service after reading private context has a separate review. A scheduled task stops at a read that needs your approval and records why.

**Safety rules enforced at every level:**
- A listed app can run a tool under **Read only** when its operation is declared as a read in Unswitch’s catalog. A new provider operation without a verified effect needs one-time review on a writable connection.
- **Lasting rules** need individual review unless a listed permission explicitly covers the rule. Gmail offers a permission for filters that star matching mail. It does not cover automatic forwarding.
- Multi-action batches are inspected action by action; one disallowed action blocks the entire batch. Homogeneous verified batches on one account (such as Gmail label/batch-modify actions) keep the same click-only **Don't ask again** / **Always allow these changes** option as single-action cards (and reuse saved grants in scheduled tasks once enabled under **Scheduled task access**), while adding `TRASH` or `SPAM` labels in Gmail requires **Delete messages** (`deleteMail`) permission.
- Apps connected in your Composio account that aren't listed on the main page appear automatically under **Other apps** (defaulting to *Ask first*). You can set a toolkit to **Off** there before first use. **Composio Search** has its own entry for access and sensitive-data preferences. Changing it also applies to requests waiting to be sent. The list accepts up to 100 entries.

### Meetings and Teams chats

Connect each service separately under **Connections**. Check the account and audience on the review card before creating a meeting or sending a message. When sharing a link, confirm the destination separately.

- **[Google Meet](https://docs.composio.dev/toolkits/googlemeet)** creates a meeting link with restricted access by default. Use Google Calendar to schedule an event and invite guests. For past meetings, ask for participants, recording details or transcript text. Transcripts and recordings depend on what was captured, whether processing has finished and your account permissions.
- **[Microsoft Teams](https://docs.composio.dev/toolkits/microsoft_teams)** uses a work or school account. Search messages, read chats and channels, and send plain text. Use Teams for attachments, mentions and rich formatting. A standalone Teams link sends no invitations and creates no calendar entry. Use Outlook to invite guests.
- **[Zoom](https://docs.composio.dev/toolkits/zoom)** lists and schedules meetings. The meeting list excludes instant meetings. Unswitch returns the attendee link and removes the private host link. Cloud recording listings require a plan with cloud recording enabled. Open Zoom to download a recording.

### Working with files, calendars and databases

- **Read without saving.** Ask to read up to ten listed files from one account at a time, each up to 20 MiB. Unswitch extracts text locally from PDFs, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), plain text and JPEG or PNG images. English and Portuguese OCR can read up to four scanned PDF pages per request. Check names and numbers against the original. The reader discards the local file after processing. Extracted text can stay in the chat and go to the selected model.
- **When OCR misses a detail.** If your chat model accepts images online, Unswitch can ask it to read a JPEG, PNG or scanned PDF page. Review the image and destination before approving each transfer. You can decline and keep the offline results. Scheduled tasks use offline OCR only.
- **Temporary downloads.** Gmail, Outlook and Google Drive require a verified account that Composio can select. Composio [stores a copy for 24 hours](https://docs.composio.dev/docs/security/data-retention) in [Cloudflare R2](https://trust.composio.dev/subprocessors). Unswitch cannot remove that copy early. The file lifetime is separate from Composio’s execution logs, which can contain request and response data by default. In **Connections → app → Details → Temporary downloads**, keep **Ask first** for one storage review per batch, choose **Allow** to skip that review for this account, or choose **Block**. Account reads and sharing with the AI model have separate permissions. Ask to download or save a listed Gmail, Outlook or Google Drive file (up to 20 MiB) to keep an encrypted copy in the chat’s Files and optionally upload it to Google Drive or OneDrive after review. To avoid staging, open the original in your mail or drive app and attach a copy yourself if appropriate. Reading an attachment from a direct mail connection skips Composio. Asking to download a direct mail attachment saves a copy in Files.
- **Gmail, Google Drive and OneDrive transfers.** You can send files you uploaded or artifacts generated in the same chat by Gmail (including generated podcasts and Word, PDF, Excel, or PowerPoint files). For Google Drive and OneDrive uploads, you can also transfer attachments downloaded in the same chat (from Gmail, Outlook, Google Drive, or direct mail) into a chosen folder or root after reviewing the file, account and destination folder on a one-time card. Email forwarding of downloaded external attachments and files from older chats still requires inspecting and reattaching the file yourself. Review the account, destination and file before each transfer. This action grants no permission to read your drive or mailbox. Unswitch stages the approved file in your Composio account. The local attachment limit is 64 MiB per file. Gmail accepts 20 MiB total before encoding. Local file transfers need Composio’s file workbench. Named-account reads, changes and attachment transfers require Composio to accept that account’s ID. When the connection cannot select the named account, complete the action in the provider app. OneDrive uploads in chunks and reports filename conflicts. Anyone who can already read the destination folder can read the uploaded item. Granting access to additional people is a separate action. [Composio file transfers](https://docs.composio.dev/kb/guide/mcp-tool-router-files)
- **Hosted Gmail and Outlook in a chat.** The Inbox page can also reply, forward and attach files, as described above. For native replies, forwarding, automatic signatures or delivery of a saved draft, open the mail app. Each mailbox selected through a shared sign-in has its own chat read permission. Unswitch can also read it under your account’s read setting and prepare a new message for review. Check the recipients and body. For Gmail attachments, use a file you have attached in this chat. For Outlook attachments, finish sending in Outlook. Complete Outlook message moves and copies in Outlook, where you can inspect the destination folder’s readers. This includes the Inbox and Archive. The original draft stays in Drafts. Sending a new message using supplied contents has its own consent and grants no mailbox access.
- **Direct mail.** The send result shows which visible recipients the server accepted or rejected. Blind copies appear as counts. Check partial results before retrying. Saving a draft, archiving a message, moving it or putting it in Trash shows the destination folder and explains that anyone with read access there can read the contents. Trash and Junk have separate permissions, even when you allow an action across an entire account. Unswitch checks the mailbox generation before opening a search result. If the server cannot safely move or delete just the selected message, use the mail app. If a copy succeeds and removal is unconfirmed, check both folders before retrying. If the destination changes after review, Unswitch stops. Marking a message read or starred follows ordinary write permission. In iCloud Mail, Yahoo Mail or Proton Mail, ask to download a named attachment from a message. Unswitch fetches that attachment into the chat and offers a download in text or voice mode. The limit is 20 MiB per download. Proton Mail requires a running local Bridge. Deleting a project permanently deletes all files in that project; deleting an individual chat keeps downloaded attachments in the Files library until you manually delete them there, delete the project, or reset local data.
- **Google Workspace.** Connect Docs, Sheets or Slides to edit their contents. Each has its own account and access setting. Drive handles file organization and sharing. You can create a spreadsheet in the default location here. To place it in a particular folder, use Google Drive to review that folder’s readers. In Google Calendar you can check a shared room calendar’s availability and invite the resource using its email address. The room’s booking policy determines acceptance. Creating an explicitly public event requires its own publishing permission. The card explains that calendar readers can see its details, including readers who usually see only free or busy times. Unswitch can change a Google event’s private color and reminders. Change free/busy availability and edit shared fields such as the time, guest list or description in Google Calendar. Focus time and out-of-office events can be created here with automatic declines explicitly off. Focus time also needs permission to set your Google Chat availability, including when Google chooses the default status. Set up automatic replies in Google Calendar, where you can review which invitations they affect. The hosted connector cannot check that the event and its recipients are still the ones you reviewed when it saves. Removing content from Docs or Slides requires its own permission, including bulk replacements that erase matching text. Set slide backgrounds that load remote images in Google Slides. Sheets accepts literal values, arithmetic and common functions such as SUM over cells on the same sheet. Complete other formulas, externally hosted image insertions and URL imports in the provider app.
- **iCloud.** Specify whether a calendar edit applies to one occurrence or the whole series. Unswitch shows the scope for review and checks the calendar’s version before saving. Deleting a recurring series requires the deletion permission and a matching version from a fresh listing. The review names people who may receive a cancellation, update or reply, including guests on individual occurrences. When their identities cannot be confirmed, complete the change in iCloud Calendar. iCloud Drive reads and writes in the synced folder selected during setup.
- **Outlook.** Work and personal accounts use Microsoft sign-in. If you supply a custom Entra app, enable personal accounts in its registration to sign in with one. Personal calendar searches use a date window. [Outlook connection requirements](https://docs.composio.dev/toolkits/outlook)
- **Slack and OneDrive.** Slack sends reviewed text with automatic link and media previews turned off. Use text for scheduled posts with externally hosted media. For a OneDrive upload, select a file attached to the chat. Unswitch can rename a OneDrive file in place. Complete moves, copies and imports from a web address in OneDrive, where you can check who can access the destination folder.
- **Notion.** Notes can no longer be kept in Notion. If yours were, Unswitch now uses its built-in Notes, and your Notion pages are unchanged. Page edits can use existing select and multi-select option IDs. Create or choose options by name in Notion, where a new name may change the choices for every row. Database and data-source sorts follow your read permission. Supported data-source filters include checkbox and compound filters. Generated search and filter text follows the connection’s sensitive data setting, including when the conversation has only user messages. Edit relations in Notion so you can review both databases when a reciprocal link changes. Notion calculates rollup values from those relations.

## 2. Custom MCP Servers (Advanced)

Technical users can attach their own **Model Context Protocol (MCP)** servers directly under **Settings → Advanced → Custom MCP servers**.

Unswitch supports both standard MCP transports:

### Streamable HTTP
Connect to a remote or local HTTP MCP endpoint:
- **URL:** Must use `https://` for remote servers. Plain `http://` is permitted only for loopback addresses (`127.0.0.1`, `localhost`, `::1`).
- If you configure a **bearer token**, the broker stores it in `<DATA_DIR>/broker-private/vault.enc`, bound to the configured server URL. It sends the token to that URL in the `Authorization: Bearer <token>` header. Data exports omit the token.

### Local Command (stdio)
Enter a Linux command available in the Unswitch guest image and one argument per line. Each server starts in a fresh, offline guest with its own temporary files. Host executables, shared folders and managed credentials are unavailable there. After upgrading an existing command, save its guest command again under **Settings → Advanced → Custom MCP servers**. A server that uses a network service or a bearer token belongs under Streamable HTTP.

### Governance & Testing
- Click **Test** on any custom MCP server to verify connectivity and inspect the discovered tool count.
- Turn any custom MCP server on or off with its enabled switch, and choose an access level per server (`Block tool calls` or `Ask first`).
- **Block tool calls** prevents execution because Unswitch cannot verify these operations. In **Ask first**, every custom tool call requires its own one-time approval because the server controls its effects. A custom server starts off for scheduled tasks. Turning it on makes its tools discoverable, and a request needing your approval stops the schedule. Use read-only credentials on the server when available.

Custom HTTP MCP endpoints may include a private path or query. Unswitch keeps those endpoint values in the credential vault and shows the origin in Settings and exports. Use the bearer-token field for authentication. Editing a server invalidates pending calls.

## Shared folders

Open **Settings → Privacy and security → Folders on this computer**, choose the folder, and pick what the assistant may do: **Read only** allows reading and listing; **Ask me before each change** is the default and shows each proposed change; **Allow changes without asking** covers the entire named folder. Change or revoke a folder anytime in that same section. A nested share keeps its own permission. If you change or replace a shared folder while its review is open, the assistant needs a fresh decision. Ordinary folders can be created and empty ones moved or deleted.

Unswitch can change supported documents, images and media. Scripts, executables, build manifests, tool settings and agent instruction files stay in the private code workspace. Download JSON, HTML or SVG from chat when needed. The assistant can also update an existing Word, Excel or PowerPoint file of up to 2 MB. Each save is checked first, and files with macros, embedded files or outside links are refused with the reason. Replacing a file this way asks for your review in chat. Notes support Markdown and text, canvas, CSV, PDF, Office files and the supported image types. Active Obsidian commands are refused. [File types and scope](../SECURITY.md#3-local-folders-and-notes)

## Scheduled access

Open **Connections → Scheduled task access** and turn on the apps and tools your tasks may use. Web search and Website reading have separate switches. Account permissions, private-data reviews, approved web addresses and folder access still apply. A request needing your approval stops the run and records the action and reason in its history. When the assistant saves a task, the privacy rules for identifiers copied into its title or instructions follow it into later runs. Older assistant-created tasks with missing privacy history require review. You can recreate the task from reviewed instructions to use it unattended.

Supported hosted and direct accounts, local files, Notes, documents, memory, built-in web search and website reading (DuckDuckGo and Wikipedia fallback for web search; direct public HTTP(S) for website reading), and code execution start enabled for schedules. Updating tiles needs **Documents** and the apps the tile reads. OpenBudget, Custom HTTP requests (`web_request`), health connectors (Garmin and Oura — which also support per-provider **Same as chat**, **Ask first** or **Always allow** scheduled read policies once enabled and connected), custom MCP servers, unrecognized connectors, visual, podcast, standup comedy, and music generator plugins, and schedule management start off by default. Computer Use is always off.

## Today and background goals

Each briefing card covers one topic. For a cited Gmail message, **Open in Gmail** opens the original conversation. If Gmail cannot locate it, use **Search Gmail** and check the account shown on the card. **View activity** opens the Unswitch run, including the report for older cards that lack message links.

Open **Today** in the menu to set up your first briefing. You can also use **Settings → Today**. Select specific connected accounts, Notes, saved memory or projects. To limit Slack to certain conversations, enter the channel IDs. Each selected project is checked separately. New accounts are never added automatically.

By default the morning brief is at 8 AM on weekdays. Checks continue every two hours until 6 PM using the host computer’s clock. Choose any interval from 15 minutes to 12 hours. Set reminder minutes to zero to turn off reminders. **Check now** starts a fresh background check. **Pause** stops Today independently of Scheduled tasks.

The local service must be running on an awake computer. After a break, Today combines missed checks into one update during active hours. A browser can be closed while work runs. Notifications follow **Settings → Notifications**. On the Mac that runs Unswitch, its app shows them without a window. Other computers need a browser with an open Unswitch tab. Phones and tablets show them even while Unswitch is closed, once they are turned on there. The maker of the phone’s browser delivers them, encrypted. A device on which Unswitch is in front shows a message in its window instead. Each device asks for its own permission. They omit private details. Paired devices share Today and its read, snooze and dismissal state.

Each background run may use your model and connected services. Project checks and waiting goals can require additional calls. Choose a model override in Today or use the background model. **Activity and model usage** shows runs and usage reported by the provider. Read the brief aloud locally, or use **Create podcast** if the Podcast plugin is enabled. Its usual voice provider permissions apply.

### Give Unswitch an assignment

Choose **New goal**, or ask in chat or voice, for example “Prepare slides for Friday’s project review and wait for the final figures.” Review the objective, optional steps, deadline and destination. A goal starts immediately when a slot is free. It can return a draft, wait for information, or ask for a decision. **Give direction** adds instructions. Use **Scheduled tasks** for recurring assignments.

Checks can prepare private drafts. For an assigned goal, you can also select one email recipient and sending account, or a Markdown note path. Unswitch still checks scheduled access, read permissions, model disclosure, and the destination’s change permissions. Choosing a source grants no new access. Computer Use and Hosted Browser stay unavailable. Today does not automatically monitor health or financial plugins.

When a review is needed, **Review in chat** starts a new attempt under current permissions. Check the exact action on screen. If delivery could not be confirmed, check the destination before assigning anything again. Removed or reconnected accounts may need to be selected again. Pause or cancel stale goals and create a new goal to use a different destination.
