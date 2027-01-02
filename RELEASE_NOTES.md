# Release Notes

## Unreleased

- **Use your own model servers.** Connect anything that speaks OpenAI's Chat Completions format, such as vLLM, llama.cpp, Ollama, LM Studio, or a gateway like AgentGateway. Choose **OpenAI-compatible** under **Settings → Model → Model providers**, enter the address, and pick one of the models the server lists or type its name. A key is optional. You can add up to eight servers, each with its own address, key and permissions, and switch between all their models in a chat. The model must be able to use tools. Plain `http://` works on your own network, and servers on the internet need `https://`.

## v0.1.35

- **Hosted Browser works on Windows.** It used to stop with "requires hardware virtualization", because WSL leaves that off and the installer didn't add all the tools it needs. Setup and the Unswitch app now take care of both, with nothing to turn on by hand. PCs that have no virtualization inside WSL, such as those with an ARM processor or Windows 10, run the browser too, but it starts and opens pages more slowly. [Isolation is weaker there](SECURITY.md#computers-without-hardware-virtualization).
- **Hosted Browser is on from the start.** Unswitch prepares it in the background, which downloads Chromium and uses over 1 GB of disk space. It also turns on with this update if you never chose. Turn it off under **Skills & Plugins**.
- **No notifications while you are in Unswitch.** They used to appear unless you had the exact page open that they were about. Now a computer or phone shows none while Unswitch is in front on it. The window shows a short message with an **Open** button instead, and keeps it until you are back if you stepped away. In another app you get notifications as before, and your other devices still get theirs.
- **Apps refresh by themselves (experiment).** Set the times in **App options** or ask the assistant, and the tile on Start stays up to date, even while the app is closed. No model takes part. An app that reads your connections needs them turned on under **Connections → Scheduled task access**.
- **Next-click hints are gone.** The experiment didn't work well enough. This update deletes the clicks it recorded and the model it downloaded.
- **More time to sign in.** Most sign-ins in the browser ended after five minutes. If you first had to create an account, the browser could end on "can't reach 127.0.0.1". You now have 30 minutes, for models, mail, calendars and other apps.
- **Sign-ins on Windows** now come back through ports that Windows does not reserve for itself.
- **Easier calendar to start with.** Setup and the Calendar page no longer recommend CalDAV. They recommend **Mac Calendar** when Unswitch runs on a Mac, and **iCloud Calendar** on Windows and Linux. CalDAV is still in the list, and calendars you already connected stay as they are.

## v0.1.34

- **Windows PCs with an ARM processor.** The installer could take such a PC for an ordinary one and stop with "Exec format error". It now asks Windows which processor it has. If a first installation fails, it also removes what it had added to WSL, so you can simply try again. If you already saw that error and Unswitch never opened on that PC, run `wsl --unregister Unswitch` there once before you install again.
- **Windows PCs without WSL.** Unswitch needs WSL 2, and the installer used to stop if it was missing. It now offers to install it. Windows asks for administrator permission and usually has to restart. When you sign in again, the installation continues by itself.
- **Voice Mode hears everything you say.** If you paused in the middle of a sentence, the rest could be lost or sent as a message of its own. The microphone now stays open, and what follows a pause joins the same message. On Android it still stays off while the assistant speaks.
- **Settings → Experimental** is a new place for early ideas. It is off by default. Turn on **Show experiments** to see what there is to try, and choose each one yourself. Experiments may change or disappear in any update.
- **Apps (experiment).** Describe a small app, and Unswitch builds it for you, with a tile on Start and a page of its own. It can show data from your connections, for reading only and with the same permissions as a chat. Press **Update now** on its page to refresh it.
- **Next-click hints (experiment, Mac).** Record your clicks, and Unswitch numbers the controls you will probably click next. Hold right Option and press the number. Recording has its own switch, and everything stays encrypted on your Mac.
- **Start when you log in** now works on Windows and Linux. Turn it on in **Settings → This computer** and confirm on that computer, or run `unswitch autostart on` on Linux. On a Mac, use Login Items in System Settings.
- **Messages in a scheduled task's chat** now follow your chat permissions, as the guide already said. They no longer use what you allowed for the task alone, and they don't change the task's status. **Try again** repeats only that message.
- **Run manually now** in a task's chat uses the permissions and web addresses that the task has now. If the task was deleted, or its instructions or project changed, Unswitch says so and runs nothing.
- **Scheduled task access stays off when you turn it off**, even if saving fails at that moment. If you connect another account after choosing **Always allow**, the row now says that runs pause, and has a **Confirm** button.
- **Computer Use: final steps are confirmed on the computer.** When Unswitch detects that a click or key would send, delete, pay or publish something in another app, only a click on that computer now approves it. A paired phone shows the request and can decline it. Other approvals still work on the phone.
- **Live Desktop keeps its questions to itself.** When a task that Live handed on needs a permission, only the tab that started Live shows what it is about and can answer. Sound and screen sharing pause meanwhile. Other tabs and phones only see that something waits.
- **Uninstalling removes only Unswitch.** With an installation in a folder of your choice, `unswitch uninstall` could delete your own files in that folder, or remove another installation. It now removes what Unswitch put there, and only from the installation that the command belongs to. Another installation keeps its app and its macOS permissions. If something is in the way, you read why before anything changes.
- **Stopped means stopped.** `unswitch stop` now waits until Unswitch has ended, and never stops another program by mistake. If it can't tell, a restart, update or uninstall doesn't go on.
- **Keyboard shortcuts on Linux.** `unswitch shortcuts off` now turns them off on both KDE and GNOME, and tells you if GNOME didn't save the change. Our guide said that password fields are never read, but on Linux Unswitch can't tell where the selected text came from. So select the text right before you press the keys.
- **Documents on Linux and in WSL.** A worker that was stopped right after its start could stay behind and take up a place until Unswitch restarted. That no longer happens.

## v0.1.33

- **Pair your phone with Unswitch on Windows.** Unswitch said that Tailscale wasn't installed, even with its Windows app running and HTTPS turned on. It now uses that app, so you don't need Tailscale inside WSL. Sign in to it on the PC, then make a link under **Settings → Privacy and security**. This is new on Windows, so please report it if a phone can't connect.
- **Notifications on phones and tablets.** They now arrive while Unswitch is closed on the phone, as long as your computer is awake and online. Press **Turn on** on the phone, under **Settings → Notifications**. On an iPhone or iPad, first add Unswitch to the Home Screen and open it from there. Google, Apple or Mozilla deliver them, depending on the browser. They are encrypted, and say that something waits, not what it is.
- **Start a skill from any other app.** On a Mac, right-click selected text or a link and look under **Services** for **Send to Unswitch** or **Run Unswitch skill…**. The Unswitch icon in the Mac's menu bar and in the Windows tray has **Run Skill** and **Capture Part of the Screen…**. On Linux, both are in the app menu. Nothing is sent before you pick a skill or press Send.
- **Keyboard shortcuts for both.** They are off until you turn them on, because one of them reads the text you selected in other apps. Use **Keyboard Shortcuts** in the menu of the Unswitch icon, or `unswitch shortcuts on` on Linux with KDE or GNOME. Password fields and password managers are never read on a Mac or on Windows.
- **Share to Unswitch on Android.** Pin **Start** as an app in Chrome, and Unswitch is in the share menu of your other apps. If you pinned it before, uninstall that app and pin it again. iPhones don't allow this.
- **From the command line.** `unswitch send` now also works on Mac and Windows, and takes text with `--text`. `unswitch skills` lists your skills.
- **The assistant doesn't interrupt itself on Android.** Voice Mode could take its own voice from the loudspeaker for yours, stop, and even send it as your next message. The microphone now stays off while it speaks. To interrupt a reply on Android, tap instead of talking. Computers and iPhones work as before.

