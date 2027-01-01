# Web Frontend (`src/`)

The frontend is a React 19 + Vite + Tailwind CSS v4 single-page application designed for clarity and low cognitive load, with full keyboard navigation, light/dark themes, and multilingual support.

## Directory Guide

| Folder | Responsibility |
|---|---|
| `design/` | Design tokens (`tokens.css`), the theme colors other than blue (`colors.css`), reusable UI primitives (`ui.tsx`), pages side by side (`Pivot.tsx`, `usePivot.ts`, `pivot.css`), page and tile styles (`tile.css`), error boundaries (`ErrorBoundary.tsx`), and iconography (`icons.tsx`) |
| `locales/` | Typed UI catalogs. English is in `en/startup.ts` and `en/later.ts`, joined by `en.ts`. Brazilian Portuguese is `pt-BR.ts` Bulgarian is `bg.ts`, and French, German, Italian and Spanish are `fr.ts`, `de.ts`, `it.ts` and `es.ts`. `pages/` holds the words of the Calendar, Inbox and Tasks pages |
| `lib/` | API client (`api.ts`), Zustand app store (`store.ts`), SSE event stream (`events.ts`), i18n hooks (`i18n.ts`), locale-aware formatting (`format.ts`), namespaced storage (`storage.ts`), web/disclosure approval helpers (`webApproval.ts`, `disclosureDecision.ts`), and plugin UI slot registry (`pluginUi.tsx`) |
| `app/` | Router (`App.tsx`), the frame and its menu, hidden until opened (`Shell.tsx`), the tabs of Start (`Hub.tsx`), the name, icon and address of every page (`places.ts`), what is waiting for the person (`waiting.ts`), command palette (`CommandPalette.tsx`), chat menu (`ChatMenu.tsx`), toasts (`Toasts.tsx`), and plugin client registration (`plugins.ts`) |
| `features/setup/` | First-run onboarding wizard with language switcher |
| `features/chat/` | New chat & conversation views, composer, model picker, streaming parts (activity, approvals, artifacts), Office & file previews, and artifact panel |
| `features/start/` | Start, its tiles, and the **Add a tile** and **Edit tabs** windows |
| `features/scene/` | The lit Start themes: the wall, the tiles as slabs, and their light and shadows |
| `features/screen/` | Using Unswitch's own pages by voice: finding controls by name, pressing them, and asking the person for a Yes. Each page registers its parts in `lib/screenParts.ts` |
| `features/tiles/` | The page of a tile, its description, look and schedule, and **Keep on Start** |
| `features/pages/` | The Calendar, Inbox and Tasks pages |
| `features/today/` | Today, its settings and goals |
| `features/canvas/` | Canvas docks and panels (experimental) |
| `features/models/` | Model provider list, OAuth sign-in flow, API key verification, local offline model setup (`LocalModelSetup.tsx`), and connect modal |
| `features/connections/` | Built-in web permissions (`WebPermissionSettings.tsx`), Web Policies (`WebPolicies.tsx`), chat model context permissions (`ModelContextPermissions.tsx`), Composio & direct connector accounts (`ConnectionDetailsModal.tsx`, `OtherAppsSection.tsx`), per-app access/read/standing controls, scheduled connector access, and connect dialogs |
| `features/files/` | Saved file library across chats and projects with preview, download, and deletion |
| `features/folders/` | Local folder sharing picker and permission toggles |
| `features/notes/` | Built-in and Obsidian notes browser, CRUD modals (`NoteActionModals.tsx`), and WYSIWYG rich/Markdown editor |
| `features/schedules/` | Scheduled tasks list, editor, run history, and approval-stopped indicators |
| `features/skills/` | Unified **Skills & Plugins** page and details modal (rendering `<PluginSettingsSlot />` for plugins with settings) |
| `features/projects/` | Optional project workspaces (Chats, Files, Instructions, Project Memory) |
| `features/memory/` | Memory list, visual entity/relationship map, and local SQLite and `Xenova/multilingual-e5-small` semantic search toggle |
| `features/settings/` | Settings, with its sections as pages side by side: Model, Personality, Today, Notes & To-Dos, Voice, Appearance (theme, text size, language, Open on Start, Canvas), This computer (starting at login and the menu for files), Browser, Privacy (including optional offline **Local privacy check** `DisclosureModel.tsx`), Help, Experimental (plugins marked `experimental`), and **Advanced** (Custom MCP servers, export, reset) |
| `features/voice/` | Local voice mode, full screen or as a bar below the page (`VoiceMode`, `VoiceBar`, `useVoiceSession`, `VoiceOrb`, `VoiceSetup`, `VoiceCards`), speech detection (`vad.ts`), interrupting a reply by talking (`talkOver.ts`, `useTalkOver.ts`), and Live Desktop (`useLiveDesktop.ts`) |

## Key Conventions

- **Internationalization (`src/lib/i18n.ts`):** Use `useT()` in React components and `t(key, vars)` in non-React helpers. The `Messages` type tracks keys and plural forms in `src/locales/en.ts`, which joins `en/startup.ts` (texts the first screen can show) and `en/later.ts` (all others). The build names any text that startup code uses from the second file. Register lazy translations in `src/locales/index.ts`. See the [translation checklist](../docs/extending.md#2-adding-a-new-language-locale).
- **Plugin UI decoupling (`src/lib/pluginUi.tsx`):** Core pages never import plugin components directly. Plugins self-register via `registerPluginSettings(id, Component)` and are rendered inside `<PluginSettingsSlot pluginId={id} />`.
- **Single source of state (`src/lib/store.ts`):** All server state arrives via `GET /api/bootstrap` and stays synchronized over Server-Sent Events (`/api/events`).

## Initial JavaScript budget

`npm run build` reports the combined gzip size of the entry scripts and their static imports. It fails above 310,000 bytes, and when startup code uses a text from `src/locales/en/later.ts`. The check compresses each file separately with Node's `gzipSync` and counts shared chunks once. Vite's own gzip estimates can differ slightly.

Open optional routes and dialogs through `lazyImport` and a local `Suspense` fallback. `lazyImport` also waits for the texts that load after startup, so use it instead of React's `lazy`. A plugin that only has a settings screen is listed with `loadPluginSettings` in `src/app/plugins.ts`. Chat replies and documents render as plain text until the Markdown formatter loads. To inspect the static and dynamic imports, run `npm run build -- --manifest` and open `dist/.vite/manifest.json`.
