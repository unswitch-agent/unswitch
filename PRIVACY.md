# Privacy Policy

Last updated: December 30, 2026

This policy covers the Unswitch app and the website [www.unswitch.com](https://www.unswitch.com/).

**In short**

- Unswitch runs on your computer. It has no Unswitch account, and its publisher runs no server that receives your chats, files, passwords or connected accounts.
- The app has no analytics, advertising or tracking, and sends no usage or crash reports to its publisher.
- Your data leaves your computer when you use an online service with Unswitch, such as a cloud AI model or a connected app. This policy lists what each one receives.

## Who is responsible

Mat Velloso publishes Unswitch as open-source software and is responsible for this policy. [Contact](#contact) explains how to get in touch.

Each online service you use with Unswitch is responsible for the data it receives, under its own privacy policy and your agreement with it. If you got Unswitch from someone else, or a changed version of it, that version may handle data differently.

## What stays on your computer

Unswitch saves these in a private folder on your computer:

- chats, including what the assistant read from connected apps to answer you
- memories, notes, files, projects, tasks and tiles
- the mail and events shown on the Inbox and Calendar pages
- settings and permissions
- sign-ins, passwords and keys for the services you connect

Unswitch encrypts this data. Sign-ins, passwords and keys are kept in a separate encrypted vault. Some things stay readable, such as ZIP exports, log files, downloaded models, and files or Obsidian notes stored outside Unswitch. The [security document](SECURITY.md) explains the protections and their limits.

The page you use Unswitch in keeps one sign-in cookie, along with drafts and display choices, in your browser. They work only with your own copy of Unswitch.

Ordinary Voice Mode turns your speech into text on your computer.

## What leaves your computer

Unswitch sends data straight from your computer to the services below. Each one also sees your internet (IP) address, as any online service does.

| Service | What it receives | When |
| --- | --- | --- |
| **Cloud AI model** you choose, such as OpenRouter, ChatGPT, Claude, Google Gemini, Mistral, TrustedRouter or your own Azure AI Foundry resource, where Anthropic also processes what you send to Claude | Your messages, instructions, relevant memories, and the files and app content used to answer you | When you chat, or when a task, tile or other feature uses that model |
| **A model server of your own**, which you add by its address | The same as a cloud AI model. Whoever runs that server, and any gateway or service behind it, can read it | When you chat, or when a task, tile or other feature uses one of its models |
| **Apps you connect**, such as Dropbox, mail and calendars | Your sign-in, searches, and the changes and messages you make | When you ask, when a task you set up runs, or when a page you turned on updates |
| **Composio**, for apps connected through it | Your sign-ins to those apps, and the requests and content that pass between them and Unswitch | When you connect or use those apps |
| **Web search**: DuckDuckGo and Wikipedia | The search text | When the assistant searches the web |
| **Websites** | The address requested, and anything you send there | When the assistant opens a page, or you ask to see the pictures in an email |
| **Google Gemini**, for Live Desktop | Your microphone, and pictures and text from the apps you select | Only during a Live Desktop session, which is off by default |
| **ElevenLabs** | Text to be spoken, or descriptions of music | Only if you choose it for voices or music |
| **Other plugins and custom servers** you turn on | What the plugin needs for your request | When you use them |
| **Tailscale** | Connection details for your devices | Only if you use Unswitch from a phone or another computer |
| **Push services** of browser makers: Google, Apple or Mozilla | An address for your phone, and when a notification was sent. The text is encrypted for your phone and only says that something waits | Only if you turn on notifications on a phone or tablet |
| **Download sites**: GitHub, Hugging Face, Node.js, Alpine Linux, npm and PyPI | A request for the file or package | When you install or update Unswitch, check for updates, add a local model or optional component, or the assistant needs a package to run code |
| **OpenRouter** | A request for its public list of models, with the app’s name and version | When you open the OpenRouter setup or use its models |

If you choose a local model, your chats are answered on your computer. Connected apps, web search and the other services above still receive data if you use them.

These services decide how long they keep data and whether they use it to train AI models. For paid models on OpenRouter, Unswitch asks for zero data retention. Free models there don’t guarantee it. On TrustedRouter it asks for zero data retention on every request. Check a service’s settings and policy before you share sensitive information.

## Dropbox

If you connect Dropbox, you sign in on Dropbox’s own page. Unswitch never sees your Dropbox password.

- **What Unswitch can access.** Your account’s email address and ID, your files and folders and their details, and who they are shared with. This includes shared and team folders you can open. It can also change, delete and share files.
- **What it’s used for.** Only what you ask for in Unswitch, including tasks and features you set up. Unswitch asks before it makes a change, unless you allowed that kind of change.
- **What is kept.** Your email address, account ID, the label you chose and Dropbox’s access tokens stay in the encrypted vault on your computer. Text read from your files can stay in your chats, which are also encrypted there. Unswitch doesn’t keep a copy of the file it read.
- **Who receives it.** Requests go from your computer directly to Dropbox. The publisher of Unswitch receives none of it. If you use a cloud AI model, that service receives the file names and text needed to answer you. Another connected app receives Dropbox content only if you ask for that, for example by emailing a file.
- **What it’s never used for.** The publisher doesn’t sell your Dropbox data, use it for advertising or use it to train AI models.
- **How to stop.** Disconnect the account under **Connections → Dropbox**. This deletes its tokens and account details from your computer. To withdraw the access at Dropbox too, remove Unswitch from your [connected apps](https://www.dropbox.com/account/connected_apps). Text already in a chat stays until you delete that chat.

The publisher of Unswitch, not Dropbox, is responsible for the privacy, security and integrity of the Dropbox data that Unswitch handles. Dropbox doesn’t endorse or sponsor Unswitch.

## Your choices

- **See and take your data.** **Settings → Advanced → Export everything** saves a readable copy. It leaves out sign-ins, keys and permissions.
- **Delete some of it.** You can delete chats, memories, notes and files in the app. Deleting a chat leaves its files in **Files**, where you can delete them too.
- **Delete all of it.** Choose **Start over** under **Settings → Advanced**, and tick the box there to remove saved model and plugin keys too. Or run `unswitch uninstall --purge-data` to remove the app and its data. Your own backups and exports stay until you delete them.
- **Limit what is shared.** Choose a local model, turn memory off, disconnect an app, or change what the assistant may read and change under **Connections**.

Unswitch keeps your data until you delete it, apart from items with a shorter life, such as past calendar events. Deleting something here can’t remove copies that another service already received. Ask that service to delete them.

Depending on where you live, you may have a legal right to see, correct, delete or move your personal data, or to object to its use. The publisher can’t reach the data in your copy of Unswitch, so use the choices above. For data held by another service, contact that service. For the website, see [Contact](#contact).

## Security

Unswitch connects to Dropbox and its other built-in services over encrypted connections, asks before most changes, and limits what each part of the app can reach. No software is completely secure, and the assistant can make mistakes. Keep your computer and backups protected.

## The website

- **Visits.** The home pages use [Umami](https://umami.is/privacy), run by Umami Software, Inc., to count visits. It records the page, the site you came from, your browser, device type, screen size, language and approximate location, and actions such as opening a demo or copying the install command. It uses no cookies. Umami uses your IP address briefly to estimate your location and to tell visits apart, and doesn’t store it with the visit.
- **Hosting.** The website runs on Google Cloud, which records standard request details, such as your IP address, to deliver and protect the site.
- **Videos.** Video previews and the player come from YouTube, so Google receives your IP address when they load.
- **Your browser** remembers the colors and theme you choose there.

The publisher uses this information to run and improve the website and doesn’t sell it.

## Contact

For a question or request about privacy, [open an issue on GitHub](https://github.com/unswitch-agent/unswitch/issues/new?title=Privacy%20question). Issues are public, so leave out personal details and ask for a private way to continue. If you write there, GitHub and anyone reading the issue can see what you post.

Report a security problem privately through [GitHub’s vulnerability form](https://github.com/unswitch-agent/unswitch/security/advisories/new).

## Changes to this policy

Changes appear on this page with a new date. The [history of this page](https://github.com/unswitch-agent/unswitch/commits/main/PRIVACY.md) shows every earlier version.