## v0.1.32

- **French, German, Italian and Spanish.** The whole app now comes in these four languages too, seven in all: every page, the approval cards, and the names and descriptions of the built-in skills and plugins. Choose yours in setup or under **Settings → Appearance**.
- **Talk in them as well.** Voice Mode understands the four new languages and answers in a woman's or a man's voice, on your computer. You can approve with **Oui**, **Ja**, **Sì** or **Sí**. Standard podcasts work in them too, with two hosts. The voices are a download of about 400 MB, which starts only when you choose **Download**. The link beside that button shows their rules of use.
- **More for everyone who uses voice.** French and German sentences are heard by tinyasr, which made less than half as many word errors as Whisper in our test. If you already use voice, Voice Mode may ask once for about 32 MB more, whichever language you speak.
- **All your unread mail.** **Unread** in the Inbox only looked through the newest messages on screen. It now lists every unread message kept on this computer, 200 at a time, and its number counts all of them. It works in folders and together with a search. For Gmail and Outlook through Composio, folders still filter only what is listed.

## v0.1.31

- **Notifications from Unswitch on your Mac.** The Mac app now tells you when something needs you, even with no window open: an approval, a scheduled task that stopped, background work to review, Today and Telebee calls. Press **Turn on** in the line at the top of the window, or under **Settings → Notifications**. macOS then asks once, for a few seconds, in a corner of the screen, so look there. If you miss it, allow Unswitch in System Settings under **Notifications**.
- **One place for all of them.** **Settings → Notifications** turns them on or off, shows whether this device allows them and has **Send test**. A notification when a reply is ready is there too, off at first. This replaces **Desktop alerts** in Today, so check your choice there once. On other computers, notifications come from the browser and need an open tab.
- **Private on the screen.** Notifications say that something waits, not what it is. Those for Telebee calls no longer name the caller.
- **Right-click in cloud folders.** On a Mac, Finder can leave out the Unswitch menu in Dropbox or Google Drive folders. **Send to Unswitch** and **Run Unswitch skill…** now stay in the right-click menu there, under **Services**. Version 0.1.30 hid them once the Unswitch menu was on, and this update puts them back.

## v0.1.30

- **Your own skills.** When a chat did what you wanted, choose **Save as skill** under the answer, or just ask for it. Unswitch writes a short text from the chat, and you read it, change it and press **Approve**. Nothing is kept before that. A skill skips no approval and can't hold a password, key or ID number.
- **Start a skill where you are.** Press **Skills** in the message box or type `/`. In the Inbox, Calendar and Tasks, select messages, an event or tasks and press **Skills**: it starts at once in a new chat with what you selected.
- **Files from your file manager.** Right-click files or folders in Finder, File Explorer, Dolphin or GNOME Files, then pick a skill or **Send to Unswitch** to write a message about them. Unswitch works on copies of files. It asks on the computer before it reads a folder, and leaves out keys, private folders and app data. On a Mac, turn the menu on under **Settings → This computer**, which used to be called **Startup**. On Windows 11, the menu is under **Show more options**.
- **Learned workflows are now skills.** Those you saved before are under **Skills & Plugins → Your skills** with **Needs review**, and start only after you approve them.
- **Better hearing in English and Bulgarian.** Voice Mode now uses tinyasr for sentences in these languages, still on your computer. In our test with recorded sentences, it got about 1 in 10 Bulgarian words wrong instead of 7 in 10, and English improved too. Portuguese, other languages and your answers to approval cards stay with Whisper. If you already use voice, Voice Mode asks once for 73 MB more and waits for it.
- **Hosted Browser on Intel and AMD computers.** On Linux and Windows, setting it up stopped with "fetch failed". That is fixed. If you already have it, there is nothing to download again.
- **The first page opens.** A page opened right after the Hosted Browser started could fail with a network error while its virtual machine was still getting ready. That no longer happens.

## v0.1.29

- **Windows and Linux on ARM (preview).** Unswitch now installs on Windows PCs with a Snapdragon processor and on 64-bit ARM Linux from ready-made files. Until now the Windows installer stopped there, because releases had none for these processors. The installer also adds a firmware file that the virtual machine needs and some ARM systems leave out.
- **Unswitch brings its own Node.js.** On macOS and Linux, it now always runs on the version it is tested with, a download of about 26 MB, and leaves yours alone. So an update of Homebrew's Node.js can no longer keep Unswitch from starting. If you update with `unswitch update`, this comes with the update after this one. To have it now, run the installer once more. On Linux, the installer now needs `xz`.
- **Starting with Homebrew's Node.js.** On a Mac, Unswitch could end right after its start with nothing but "exit code 1", because its sandbox kept a settings file of Homebrew closed. That is fixed. When the check of the sandbox fails, Unswitch now points you to `unswitch doctor`, which shows the reason.
- **Models from TrustedRouter.** Go to **Settings → Model**, paste an API key and choose among 63 models, such as Claude, GLM, Kimi and DeepSeek, or let **TrustedRouter ZDR** pick one for each request. Every request requires a route with Zero Data Retention, and only models that have one are listed. TrustedRouter bills you for what you use.
- **Detailed photos and scans can be read.** A photo or scan that took more than 25 seconds to read on your computer was reported as unreadable. Reading now takes less than half the processor time. If it is still too slow, Unswitch goes on to the online check, which asks you first as before. In a long scanned PDF, the pages already read are kept.
- **Pages with many graphics stay open.** A tab in the Hosted Browser could crash with plenty of memory left, because graphics had only 256 MB. They can now use up to half of the memory there. When a step fails, its card shows more of the reason.
- **Replies don't stop too early.** When the assistant asked for several files at once and all were refused, the reply could end with "too many steps" before it could try something else. Now they count as one attempt. A reply that does end because of repeated errors says so.
- **Text you can read.** Under **Skills & plugins**, the open **Learned workflows** and **Semantic search** panels had white text on white. Several boxes in setup were hard to read too.
- **Fedora.** The virtual machine could not start on ARM computers, or on others without KVM, because its firmware file is in a folder that the sandbox kept closed. The sandbox now opens that folder for reading.

## v0.1.28

