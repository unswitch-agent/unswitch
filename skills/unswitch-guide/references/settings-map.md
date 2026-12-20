# Unswitch UI & Settings Map (en / pt-BR / bg)

Use these exact screen, section, and button names when guiding the user. Always reply in the user's interface language unless they ask in another language.

## Today / Hoje / Днес

**Today** is off by default. Pause checks and active goals here, or turn it off.

To find a briefing source, choose **Open in Gmail** next to the message subject. If the conversation does not open, try **Search Gmail** in the matching account. **View activity** opens the Unswitch run. Older reports may have only that link.

**Today → Customize** opens **Settings → Today**. Select accounts, Slack channel IDs, Notes, memory and projects. Choose days, morning brief time, active hours, frequency, meeting reminders, background model and alerts. Use **Check now** (*Verificar agora* / *Проверка сега*) to refresh. **New goal** (*Novo objetivo* / *Нова цел*) starts an assignment after review. For blocked work use **Review in chat** (*Revisar na conversa* / *Преглед в чат*). In **Completed** (*Concluídos* / *Завършени*), use **Select** (*Selecionar* / *Избор*) to select and delete finished items or goals while keeping run activity in the log.

Saving Today settings removes unavailable accounts and projects from Today. Select a reconnected account again to include it. If no sources remain, select a source or turn Today off. Saving keeps existing read permissions.

## Bulgarian navigation and Settings

Use **Настройки → Облик → Език → Български** to select Bulgarian. The language also sets the assistant’s default reply language.

| Sidebar | Bulgarian | Settings | Bulgarian |
| --- | --- | --- | --- |
| New chat | Нов чат | Model | Модел |
| Search | Търсене | Personality | Личност |
| Projects | Проекти | Notes & To-Dos | Бележки и задачи |
| Scheduled tasks | Планирани задачи | Voice | Глас |
| Memory | Памет | Appearance | Облик |
| Files | Файлове | Startup | Стартиране |
| Notes | Бележки | Privacy and security | Поверителност и сигурност |
| Connections | Връзки | Help | Помощ |
| Skills & Plugins | Умения и плъгини | Advanced | Разширени |
| Settings | Настройки | | |

In **Връзки**, distinguish **Първо питане** (Ask first) from **Винаги с доверие** (Always trust). A spoken **Да** or **Не** decides only the current request. Local Bulgarian playback needs a Bulgarian voice installed on the device. Without one, read the prompt and the full review on screen.

## Sidebar Navigation

### Top Menu
- **New chat** (`Nova conversa`) — Start a new conversation (`Cmd/Ctrl + Shift + O`).
- **Search** (`Buscar`) — Open the command palette to jump to chats and pages (`Cmd/Ctrl + K`).
- **Projects** (`Projetos`) — Group related chats, uploaded/created files, project-level instructions, communication style, and project-only memory.
  - *Moving an existing chat into a project:* Use the folder-arrow button (**Move to project** / **Change project** — `Mover para projeto` / `Trocar projeto`) in the chat header, open the chat's `...` menu (**Move to project** / **Remove from project** — `Mover para projeto` / `Remover do projeto`), drag a chat onto a project in the sidebar, or click **Add existing chat** (`Adicionar conversa`) inside a project.
  - *Bulk actions on chats:* Click **Select** (`Selecionar` / `Избор`) in the sidebar **Conversations** section or inside a project's **Chats** tab to pick multiple chats (supports Shift+Click range selection and **Select all**), then **Move** them to a project (or remove them from a project) or **Delete** them together.