- **Your mail without a connection.** The Inbox now keeps your newest messages with their text on this computer, encrypted, so you can open them and search every word offline. Typing in **Search mail** looks through all of it at once. Accounts connected directly start with the newest 2,000 messages. Gmail and Outlook through Composio start with 50: the list, and the text of messages you opened. Attachments aren't kept.
- **You choose how much is kept.** Press the line that counts your mail accounts and choose under **Keep on this computer**: the newest 50, 500, 2,000 or 10,000 messages, or everything, up to 100,000. With Composio, every 10 more messages take one request, which can count against your plan there.
- **Faster answers about your mail.** In chats, the assistant looks at this copy first for accounts connected directly, and goes online for the rest. If the mail server can't be reached, it answers from the copy and says how old that is. What you chose under **Reads** applies to the copy too.
- **Models from Azure AI Foundry.** Use the GPT, Claude and DeepSeek models you deployed there with an API key. Go to **Settings → Model**, enter your Azure resource, paste a key and pick a model. Microsoft sign-in isn't supported, so a resource where keys are turned off can't be connected. For Claude, Anthropic also processes what you send.
- **More Word files can be saved.** Some documents with an index, a citation or a date in Portuguese were refused because a word or a few letters in them looked like a link to another file. Now Unswitch goes by what each field in the document does. It also refuses a few more kinds of fields that load other files.
- **Accents in older emails.** Some messages in older character sets showed "ReuniÃ£o" instead of "Reunião". They now read as they were written.

## v0.1.27

- **Edit Word, Excel and PowerPoint files in shared folders.** The assistant can now change an Office file of up to 2 MB and save it back to a folder that allows changes. Until now this ended in "Permission denied", whatever you had chosen for the folder. Every file is checked first. Ordinary formulas and web links stay. Files with macros, embedded files, links to other files or formulas that reach the web are not saved, and that includes presentations with editable charts. Replacing a file asks you in chat, even with **Allow changes without asking**.
- **Why a file was not saved.** When code from the assistant can't change something in a shared folder, the assistant now gets the reason and can tell you, instead of sending you to check a setting that was already right.
- **Calendar changes in plain words.** Before the assistant changes an event in Mac Calendar, iCloud or CalDAV, the card you approve now names the event, shows its old and new time, and gives every other change a line of its own. It used to show them as code. For Google Calendar, the cards for new events are just as clear. After **Allow just this once**, the second card says the same in place of the raw request. **Show everything** still has the exact request.
- **Events with long notes can be changed.** In iCloud and CalDAV calendars, moving an event with a few thousand characters of notes no longer fails after you approve it.
- **Always allow is there when it should be.** Some Mac Calendar changes were marked **Sensitive data** by mistake, because the event's random ID looked like a private number. They could not be allowed for good. Now they can.
- **Smaller updates with an NVIDIA card.** The 570 MB download for local models is fetched again only when something in it has changed. If you already have it from v0.1.26, this update keeps it.

## v0.1.26

- **A deeper, calmer background.** **Flat** and **Flat 3D** now lie on one gradient in your theme color, darker with **Dark**, and the large letters are gone. **Daylight** loses its letters too and keeps its light and shadows. **After dark** keeps its neon ones.
- **More mail in view.** The Inbox shows each message on one line, with its first words, star and files, under headings such as **Today** and **Last week**. Sort it by date, sender, subject, unread, starred or files, and choose how much of each message shows. Tick a heading to choose everything under it. The list has the whole page until you open a message, which then stands beside it.
- **Tasks are easier to read.** Groups stand under a colored band with their name and number. Bold, italic, underlined, highlighted and colored words look as they do in your note. A task that begins with a name in brackets, such as `[Bank] Send the form`, shows that name as a colored label.
- **Why an email was not sent.** For mail accounts connected directly, such as iCloud, Yahoo, Proton or IMAP / SMTP, the chat and the Inbox now give the reason and offer **Try again**, **Save as draft** or **Open Connections**. When the server's answer got lost, Unswitch looks in Sent Mail before it says anything. Drafts now keep files, blind copies and the message they answer. A wrong password for Proton Mail Bridge, iCloud or Yahoo is no longer reported as a connection problem.
- **Podcasts are recorded as a conversation.** **Hyper-realistic quality** now records with Eleven v4, the most expressive ElevenLabs model, and gives it many turns at once, so Alex and Sam react to each other. They can also laugh, sigh or whisper where it fits. ElevenLabs charges twice as much for this model as for the one used before: about $0.32 instead of $0.16 for five minutes at list prices. Episodes recorded on your computer are unchanged and free.
- **Live or static, tile by tile.** Right-click a tile on Start, or hold it, and choose **Live** or **Static**. A static tile always shows its front. The choice for a tile wins over **Live tiles** in Settings. Earlier versions can't read a Start with such a choice in it.
- **Start is a choice.** Setup now asks what should open first: Start with its tiles, or a new chat with no tiles. You can change this later under **Settings → Appearance**.
- **Windows folders.** On Windows you can now share folders from your Windows drives, one at a time. Windows itself, programs, app data, your whole home folder, whole drives and network folders stay closed. The programs for local models and the local privacy check are now installed there too. If you update with `unswitch update`, run the installer once more to get them.
- **Local models on NVIDIA cards (preview).** On Linux and Windows, local models can use a GTX 16, RTX 20 or newer card with driver 580 or newer. This is a download of its own, about 570 MB, only for computers with such a card. When the card can't be used, models run on the processor as before. If you update with `unswitch update`, run the installer once more to get it.
- **Pinned pages on Android.** One pinned page no longer keeps Chrome from pinning the others. If you pinned Unswitch before, uninstall that app first; the pin window says how.
- **Deleting a project is one step.** A full disk can no longer leave its chats out of every list. Chats and scheduled tasks that an earlier version left behind this way come back: the chats under **Conversations**, the tasks paused until you choose where they run.
- **Less disk space.** Installing or updating now removes old versions of Unswitch and keeps the current and the previous one. Until now every version stayed on the disk. The first time, this may take a few minutes. If you update with `unswitch update`, it starts with the update after this one.
- **Fixes.** An event can be moved again right after it was moved. On phones, the controls above the calendar stay in line. An email found by one search still opens after another search, also in a second window. After a lost connection, an open chat is read again until it is up to date. Saves are faster in the first minutes after a start. `unswitch stop` no longer fails when Unswitch is just ending by itself.

## v0.1.25

- **Pin a page as its own app.** Calendar, Inbox, Tasks, Notes or any other page can have its own icon in the Dock, taskbar or Home Screen. Press the pin beside the tabs, or on the page's row in the menu, and follow the steps for your browser. The new window always opens on that page. All of Unswitch works in it, with a way back at the top. A new app on an iPhone can now sign in with a pasted link.
- **Clearer on a paired phone.** Oura, OpenBudget and Telebee now say that you sign in on the computer running Unswitch, instead of opening a page that could not finish. After that they work on the phone too. While you control the Hosted Browser, move a finger to scroll, tap to click, or hold and move to drag. When the computer needs your confirmation, the phone says so. The list of paired browsers shows iPhone, iPad and Android by name.
- **Voice does more with what is on the page.** Tick emails in the inbox and say "add them as tasks", as you could already type. Naming a message by its sender now finds it too.

## v0.1.24

- **ElevenLabs stays your voice.** With ElevenLabs chosen, questions such as "Send this message?" and other set phrases now use it too, once you allowed it. A reply no longer changes voice only because the chat read something new meanwhile. **Always trust** now also counts in long chats and in chats with screenshots, and from the next sentence when you press it during a reply. When something is still read on your computer, Voice Mode says why, also as a bar. In English and Portuguese it then uses the natural Kokoro voice instead of the computer's own.
- **Events show everything, and can repeat.** Open an event on the Calendar page to see its notes, who takes part and what they answered, how it repeats and a button to join the meeting. Under **Repeats**, make a new event or one in Mac Calendar, iCloud or CalDAV come back every day, week, month or year, or by your own rule, and choose when it stops. New Google Calendar events can repeat too.
- **Files show what is in them.** Files, project files, file cards in chats and the Files tile show the picture itself, or the first page of a PDF.
- **Chats recover better.** When a phone or laptop comes back while a reply is written, the chat shows it once and in full. When a reply fails or can't be saved, the chat says why and can be used again right away. A long reply from a local model is no longer cut off after 15 or 30 minutes.
- **Tiles stay whole.** A tile that was moved in **Flat 3D**, **Daylight** or **After dark** no longer turns transparent.
- **Fewer sign-ins, and large mailboxes.** A short network failure no longer asks you to reconnect an account. Mail folders with tens of thousands of messages can be listed and searched. A draft stays with the account it was written from. Moving an event and undoing that reach the same event, also when another one has the same title and time.
- **Scheduled tasks run on time.** Renaming a task no longer postpones its next run, and the clock change in spring moves only the skipped one. A date that never comes, such as 31 February, is refused with an explanation. A task saved earlier with such a date shows no next run until you correct its timing.
- **Notes never replace each other.** A new note whose name is taken is refused, and what you typed is kept. Unsaved text follows a renamed note, and Undo leaves changes by the assistant or another program alone.
- **Computer Use stops at once.** On a Mac, Escape ends the current step immediately and lets go of held buttons and keys. Dragging and resizing windows stays responsive while Fast-Forward is on.
- **Hosted Browser.** Accents, Shift, Alt and Control reach the site, and Cmd works as Control. A chat notices when its browser has stopped and starts a new one with new approvals.
- **Phones, restarts and backups.** Phones stay connected more reliably, and a large file sent over a slow connection has up to 30 minutes. `unswitch stop` waits until everything has ended. Unfinished files no longer make a backup fail, and starting over also removes leftover copies of your chats and settings.
- **Other fixes.** Shared folders and custom MCP servers that were refused by mistake are accepted. Telebee looks at every calendar and note you approved. Saved charts open as pictures, and a slide with missing data no longer keeps a presentation from opening. Scanned forms above 9 MB can be filled in. On a Canvas, a first message goes to the dock you wrote it on.

## v0.1.23

- **Start is easier to read.** It opens with eight tiles instead of fifteen: Daily brief, Calendar, Inbox, Chats, Tasks, Files, Notes and Scheduled tasks. Every tile shows its icon and name, and a large number counts what needs you. What waits for your decision is one tile with a short list. The other tiles are under **Add a tile**. If you changed your Start, your tiles stay.
- **Use Unswitch by voice.** Voice Mode opens as a bar, so the page stays in view. Say "go to my inbox", "open the second one", "reply" or the name of a button. Short phrases work without a model in English, Portuguese and Bulgarian. Sending mail and changing an event always ask first. When the assistant presses something that does more than open, close or filter, it waits for your Yes. It can't press approvals or change permissions, passwords or keys.
- **Talk over the assistant.** Start talking and it falls silent, stops and listens. After a noise or an "okay", it goes on. This needs a browser with echo cancellation and a Kokoro or ElevenLabs voice. For quicker answers, Voice Mode suggests a quick model at low effort: GPT-6.1 Terra if you use GPT, Claude Haiku if you use Claude, otherwise Gemini Helium. It never switches by itself.
- **Faster replies, saves and starts.** A long reply takes less work to show, and a save writes only the chats that changed. The server starts in about 1.6 seconds instead of 2.1 on an M-series Mac.
- **Mistral models.** Connect Mistral with an API key from Mistral Studio in **Settings → Model**. Requests go directly to Mistral, which bills them to your account.
- **Dropbox (preview).** Choose **Sign in with Dropbox** under **Connections**. There is no app to register. Unswitch can find and read files, also in shared and team folders, and save, move, copy, delete, restore and share them. It asks before each change unless you allow that kind of change, and it can't delete anything permanently. This is new, so try it on files you can spare first.
- **Sign in to accounts from your phone.** Composio, OpenRouter, ChatGPT and Dropbox sign-ins can now be finished on a paired phone or computer, as Claude's already could. Most of them ask you to paste a code or an address.
- **Scheduled tasks use the permissions you already gave.** A routine edit you allowed before v0.1.21, such as marking mail as read, now works in scheduled tasks without confirming it again. That includes one saved on a card that said **Chats only**. To keep these edits out of tasks, choose **Ask first** for the app under **Scheduled task access**. Tasks that run on Claude Code, and tasks you retry from their chat, now find the permissions saved for scheduled tasks too.
- **You can't go back to an earlier version.** On its first start, this version saves each chat in its own encrypted file, so replies save faster. Earlier versions then refuse to open the profile. To keep a way back, stop Unswitch before you update and run `unswitch storage backup NEW_DIRECTORY`. Your current version can restore that backup into a new folder.
- **Upgrading from v0.1.3 or earlier takes one more step.** This version no longer converts a profile that is not encrypted. Open it once with v0.1.22 first, then update. An older profile is left as it is, and Unswitch says so when it starts.
- **A quicker, cheaper model for background tasks with OpenAI.** **Faster model** under **Settings → Model → Background tasks** now uses GPT-6 Luna instead of GPT-6 Astra. If you use it, Unswitch asks once for your permission for the new model. A model you picked there yourself stays.
- **Fixes.** A spreadsheet value stays under its own heading when the cells before it are blank. A message with an unreadable date no longer keeps Inbox and mail search from loading. A moved event can be moved back, and that undone too. Opening another draft shows its own recipient and text. What you typed on a tile or in a dock survives a reconnect. Styles in received mail are cleaned more strictly.

## v0.1.22