- **Scheduled tasks** (`Tarefas agendadas`) — Create, edit (including schedule, model, project, and per-task automatic timeout defaulting to 30 min), turn any existing chat into a scheduled task via the calendar-clock button in the chat header or `...` → **Turn into scheduled task** (`Transformar em tarefa agendada`), pause/resume, inspect **Needs approval** (`Precisa de aprovação`) cards (also shown in the run's chat), choose **Save permission** (`Salvar permissão`) for future runs, view stage-specific errors/timeouts, click **Run now** (`Executar agora`) to test interactively, or **Open last chat** (`Abrir última conversa`).

### Your data (`Seus dados`)
- **Memory** (`Memória`)
  - Global **Remember things between chats** toggle, **Suggested to remember** (`Sugestões para lembrar`) review queue (with 1-click **Save**, **Edit**, scope selection between **Personal** and a **Project**, and **Dismiss**; project-specific suggestions also appear under **Projects → `<Project>` → Memory** and inline in chat), search, **What I remember** / **Map** tabs (entities map automatically and can be adjusted in chat), **Add a memory**, **Find notes by meaning** local search, and per-memory expiration or forget actions.
  - Individual chats can pause memory via `...` → **Don't remember this chat** (`Não lembrar desta conversa`).
- **Files** (`Arquivos`) — All uploaded, received, and assistant-created files saved locally on this computer (filterable by **General** / `Geral` or by project). Search saved files by keyword or on-device semantic meaning (reusing the shared multilingual embedding model), and click **Select** (`Selecionar` / `Избор`) to delete multiple files at once.
- **Notes** (`Notas`) — Built-in Markdown Notes or connected Obsidian vault workspace (disabled while **Notion** is selected as the main notes app).

### Capabilities (`Recursos`)
- **Connections** (`Conexões`)
  - **Built-in connectors** (`Conectores integrados`): **Web search** (`Busca na web`), **Website reading** (`Leitura de sites`).
  - **Chat model permissions** (`Permissões do modelo de conversa`): **Saved memory & instructions**, **Connected apps & MCP tools**, **Local files & notes**, and **Sensitive data check** (`Verificação de dados sensíveis`).
  - **Chats with access to health data** (`Conversas com acesso a dados de saúde`) & **Per-chat read access** (`Acesso de leitura por conversa`): Inspect and revoke active per-chat connector read, desktop read, **Full desktop control** (`Controle total da área de trabalho`), and Other-app conversation grants.
    - **Full desktop control** applies to the approved model across tasks in the same chat. Press Esc to stop the current task. Revoke access here to withdraw the grant.
  - **Scheduled task access** (`Acesso das tarefas agendadas`): Modal listing **Tools** (`Ferramentas`, including scheduled lookup trust for **Connected app discovery** / `Busca de aplicativos conectados` [**Same as chat** / **Ask first** / **Always trust**] and per-provider scheduled read permissions for **Garmin** and **Oura** [**Same as chat** / **Ask before reading** / **Allow reads without asking**] when enabled), **Shared folders** (`Pastas compartilhadas`, per-folder scheduled permissions independent of chat), and **Apps** (`Aplicativos`) controls for background runs.
  - **IMAP / SMTP** connects multiple mailboxes. Gmail, Outlook.com, Hotmail and Live addresses select the service automatically. Choose Gmail or Microsoft 365 for a custom domain. Use a Google app password with 2-Step Verification or sign in at Microsoft on this computer if available. If direct sign-in is unavailable, use the separate Gmail or Outlook connection through Composio. Microsoft mailboxes must allow IMAP and authenticated SMTP. For another service, enter public IMAP (TLS 993) and SMTP (TLS 465 or STARTTLS 587) server names. Confirm both servers with the provider before entering a password.
  - **Mac Calendar** is a separate connection on supported installations of macOS 14 or later. Open Unswitch on the host Mac. For a missing account, open Apple Calendar, select **Calendar → Add Account**, choose Google, Microsoft Exchange or the provider and enable Calendars.
    - Select **Choose Mac calendar** (*Escolher calendário do Mac*). macOS requests full access to all calendars. Unswitch lists their names and accounts. Select a writable calendar, add an optional label and choose **Connect**. Verify the account and calendar in the Mac dialog before confirming. Use **Add another calendar** for each additional calendar.
    - Use **Refresh list** after adding an account or canceling confirmation. Check **System Settings → Privacy & Security → Calendars** on that Mac to grant or revoke full access. Reconnect a renamed calendar or account.
    - Ask to list connected calendars or events in a date range. Create, edit or delete individual personal events. List events before editing or deleting and list again after any change. Apple Calendar handles invitations, meetings and recurring event changes. macOS syncs events to the provider, including to shared calendars.
  - **CalDAV → Calendar provider** sets up calendar servers separately from IMAP / SMTP and Mac Calendar. Choose the service that hosts your calendar, even if you use a custom domain. Users do not need to register an OAuth client.
    - **Google Calendar** fills in the primary CalDAV address from the email. Sign in with that Google account on the computer running Unswitch. Google requires OAuth and rejects app passwords here. A build without publisher-enabled Google sign-in still lets users copy the address. Create new events in Google Calendar because its CalDAV server lacks the required overwrite protection.
    - **Outlook** requires the public HTTPS site of a DavMail gateway. Enter the email and site, including any installation folder. Unswitch adds `/users/<email>/calendar/` automatically. Use only the password issued for the gateway. Never enter a Microsoft password. Outlook has no native CalDAV endpoint. Delete events in Outlook because DavMail skips version checks on deletions.
    - **Apple iCloud** saves the account under **iCloud Calendar**. With two-factor authentication enabled, generate an app-specific password at [account.apple.com](https://account.apple.com/) under **Sign-In and Security** and enter it in the form.
    - **Fastmail** and **Yahoo Calendar** fill in their calendar servers. Use the link to generate an app password with calendar access. Fastmail Basic plans exclude CalDAV.
    - **Nextcloud** needs the public HTTPS site address, including any installation folder. Unswitch adds `/remote.php/dav/` and links to that site’s **Personal settings → Security** for an app password. Supply the Nextcloud username if it differs from your email.
    - **Other CalDAV server** accepts a public hostname such as `calendar.example.com`. Unswitch checks `/.well-known/caldav` over HTTPS on port 443 and stays on that host. If discovery fails, enter the provider’s exact HTTPS CalDAV URL. Never guess the address or credentials.
    - For password-based accounts, verify the destination before entering the password and choosing **Test and connect**. Adding a calendar leaves email and other services unchanged.
  - **Connections → app → Details → Refresh** checks each account. A built-in Composio app can show **Needs attention** while another account works. **Reconnect** first checks for a healthy existing connection. Use **Open Composio Connect** when offered to repair the affected account.
  - Unswitch checks for existing accounts before opening a sign-in page. If no tab opens, use **Open the sign-in page** or **Open Composio Connect** when offered. On a new machine, sign in to the same Composio account. **Connect** reuses verified accounts. Reserve **Add account** for a different account. If Unswitch cannot verify an account, retry **Refresh** or check the existing entry in Composio.
  - If you left sign-in unfinished and the link expired, choose **Connect** again. Once the account is verified, a previously disabled app stays off until you choose **Turn on**.
  - Search locally for an app, account label or purpose. Filter to **Connected**, **Messaging**, **Meetings**, **Mail & calendar**, **Files & docs**, **Web** or **Other apps**. Clear the search for Composio discovery.
  - **Messaging on this computer → Telegram** uses a dedicated bot with no webhook or other client. Send `/newbot` to **@BotFather**, enter the token in Connections and choose **Get pairing link**. Open the private link from your own account and tap **Start** within five minutes. Return to Unswitch, choose **Finish pairing** and check the paired user. Disconnect immediately if it is wrong. The link grants control to whoever redeems it.
  - Keep Unswitch running. Text your bot privately to start a request. Use `/new` for a fresh chat. Only recent direct texts from the paired account are commands. Bot chats lack end-to-end encryption. Saved chat permissions apply. Approve requests and sensitive replies inside Unswitch. If the local reviewer is unavailable, even simple replies need approval. A request expires after ten minutes. Computer Use and the code workspace are unavailable. Use **Disconnect** to remove the token. Revoke it at BotFather if exposed.
  - **Telegram read permissions**. In **Details**, turn on **Collect new messages**, then choose **Ask every time** (default), **Ask once per chat** or **Always allow**. Turning it off resets the read permission. Revoke an individual chat under **Connections → Per-chat read access**. Only a click can save **Always allow** from a review.
  - Enable **Collect new messages** only with permission. Add the bot to a group or channel, or enable Secretary Mode in BotFather and select private chats in Telegram. Visibility depends on Telegram's settings. The buffer holds up to 100 new texts across chats for at most 24 hours. Turning collection off clears it. Approved results in Unswitch chat history remain until deleted. There is no full inbox import.
  - **Account reads** saved on a card appear under the read choices in **Connections → app → Details**. Use **Revoke** beside the account or mailbox. **Temporary downloads** has its own account setting. When both permissions are missing, the first card offers to remember reads and covers the listed downloads once.
  - **Google Meet**, **Microsoft Teams** and **Zoom** each have a separate account and read policy in **Connections**. A Meet or Teams link by itself creates no calendar event. Use Google Calendar or Outlook for invitations. Review each meeting creation and send separately.
  - **Google Meet** creates restricted links by default. Look up a past conference by date and time to find participants, recording details and transcript text. Check that a recording or transcript was captured and processed and the selected account can access it.
  - **Microsoft Teams** uses work or school accounts. Search messages and read chats and channels. Send plain text after review. For mentions, attachments or rich text, open Teams.
  - **Zoom** lists and schedules meetings. Instant meetings stay out of the list. Give guests the attendee link. Cloud recordings require an eligible plan and recording enabled. Use Zoom for downloads.
  - **Connections → Gmail, Outlook or Google Drive → Details → Temporary downloads** (*Downloads temporários*) controls Composio’s 24-hour Cloudflare R2 copy for each verified account. Choose **Ask first** (*Perguntar antes*, default), **Allow** (*Permitir*) or **Block** (*Bloquear*). Removing access prevents future downloads. Existing remote copies expire on Composio’s schedule.
  - **Composio connections** (`Conexões do Composio`), **Other apps** (`Outros aplicativos`), and **Direct connections** (`Conexões diretas`): Manage Composio sign-in and **Tool discovery & sensitive data** (`Busca de ferramentas e dados sensíveis`: **Ask first** / **Always trust**), connect/reconnect built-in accounts and open **Details** (`Detalhes`) for access level, read policy, **Sensitive data check**, and **Sensitive changes** (including per-recipient **Send emails and chat attachments** / *Enviar e-mails e anexos da conversa* under **Limit to a destination** / *Limitar a um destino*). Under **Other apps**, search Composio, click **Connect & permissions** (`Conectar e permissões`) to inspect status, **Sensitive data check** (`Verificação de dados sensíveis`: **Ask first** / **Always trust**), duplicate-connection cleanup links (`connect.composio.dev`), or active conversation grants, use the row's inline permission dropdown (**Ask first** / **Off**; legacy **Read only** entries show **Switch to Ask first**), click **Remove** (`Remover`) on the row or **Remove connection** (`Remover conexão`) inside **Connect & permissions**, and **Refresh status** (`Atualizar status`).
- **Skills & Plugins** (`Habilidades e Plugins`)
  - Toggle built-in skills, custom user skills, and built-in plugins (**Podcast** / `Podcast`, **Standup Comedy** / `Comédia Stand-up`, **Music Generator** / `Gerador de Música`, **Visuals** / `Visualizações`, **Garmin Connect**, **Oura Ring**, **OpenBudget**, **Computer Use & Fast-Forward** / `Uso do Computador e Fast-Forward`, **Hosted Browser** / `Navegador Isolado`).
  - Open **Details** (`Detalhes`) on any plugin to configure plugin-specific settings (voice quality, shared ElevenLabs key & sensitive data check, standup comedian voice, Garmin/Oura auth, **Hosted Browser** automatic sandboxed VM image setup/progress/removal, virtualization readiness & live metrics, **Health data reads** / `Leitura de dados de saúde` [**Ask once per chat** or **Allow without asking**] and **Allow in scheduled tasks** / `Permitir em tarefas agendadas` [**Same as chat**, **Ask before reading**, or **Allow reads without asking**], blocked bundle IDs, and **Computer Use & Fast-Forward**'s guided **Setup guide** / *Guia de configuração*, which asks once on plugin add to turn on both **Computer Use** and **Fast-Forward**, checks `agent-desktop` status across macOS, Windows, and Linux, prompts for missing macOS permissions with **Show Unswitch.app** / *Mostrar Unswitch.app*, runs a live **Test hotkey** / *Testar atalho*, configures the **Computer Use model** and optional **Escalation model** (*Modelo de escalonamento*), includes the default-on **Pause before sending, deleting, paying, or publishing** (*Pausar antes de enviar, excluir, pagar ou publicar*) broker commit gate under **Full control** (*Controle total*) whose opt-out requires OS-level host confirmation, and **Computer Use speed** / *Velocidade do Uso do Computador*, which shows and saves local step timings).
  - For **Computer Use**, the recommended Google model is **Gemini Helium** with low thinking effort. On OpenRouter, Unswitch recommends Helium when a Zero Data Retention endpoint is available and otherwise keeps Gemini 4 Hydrogen. You can choose a different model in **Details**. This choice does not affect Live Desktop.
  - **Live Desktop** is a separate experimental option under **Computer Use & Fast-Forward → Details**, off by default. It requires macOS or Windows, **Full control**, host confirmation and a Google Gemini API key. Start in **Voice Mode** on that computer. Select whole apps or individual windows and review what Google will receive each session. Live blocks detected sends, deletions, payments and posts unless you separately allow them at the start. Unidentified controls stay manual. Only the initiating tab receives review details. Removing or replacing the Google key ends Live. Unswitch selects **Gemini Live 1** for sharing and control, plus **Gemini Helium** only for optional delegated tasks. Returning delegated answers to Live is a separate option. Both options start off. The native sharing indicator stays visible outside the browser. Press **Esc** to stop.
  - **OpenBudget → Details** (`Detalhes`) lets you link accounts in OpenBudget, sign in and choose **Ask every time** (`Perguntar sempre`) or **Always allow** (`Permitir sempre`) separately for account and investment reads. Investor is required for holdings, activity and investment categories. Enable scheduled access separately under **Connections → Scheduled task access → Tools**.
  - Manage offline semantic skill search model download (**129 MB**).

---

## Settings (`Configurações`)

1. **Model** (`Modelo`)
   - **Default model for new chats** (searchable across all available models for connected providers) and **Default thinking effort**.
   - **Prompt cache retention** (`Retenção do cache de prompt`): Choose **Standard (5 min)** (`Padrão (5 min)`) or **Extended (1 hr)** (`Estendido (1 h)`) for how long supported providers keep repeated conversation context warm.
   - **Background tasks** (`Tarefas em segundo plano`): Choose **Same as chat** (`Igual ao da conversa`) or **Faster model** (`Modelo mais rápido`) for automatic memory notes, schedule drafts, and long-chat compaction—always staying on the same approved provider.
   - **Model providers**: Manage API keys, sign-ins, and local on-device models (OpenRouter, OpenAI, Anthropic, Google Gemini, local models).
   - **Encrypted workspace unavailable** means the local worker stopped before asking the model for a reply. Retry once. If it persists, quit and reopen Unswitch and keep the data folder intact. Verifying a model connection does not test the local worker.
2. **Personality** (`Personalidade`)
   - **Presets** (`Predefinições`), tone/length/formatting/initiative fine-tuning, live preview, and custom user instructions.
3. **Notes & To-Dos** (`Notas e Tarefas`)
   - Switch notes workspace between Unswitch built-in Notes, an Obsidian vault folder, or Notion (choosing Notion disables the local **Notes** tab until you switch back to Built-in Notes or Obsidian).
   - If a vault is unavailable, check that its folder is accessible on this computer. Select **Reconnect vault** and confirm the folder on the host if prompted. Settings shows whether Unswitch could read the folder. Use **Change vault** if it moved.
4. **Voice** (`Voz`)
   - Choose local **Kokoro** voices or **ElevenLabs** streaming voices, set voice ID/API key (automatically shared with **Podcast**, **Standup Comedy**, and **Music Generator**), preview voice, and configure ElevenLabs **Sensitive data check**.
   - **Spoken language** follows the interface by default. The local Kokoro voices and standard podcast voices support English and Brazilian Portuguese. For other languages, local playback uses a matching offline device voice when available. Otherwise read the text on screen.
5. **Appearance** (`Aparência`)
   - **Theme** (System / Light / Dark), **Text size** (Small / Default / Large), **Language** (`Idioma`), and display name. Choose the interface language here or during Setup. It also sets the default language for replies, skills and plugins.
6. **Startup** (`Inicialização`)
   - **Start Unswitch when you log in** (macOS app).
7. **Browser** (`Navegador`)
   - When a new Hosted Browser session starts, **Switch to Helium** selects Gemini Helium for the current chat and continues the task. **Keep current model** leaves the chat as it is. The offer requires a connected Google or eligible OpenRouter route. Site approvals and the default model stay separate.
   - **Site permissions → Open private links** (*Abrir links privados*) lets the assistant open links to one exact site across chats, including addresses with private data. The site can read the whole address. Choose **Remove** to stop allowing these links. Ordinary site access remains separate.
   - For a sign-in link or invitation, ask Unswitch to open the link in your message or email. It can use the original address, including the part after `#`. Opening a new site or sending a private token may still require review.
   - If a popup appears on a busy page, Unswitch can inspect the dialog first, search for a button by its label and check additional controls in groups of 120. The usual approval rules still apply.
   - If a connection fails with HTTP 502, check whether the site already accepted the invitation or form before trying again. **Reload page** (`Recarregar página`) and reloads requested in chat use GET on the current approved address. They never resend a form POST.
   - **Typing permissions by chat** lists conversations where you chose **Allow typing for this chat** (*Permitir digitação nesta conversa*). Choose **Remove** to revoke it. This leaves separate session and site permissions unchanged.
   - **Site permissions → Routine actions** (*Ações comuns*) lets the assistant click, drag, type and submit routine forms on one approved site across chats. Choose **Remove** to revoke the saved permission. A separate session grant lasts until you turn it off or stop the browser.
   - Manage site access, AI typing and **Allow site resources** independently. The last option lets an approved page load content and send requests to other sites. Each entry covers one exact origin. Web Policies and connector protections still apply.
   - **Cookies and site data** keeps cookies and HTTPS sites’ local and session storage in the encrypted vault across browser sessions. Clear one site and its subdomains or all sites. This leaves passwords and permissions unchanged.
   - Create, edit or delete encrypted **Saved logins** for HTTPS sites. Fill a focused field using the key icon during manual control.
8. **Privacy and security** (`Privacidade e segurança`)
   - **Folders on this computer** (`Pastas neste computador`): Enroll shared folders and set **Read only**, **Ask me before each change**, or **Allow changes without asking**.
     - Select **Check access** (`Verificar acesso` / `Проверка на достъпа`) to verify a folder after a restart. Confirm on the computer running Unswitch if prompted.
   - **Local privacy check** (`Verificação local de privacidade`): Download or check status of the offline 2.7 GB privacy check model.
   - **Keychain-protected secret vault** status and link to **Manage in Connections**.
   - **Show technical details in chats** expands tool details and model connection diagnostics by default. It also shows per-reply token counts and prompt-cache hit rates. You can always expand **Technical details** (*Detalhes técnicos*, *Технически подробности*) on a connection error card when available.
   - Long chats automatically compact older turns and archive large tool outputs for searchable recall within that chat.
   - **Web permissions**: Quick links to **Web search** / **Website reading** and forget saved permissions.
   - **Browser sessions**: Generate one-time Tailscale HTTPS pairing links and QR codes (for phones and other computers on your tailnet; paired devices stay signed in across restarts and updates without expiring until you sign out or revoke them), sign out other browsers, or sign out this browser.
9. **Help** (`Ajuda`)
   - **Check for updates** verifies the signed release information and respects Web Policies. Prebuilt releases use public downloads. Run `unswitch update` to upgrade. Users on v0.1.1 can rerun the verified installer once to update without a GitHub login.
   - Keyboard shortcuts (including Search `Cmd/Ctrl + K`, New chat `Cmd/Ctrl + Shift + O`), setup walkthrough, and runtime info.
10. **Advanced** (`Avançado`)
   - **Custom MCP servers** (`Servidores MCP personalizados`): Add, test, enable/disable, and set access/disclosure policy for stdio or HTTP MCP servers.
   - **Encrypted backups** are separate from ZIP exports. Stop the app and run `unswitch storage backup NEW_DIRECTORY` on the host. Keep your recovery code separately. `unswitch storage restore BACKUP NEW_DIRECTORY` restores personal data with new pairing and paused schedules. Older backups may include deleted content. Never request a code in a conversation.
   - **Your data**: Data folder path (custom user skills live in `<DATA_DIR>/skills/`), **Export everything** (`Exportar tudo` — downloads a `.zip` archive with chats, projects, scheduled tasks, memory, files, and built-in notes when Notes is not connected to Obsidian or Notion; never includes keys or tokens), **Import data** (`Importar dados` — restores chats, projects, scheduled tasks, memory, files, and built-in notes from an export `.zip` without changing external note apps, keys, or connections), **Start over** / reset, and **Uninstall Unswitch** (`unswitch uninstall` / `unswitch uninstall --purge-data`, which also removes macOS privacy permissions on Mac).
   - **Restore and reset.** Protect exported ZIP files as sensitive data. If import reports a conflict, back up and move the conflicting built-in Note before retrying. If it reports missing references or size limits, use a complete supported export. Imported tasks stay paused for review. After **Start over**, follow any cleanup warning in setup or **Advanced** and retry cleanup before sharing the device.
   - **Forgetting and deleting.** Removing a memory or attachment clears affected model context and generated excerpts. Previous messages, responses, independent tool results, backups and external services may contain copies. Review or remove these separately.