- **Themes with real light and depth.** **Settings → Appearance → Theme** now offers **Flat 3D**, **Daylight**, with the sun coming in through a window, and **After dark**, lit by neon. Tiles fly in and turn over in 3D, and pages, menus, dialogs and side panels stand on the same wall. **Flat** stays the default, looks as it did and is the lightest. A device that can't draw 3D uses it by itself. The earlier Theme choice is now called **Light or dark**.
- **Move tiles by holding them.** Hold a tile, with a finger or the mouse, and drag it to its new place. A right click, or a hold without moving, opens its size and other options.
- **Backups hold everything you made.** **Export everything** now also saves tiles and Start, docks, Today's history and goals, learned workflows, change triggers on notes, the personality and your preferences. Import adds what is not there yet and keeps the settings you already changed. A ZIP made by this version needs this version or a newer one to import.
- **An encrypted restore no longer forgets.** `unswitch storage restore` also brings back docks, Today's history and goals, your name and the look of the app. If you had turned memory off, chosen local models only or set a daily budget, that stays. Restored change triggers can be resumed.
- **OpenRouter stays signed in.** When OpenRouter turns down a request because of a model, its content or your credits, Unswitch now says so and keeps the connection, instead of asking you to sign in again.

## v0.1.21

- **Live tiles.** Every tile on Start now has something to say at every size: files show as pictures, projects with what is in them, notes with their text. Now and then a tile turns over to show more, and turns back. **Settings → Appearance → Live tiles** keeps them still.
- **Calendar and Inbox update themselves.** There is nothing to press anymore. While Unswitch is on screen, direct connections are looked at every minute, and accounts through Composio every five minutes on their page and every 15 minutes on Start. What you or Unswitch changed shows moments later.
- **Tasks have days.** Drag a task to its day under **Days**, or press the day on it to choose one. Every day takes new tasks of its own, and each change can be undone. The day is written on the task's line in your note.
- **Theme colors.** Choose blue, teal, green, amber, rose, plum, violet or graphite in **Settings → Appearance**, in light and dark.
- **More depth.** Pages are lit from above, tiles cast a soft shadow, and the shapes behind them move in two layers.
- **Scheduled tasks follow the edits you allowed.** Under **Same as chat**, a scheduled task can now make the routine edits you allowed in chats, such as marking mail as read. Before, it stopped at them. **Ask first** pauses it for these edits too. Sending, deleting, moving and inviting keep their own permissions. If you allowed routine edits before this version, open the app's **Details** in **Connections** once and select **Confirm** under **Changes**.

## v0.1.20

- **A new design around Start.** Unswitch opens on a page of tiles, with what needs your decision first and tabs across the top. Choose your own tabs and tiles, or ask Unswitch to arrange them. The menu waits behind a button in the corner, and the sections of Settings are pages side by side. To open on a new chat instead, turn off **Settings → Appearance → Open on Start**.
- **Calendar, Inbox and Tasks pages.** See your own calendars, mail and to-do note without a chat model or a scheduled task. Reply, forward, attach files, search, archive and delete mail, add and move events, and turn a message into a task or an event. What is open or selected goes along when you write to Unswitch. What you can change depends on the account.
- **Tiles you describe.** Say what a tile should show, choose how it looks and how often it updates, or use **Keep on Start** on a chart, file or recording from a chat. Twelve kinds of tiles each have a small, medium, wide and large view.
- **Notes stay in step.** A note that changes elsewhere updates while it is open, and a conflict is shown before anything is replaced. Notes are kept in Unswitch or in an Obsidian vault. Notion is no longer a place for notes, and its pages can still be read and edited in chats.
- **Canvas (experimental).** Keep a chat, notes, files and charts side by side in a dock. Turn it on in **Settings → Appearance**.
- **Fixes.** Pairing works in Safari. A tall approval card stops with its top in view. Taking control of a Hosted Browser page keeps working when the page changes under the pointer. Other apps' Markdown stays intact in the note editor, Telebee settings load again, and Garmin and Oura reads respect their date limits.

## v0.1.19

- **Signed email links, credential-scan refinements, and Direct Mail batch isolation.** Redacts JWT and token-bearing email URLs into deduplicated `@mail:` handles across Direct Mail, Gmail, and Outlook so emails with signed web-form or tracking links stay readable without sending tokens to cloud models; allows gated one-time Hosted Browser opening of JWT-only `@mail:`/`@prompt:` links with broker confirmation and redacted browser URLs; reduces prose and form-ID false positives in credential checks; isolates per-message credential blocks in Direct Mail batches and clarifies credential-triggered withholding.
- **Credential-block attribution and Claude Code gateway errors.** Identifies which part of a blocked model request matched a credential (without echoing it), offers the matching recovery step, and separates local Claude Code gateway blocks from Anthropic sign-in expirations.
- **Scheduled-run stop receipts and one-click permission saving.** Surfaces the exact missing broker permission when an automatic scheduled task pauses and lets a signed click on the stopped run card save that read, model, voice, or account-change permission for later runs without replaying.
- **Telebee plugin rename (formerly ClawCall).** Renames the ClawCall calling plugin, tools (`telebee_*`), settings, and locales to **Telebee** and switches endpoints to `https://api.telebee.ai` with `telebee_sk_` API keys (keeping legacy `clawcall_sk_` key compatibility and automatically retiring old `clawcall` vault/settings entries on upgrade; reconnect once in **Skills & Plugins → Telebee** if previously connected).

## v0.1.18

- **ClawCall phone calling & inbound answering plugin.** Connects via OAuth 2.1 (or API key fallback) to place structured phone calls with configurable outbound defaults (assistant name, on behalf of, language, voicemail, live handoff, live check-ins) and synced account preferences (voice, transfer mode, bridged recording, time zone selector), manage inbound contact-group answering rules, receive outbound-polled call alerts, and optionally run strictly isolated read-only live lookups (calendar busy/free windows and selected built-in Markdown notes) honoring existing Connections and Saved permissions. Locked off in scheduled tasks.
- **Unified scheduled permissions & Saved permissions view.** Consolidated scheduled read permissions, Saved permissions management, and plugin Configure controls.
- **Consistent saved model permissions & local model reliability.** Enforces uniform saved model consent across chat, background, and scheduled requests with improved local refusal handling, faster background model selection, and clearer stream error recovery.
- **Long document reading & context windowing.** Full multi-page PDF, Office, and file reading with bounded text windows and context-archive pagination so long documents reach the model intact.
- **Trusted-UI socket reliability.** Eliminates intermittent 502 responses on AF_UNIX broker-to-runtime requests.

## v0.1.17

- **Live OpenRouter free models (testing only).** Setup and model pickers now fetch OpenRouter's live weekly ranking to show the top 3 tool-capable `:free` models with a clear non-production / non-ZDR notice, while paid OpenRouter models and `openrouter/auto` keep strict Zero Data Retention routing.
- **Higher scheduled task concurrency.** Cloud models can run up to 5 scheduled tasks and Today jobs at the same time (up from 2), while local models stay capped at 2 concurrent runs.
- **Saved account-change permissions and combined approvals.** Choosing **Always allow** for verified account changes stores a broker-verified grant for attended chats and can combine action and sensitive-data trust on a single card; scheduled runs continue to stop at changes needing broker confirmation.
- **Hosted Browser image uploads and online text-reading permissions.** Save per-site **Upload images** permission for same-site forms in Hosted Browser (other files and cross-site forms keep per-action review), and save per-provider **Images for reading text** (`online_ocr`) and screenshot trust under **Connections → Chat model permissions**.
- **Today and OpenBudget refinements.** Open Today items and briefs surface **Mark done** directly with **Restore** in **Completed**, and OpenBudget adds **Sign in again** without removing the plugin.

## v0.1.16

- **Remembered read permissions.** Choose **Always allow** in Connections or in the conversation. Searches and follow-up reads for the same account can reuse that choice across chats until you revoke it. Writes, scheduled tasks and other accounts keep their own permissions.
- **Inline approvals.** Permission cards appear in the active conversation. Saving web access or trust from a card or Settings no longer opens a second confirmation. Approving a matching request in Settings clears the open card. An older permission saved only in the chat runtime may need one more confirmation.
- **Private data and desktop access.** The broker checks approved requests before sending data to a model or connected service. This release also tightens file handling on Linux and desktop controls on macOS and Windows.
- **Shop plugin.** Enable Shop to search products, compare options and prepare a cart. Cart and checkout changes require your approval. You complete payment in your browser.

## v0.1.15

- **Clearer permission controls.** Compare what an app can read and change, review exceptions by account, and see which connections a skill needs. Labels and descriptions now keep the same size across permission choices, including on phones.
- **Chat and activity.** Follow a task in the Agent Activity panel and open related files and notes. Chat replies appear as they arrive, and approval buttons stay within reach on small screens.
- **Notes and search.** Find saved files and Markdown notes by meaning. Open a linked note in a side panel to check a detail or edit a checklist without leaving the conversation.
- **Today and scheduled work.** Review pending decisions, see the next step for a goal, and open a weekly draft before sending it. Mail and calendar changes can trigger checks for supported accounts.
- **A visual tour.** The README follows a concert from a ticket sales chart to a morning brief, a checklist, and an email awaiting approval. It includes light and dark screenshots for desktop and phone readers.

## v0.1.14

- **Smoother installs and updates.** Windows updates now automatically refresh the managed WSL 2 guest and helper scripts from the signed release archive when needed instead of halting for a source rebuild. macOS releases precompile the native Swift launcher and helpers (`Unswitch`, `unswitch-observer`, `unswitch-input`, and `unswitch-calendar`) and guard `swiftc` detection so stock Macs without Xcode Command Line Tools install cleanly without triggering a developer-tools prompt. Both the macOS menu bar app and Windows tray now offer one-click **Install Update** for verified signed updates.
- **Today bulk cleanup and deduplication.** Remove finished items and goals from **Completed**, clear **Earlier briefs, snoozed and dismissed items**, and delete finished runs from **Activity and model usage** in bulk while keeping active runs protected, with recurring task and goal deduplication.
- **Hosted Browser navigation.** Improved dropdown, picker, and scrollable popup navigation inside the supervised Hosted Browser.
- **New built-in skills (65 total across 13 categories).** Added **Research & Health** (`openfda`, `clinical-trials`, `europepmc`, `pubmed`) and `workflow-skill-creator`.

## v0.1.13

- **PDF forms and in-app PDF preview.** Fill hybrid AcroForm + XFA PDF forms (such as official IRS forms) into clean passive copies without XFA, and preview filled or attached PDFs page by page inside the side panel using offline sandboxed PNG rendering.
- **Expanded verified policy kernel.** Move card-consent, browser-review, desktop commit-gate, and authorization snapshot assembly into the Kani-verified Rust/WASM policy kernel with generated JS bridges, exhaustive decision tables, tool-policy manifest tracking, and cargo-mutants verification in CI and releases.
- **Today and local model reliability.** Filter unavailable accounts and projects when saving Today settings, recover truncated local model replies with reduced local context, and harden Windows launcher timeouts and HTTPS port-bind retries.

## v0.1.12

- **Organize chats and files in bulk.** Select several chats to move them into or out of a project or delete them together. You can also select and delete multiple files.
- **Find saved files.** Search by keyword or meaning on your device, or browse files from a project's Files tab.
- **Smaller model requests.** Interactive chats load specialized tools as needed. The assistant can read individual guide sections, archive older tool results earlier and skip background memory reviews for simple greetings.
- **Local Qwen on macOS.** Interactive requests take priority over background work. Reasoning budgets and prompt reuse help reduce processing time.
- **Hosted Browser and permissions.** Recover browser pages after interruptions and keep destination approvals visible. Permission checks now cover more account changes and scheduled actions.

## v0.1.10

**Upgrade notice.** Unswitch no longer supports Uber or Signal. Upgrading clears their settings and saved permissions. When the vault unlocks, Unswitch removes both connection records from its vault. Existing chats, encrypted Signal archives and external Uber CLI profiles are preserved. If you linked Unswitch to Signal, you can remove that device in Signal on your phone.

- **Excel in Live Desktop.** Select nonadjacent cells by address without typing into the sheet. On macOS, Live can now identify more cells when Excel reports an unclear click target. Live explains when it cannot verify a control or find a unique cell.
- **Computer Use and Live Desktop.** Gemini Helium is now the recommended Google model for Computer Use. Gemini Live 1 continues to run the voice session and delegates tasks to Helium when you allow it. Your saved Computer Use model stays the same.
- **Hosted Browser.** When Gemini Helium is available, you can switch this chat to it as a browser session starts. You can also keep your current model and continue browsing. Your default model stays the same.
- **Saving attachments.** Save eligible uploads and downloads unchanged to a new file in a shared folder under its existing permissions. The limits are 8 MiB for supported PDFs, Office documents and images, and 2 MiB for text, CSV and TSV files. Attachments with macros or spreadsheet formulas stay in chat.
- **Shared folders on Mac.** Folders stay connected when macOS renumbers the startup disk. Use **Check access** in Settings to reconnect an older grant while keeping chat and scheduled permissions.
- **Excel workbooks.** Generated spreadsheets can include native formulas and number formats. Imported text stays literal.
- **Model connections.** Clearer error messages help diagnose provider failures, and a fix prevents stalled TLS connections during setup.

## v0.1.9

- **Direct email.** Connect multiple mailboxes in **Connections → IMAP / SMTP**. Give each one a label, then choose which account to search, organize or send from. Gmail uses a Google app password. Direct Microsoft sign-in requires a build configured for it.
- **Calendars.** Add a CalDAV server using a provider preset or discover it by hostname. Direct Google Calendar sign-in depends on the build, and Outlook requires a DavMail gateway. See [setup and provider limits](docs/connecting-apps.md#direct-mail-and-calendars).
- **Mac Calendar.** On supported Macs running macOS 14 or later, select calendars you already use in Apple Calendar. Confirm each calendar on the Mac. You can view events and create, edit or delete individual personal events.
- **Permissions.** The new connections ask for read access once per chat by default. The broker checks direct mail and CalDAV requests against the approved account and action, including recipients, attachments and event versions. Web Policies distinguish lookups from changes such as marking a message as read.
- **Hosted Browser.** Save permission to open private links for one specific site across supervised chats. Typing and uploads have separate permissions. Detected secrets still require review.
- **Today.** Include selected calendars in your briefing and choose a writable IMAP / SMTP mailbox for goals that send email.

## v0.1.8

Hosted Browser setup now works when the installation path contains spaces, including the default macOS `Application Support` folder. If setup failed while extracting `/usr/bin/sandboxd`, update Unswitch and select **Retry setup** in Hosted Browser.

## v0.1.7

### Experimental Live Desktop

Live Desktop is **off by default** on macOS and Windows. Enable it in the Computer Use plugin on the host computer, then start a session from Voice Mode. Ordinary Computer Use and Voice Mode keep their existing permissions.

- **Choose what to share.** Google Gemini Live 1 receives microphone audio, images, window titles, field values and other text from the apps or windows you select. Selecting a browser window includes all its tabs. A sharing indicator stays visible outside the browser. Press **Esc** to stop.
- **Control what Live can do.** Detected sends, deletions, payments and posts stop by default. You can allow recognized actions for one session. Unidentified controls stay manual. Earlier testers with legacy grants need to confirm Live access again.
- **Keep reviews private.** Only the starting tab receives full approval cards. Delegating tasks to Gemini 4 Hydrogen and sharing answers back with Gemini Live are separate choices. Both start off and expire with the session.
- **Switch voice modes.** Opening Live setup stops ordinary listening and playback. Live pauses after five minutes without detected speech. Changing the saved Google key ends sharing. If Pause or Stop cannot be confirmed, Unswitch stops renewing the session and warns you to press **Esc**.
- **Review activity.** Chrome tab references survive background refreshes when the target still matches. Live shows the latest action or error. After stopping, expand **Live Desktop activity** in chat to check which steps ran. Recent captions stay in the starting tab.
- **Windows input.** Live verifies controls before typing and supports bracket keys and Ctrl with an arrow key. It can work in a browser with Unswitch open in another window.

### Other improvements

- **Attachments.** Download Gmail and Outlook attachments or Google Drive files into chat. Review the destination and who may have access before uploading a chat file to Google Drive or OneDrive.
- **Hosted Browser.** Routine actions respect your saved permissions within their approved scope.
- **PDF forms and OCR.** Fill existing PDF forms in place. If offline text recognition is incomplete, you can choose whether to share the affected pages with the selected vision model.
- **Windows updates.** Recovery codes display and copy in full. Updates can repair stale WSL workers and avoid a Rust toolchain self-update during guest setup.

## v0.1.6

- **Faster Computer Use & broker commit gate** adds a broker-owned macOS input helper (`unswitch-input`) under its own offline, zero-write Seatbelt profile, up to 25-action single-window non-commit batches (`desktop_act_batch`) with live per-step verification, single-action redacted post-action screenshots, exact `CGWindowID` redaction disambiguation for multi-window apps, and a default-on broker commit gate that pauses before sending, deleting, paying, or publishing.
- **Session auto-approve for Computer Use** adds a click-only **Auto-approve `<app>` for this session** checkbox on Computer Use approval and commit-gate cards, scoped to that app and chat and cleared immediately on **Esc**, settings changes, or revocation.
- **Interruptible local Voice Mode** lets you speak while desktop actions are running to pause and say **Stop** (or localized **Parar** / **Спри**) or redirect the assistant mid-run, with a one-tap mute toggle and strict separation so barge-in audio can never approve cards.
- **Hosted Browser pointer gestures & layout bounds** adds `browser_pointer` coordinate and ref-drag interactions plus optional `includeLayout` viewport bounds on `browser_snapshot` for custom non-ARIA widgets, grids, and canvases.
- **Installer restart verification** restarts running Unswitch installs cleanly on macOS, Linux, and Windows during updates and verifies the new build and file worker before completing.

## v0.1.5

- **Workspace recovery on macOS** restores the original encrypted work disk if it becomes unmounted while Unswitch is running. Unswitch checks the disk identity before resuming and preserves active work.
- **Chat errors** now distinguish a local worker that could not start from a model request that failed. OpenRouter errors show more detail when available, including rate limits, access denials and interrupted replies.
- **Obsidian** stays connected when an unrelated shared folder loses access. Reconnect shows progress and reports whether Unswitch could read the vault. It also explains missing permission, timeouts and unavailable file isolation.
- **Streaming replies** reveal Markdown more smoothly, respect reduced motion and let you scroll back to read earlier text.
- **Uber** added single-window sign-in and kept accounts linked when ride access was unavailable.
- **Website reading** now finishes processing buffered responses when an HTTPS connection closes cleanly.

## v0.1.4

- **Today** brings your morning briefing, upcoming meetings, requests and completed work together. Choose sources and hours in **Settings → Today**. Weekday checks start at 8 AM and repeat every two hours by default while your computer is awake and Unswitch is running.
- Assign a goal by voice, in chat or from **Today → New goal**. Follow progress, review drafts, give direction or pause work. A goal can send to one specified email address or update a specific note when your existing permissions allow it.
- Choose private desktop alerts on each supported browser. Paired devices share the same read, snooze and dismissal state. Today is available in English, Brazilian Portuguese and Bulgarian.
- **OpenBudget** adds optional, read-only access to balances and transactions across linked US bank and card accounts. Review its [setup and permissions](plugins/openbudget/README.md) before connecting.
- **Uber** was introduced as an optional plugin for fare estimates, trip status and explicitly approved on-demand rides.
- **Visuals & structured response cards (`@unswitch/cards`)** expands the Visuals plugin with change summaries, recommendations, interactive decision forms, editable drafts, progress trackers, cited findings, clause reviews, radial gauges and comparison bars—plus upgraded thinking and tool-activity chrome across chat, voice and Markdown/PDF exports.
- **Encrypted local storage** protects local app state at rest and reconciles runtime storage safely across restarts, including improved Windows DPAPI reliability.
- **Connections & privacy hardening** finds existing Composio accounts before starting sign-in, lets you refresh or pick healthy accounts, and extracts published event metadata from JavaScript-only event pages.
- **Read permissions** now offer one visit, an exact page or the displayed domain for ordinary website reads in private chats. Read filters that may include private data get their own revocable permission for the verified destination. Saved OpenBudget reads cover routine pagination and date ranges.

## v0.1.3

- Choose **Български** in Setup or **Settings → Appearance → Language**. Bulgarian covers the interface, approval messages, all 60 built-in skills and all eight plugin listings. Thanks to the contributor of [PR #33](https://github.com/unswitch-agent/unswitch/pull/33).
- Use **Да** or **Не** to answer a Bulgarian voice approval. Local playback uses an installed Bulgarian device voice when available. Otherwise the words stay on screen. Standard local podcasts still support English and Brazilian Portuguese.
- Search skills and group custom categories in Cyrillic. Computer Use and memory checks now recognize common Bulgarian action and permission phrases.
- Additional languages load on demand. Messages can use language-specific plural forms and shared setting labels. Plugin manifests discover translations automatically.
- Contributors can [add a language](docs/extending.md#2-adding-a-new-language-locale) and run `npm run test:locales` without building the guest VM.

## v0.1.2

- Install and update prebuilt releases without Git, the GitHub CLI, or a GitHub account. Unswitch verifies the release signature and the downloaded files locally.
- Upgrading from v0.1.1? Run the [new installer](https://www.unswitch.com/#start) once. You can then use `unswitch update` without signing in to GitHub.

## v0.1.1

### Highlights

- **Hosted Browser plugin (disposable VM Chromium):** Opt-in, supervised web browsing inside a read-only Gondolin Linux VM with live view, user takeover, encrypted cookies/logins, and Web Policy enforcement.
- **Built-in offline Email & Drive Attachment Reader + OCR:** Inspect PDF, Office (`.docx`, `.xlsx`, `.pptx`), plain text, and image attachments (with offline English & Portuguese OCR) directly without saving copies to Files.
- **Standup Comedy & Music Generator plugins + Shared ElevenLabs Key:** Two new ElevenLabs-powered audio plugins that automatically reuse the single ElevenLabs API key configured in **Settings → Voice**.
- **Smarter public URL reading (`web_fetch` first):** Public articles, blog posts, documentation, and papers are read directly via built-in **Website reading** (`web_fetch`); Hosted Browser is reserved strictly for interactive browsing, JS-only web apps, or sites needing user assistance/sign-in.
- **Security, recovery, and release-verification hardening:** Tighter sandbox checks, folder/vault reconciliation, transcript privacy, restore boundaries, schedule recovery, and attested installer/release checks.

---

### New Features

#### Hosted Browser Plugin (`Skills & Plugins → Hosted Browser`)
- **Isolated, disposable Chromium VM:** Runs headless Chromium with its own Linux sandbox inside a hardware-accelerated Gondolin Linux VM (`HVF` on Apple Silicon Mac or `/dev/kvm` on Linux/WSL 2; max 1 active VM globally). Enabling the plugin automatically downloads cryptographically verified Alpine/Chromium packages in the broker and assembles the Browser VM image inside an offline OS sandbox—no terminal commands required.
- **Live supervised viewport & takeover control:** Streams a live view on desktop and mobile with **Take control** / **Hand back**, presence pause, **Show Hosted Browser** multi-window handoff, **Reconnect**, and immediate **Stop**.
- **Granular browser permissions & encrypted vault state (`Settings → Browser`):**
  - Manage exact site access, third-party site resource loading, AI typing permissions, and per-session approvals (**Allow actions for this session** and **Allow site resources for session**).
  - Automatically encrypts and reuses cookies in the OS vault across chats for approved sites, with one-click per-site or global **Clear cookies**.
  - Stores encrypted **Saved logins** that can be filled only by the user during **Take control** (the assistant never sees passwords and `browser_type` refuses password fields).
  - Supports reviewed chat file uploads (up to 10 files / 12 MiB per batch); downloads and WebSockets remain disabled.
- **Policy & schedule guardrails:** Enforces **Web Policies** and installed connector web protections on every navigation and subresource request, and stays unconditionally locked off in scheduled tasks.
- **`web_fetch`-first web routing:** System prompts, tool descriptions, plugin instructions, and the built-in Unswitch guide explicitly route public URL/article/paper reading through built-in `web_fetch` first, reserving Hosted Browser strictly for interactive browsing, JS-only apps, or user-assisted sign-in/2FA/CAPTCHA flows.

#### Built-in Offline Attachment Reader & OCR
- **Read without saving:** Analyze up to 10 listed attachments per account (up to 20 MiB each) from Gmail, Outlook, Google Drive, iCloud Mail, Proton Mail, and Yahoo Mail without saving copies into **Files**.
- **Broad offline extraction + OCR:** Runs inside the offline confined document worker to extract text from PDFs, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), plain text, and JPEG/PNG images, plus offline English and Portuguese OCR (`tesseract.js-core`) for scanned PDFs (up to 4 scanned pages per call) and images.
- **Direct mail & per-account Temporary downloads policy:** Direct mail connections (**iCloud Mail**, **Proton Mail**, **Yahoo Mail**) read attachments locally without Composio. For verified hosted Gmail, Outlook, and Google Drive accounts, **Connections → `<App>` → Details → Temporary downloads** lets you choose **Ask first**, **Allow**, or **Block** with clear 24-hour Composio R2 staging disclosure and exact message/file binding.

#### Standup Comedy & Music Generator Plugins (Shared ElevenLabs Key)
- **Standup Comedy (`Skills & Plugins → Standup Comedy`):** Turns pasted text, public URLs (via `web_fetch`), attached files, shared folders, or connected app updates into a performed standup comedy set recorded with ElevenLabs Text-to-Dialogue (`eleven_v4`) expressive audio tags, optional comedian voice selection, outbound sensitive-data review, and playable/downloadable MP3 output with an expandable transcript.
- **Music Generator (`Skills & Plugins → Music Generator`):** Composes original vocal songs (structured lyrics with strict anti-imitation copyright guardrails) or instrumental tracks using ElevenLabs Music (`music_v2_5`, requires a paid ElevenLabs plan), with single-retry `bad_prompt` recovery, outbound sensitive-data review, and playable/downloadable MP3 output displaying style and lyrics.
- **Single shared ElevenLabs API key:** Configure your ElevenLabs API key once in **Settings → Voice** (or in any audio plugin's **Details**) and automatically reuse it across **Voice Mode**, **Podcast**, **Standup Comedy**, and **Music Generator**—with unified status sync and atomic sensitive-data trust clearing when the key is changed or removed.
- **Scheduled tasks & bilingual UI:** Both plugins are opt-in in **Skills & Plugins**, default off in **Connections → Scheduled task access → Tools**, and ship with full English (`en`) and Brazilian Portuguese (`pt-BR`) localization and updated Unswitch guide documentation.

---

### Security, Reliability & Developer Improvements

- **Runtime permissions & recovery hardening:** Strengthened sandbox evidence verification, host-folder reconciliation against surviving vault credentials, permission commit rollback, and scheduled-task recovery after interruptions or restarts.
- **Transcript privacy & safe backup restore:** Keeps full private payloads available for live review while persisting only receipts, and enforces strict restore boundaries so unmapped memories/chats are rejected and imported scheduled tasks/web grants never auto-activate.
- **Release integrity & installer verification:** Added signed installer provenance checks (`gh attestation verify`), release archive & WSL qualification checks, synchronized installer helpers, and an enforced frontend initial-bundle gzip budget (`350 KB`).
- **Process & CI reliability:** Fixed stdio guest stdout draining and `BrokerChildHandle` shutdown handling, and hardened macOS, Linux, and Windows CI/CodeQL workflows.

---

## v0.1.0

Initial open-source release of Unswitch.
