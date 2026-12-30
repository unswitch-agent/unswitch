# Extending & Customizing Unswitch

Unswitch is built as a reusable personal assistant harness. Here is how to customize every layer cleanly.

## 1. Rebranding / White-Labeling

All brand identity lives in one file: [`shared/brand.ts`](../shared/brand.ts).

```ts
export const SUPPORTED_LOCALES = [
  { code: "en", label: "English", languageName: "English" },
  { code: "pt-BR", label: "Português (Brasil)", languageName: "Portuguese (Brazil)" },
  { code: "bg", label: "Български", languageName: "Bulgarian" },
  { code: "fr", label: "Français", languageName: "French" },
  // … German, Italian and Spanish
] as const;

export const BRAND = {
  id: "unswitch",
  bundleId: "com.unswitch.app",
  envPrefix: "UNSWITCH_",
  storagePrefix: "unswitch.",
  cookieName: "unswitch_session",
  defaultPort: 8787,
  defaultWebPort: 5173,
  logoPath: "/logo-symbol.png",
  websiteUrl: "https://unswitch.com",
  repositoryUrl: "https://github.com/unswitch-agent/unswitch",
  issuesUrl: "https://github.com/unswitch-agent/unswitch/issues",
  defaultLocale: "en" as Locale,
  copy: {
    en: { name: "Unswitch", tagline: "...", description: "...", assistantRole: "..." },
    "pt-BR": { name: "Unswitch", tagline: "...", description: "...", assistantRole: "..." },
    bg: { name: "Unswitch", tagline: "...", description: "...", assistantRole: "..." },
    // … one for each language
  },
} as const;
```

To fork and rebrand the harness:
1. Update `shared/brand.ts` (product name, tagline, `storagePrefix`, `logoPath`, localized brand copy).
2. Replace `public/logo-symbol.png` with your icon and adjust colors in `src/design/tokens.css`. The other theme colors people can choose are in `src/design/colors.css`.
3. Update `index.html` title and `<meta name="brand-storage-prefix" content="...">` alongside `public/theme.js` (to match `BRAND.storagePrefix`).
4. If shipping a macOS app, update `BUNDLE_ID` and app display name in `packaging/mac/build.sh` and `packaging/mac/Launcher.swift`.

## 2. Adding a New Language (Locale)

Use the English files as the key lists and the corresponding `pt-BR.ts` files as complete translation examples. The interface keys are in `src/locales/en/startup.ts`, `src/locales/en/later.ts` and `src/locales/pages/en.ts`. What Voice Mode says by itself is in `shared/locales/voice/en.ts`, because the server recognizes those phrases. Bulgarian (`bg`) also shows Cyrillic copy and local voice fallback. The steps below use French (`fr`), which is already there, as an example. Run these commands from the repository root after installing dependencies with `npm ci`.

| Command | What it checks |
| --- | --- |
| `npm run check-locales` | Brand copy, UI and runtime catalogs, plural forms, placeholders, UI length, skill files and plugin discovery |
| `npm run test:locales` | The same audit plus focused tests for formatting, labels, voice approvals and plugin loading |
| `npm run typecheck` | TypeScript coverage of registered locales and message keys across the app, runtime and tests |

All three work without a guest build, reviewer binary, running app or connected accounts.

### Translation checklist

1. **Choose a canonical BCP 47 tag.** In [shared/brand.ts](../shared/brand.ts), add `{ code: "fr", label: "Français", languageName: "French" }` to `SUPPORTED_LOCALES` and provide all four fields of `BRAND.copy.fr`. Use the language's own name for the menu and its English name for assistant instructions. The `Locale` type, settings, Setup and normalization follow this list. Exact tags win, then parent tags, then the first registered variant of the same language, then English.
2. **Translate runtime messages.** Copy the Portuguese files to `shared/locales/connectors/fr.ts`, `shared/locales/plugins/fr.ts`, `shared/locales/today/fr.ts`, `shared/locales/labels/fr.ts` and `shared/locales/fr.ts`. Rename the exported `ptBR` constants to `fr` and update imports to use the new files. Keep the type checks against English. The labels file has the model descriptions, speech text and approval labels that the browser also shows. The names of the skill categories are in [shared/locales/categories.ts](../shared/locales/categories.ts) for all languages. The top-level file includes the starter notes. Keep the two starter filenames distinct, with a single filename ending in `.md` for each.
3. **Register the runtime and shared labels.** In [shared/messages.ts](../shared/messages.ts), import `fr` from `./locales/fr.ts` and add it to `RUNTIME_CATALOGS`. In [shared/labels.ts](../shared/labels.ts), add the labels file to `loaders`. The browser loads those labels with the language, so a new language does not make the app start slower.
4. **Translate the interface.** Copy [src/locales/pt-BR.ts](../src/locales/pt-BR.ts) to `src/locales/fr.ts`. Import `labels as runtime` from `../../shared/locales/labels/fr.ts`, export `fr` and retain `satisfies Messages`. Keep the existing `runtime[...]` references. Register `fr: async () => (await import("./fr.ts")).fr` in [src/locales/index.ts](../src/locales/index.ts). The browser fetches this catalog when selected. The Calendar, Inbox and Tasks pages have their own words: copy `src/locales/pages/pt-BR.ts` to `src/locales/pages/fr.ts`, rename its export and register it in [src/locales/pages/index.ts](../src/locales/pages/index.ts).
5. **Translate the built-in skill and plugin listings.** Add `locales/fr.json` alongside every `skills/<id>/SKILL.md` and `plugins/<id>/manifest.ts`, including `skills/unswitch-guide`. Start with the Portuguese overlays. Translate names, descriptions, categories, tags, details, examples and other display fields. Keep IDs and tool names stable. Use the same category labels as `category.*` in the runtime catalog. All built-in manifests discover JSON files at startup. Restart the server to pick up new files. See the [skill](../skills/README.md) and [plugin](../plugins/README.md) formats.
6. **Check voice and help.** Keep Yes, No and each voice action distinct where they represent different decisions, and use one word for each. Test a spoken approval and rejection, the full on-screen review, sample playback and resuming after sign-in. Update [the guide](../skills/unswitch-guide/references/settings-map.md) with the translated navigation and Settings labels. Review language-specific memory and desktop safety vocabulary in `server/memory/guard-phrases.ts`, `server/memory/guard.ts`, `server/saved-skills/check.ts` and `server/desktop/action-phrases.ts`. Exercise the phrases in `tests/memory-guard-languages.test.ts` and `tests/desktop-phrases-languages.test.ts`. Add what people say to move around, dictate and stop in `src/features/voice/spoken.ts` and `shared/voice-barge-in.ts`, with `tests/voice-languages.test.ts`. Translations alone do not extend those rules.
7. **Validate and preview.** Run the three commands above. Switch languages in Setup and Settings → Appearance, reload, and check a short and long approval, skill search, plugins, schedules and count messages on desktop and a narrow phone with the keyboard open. Run the [full contributor checks](../CONTRIBUTING.md) before merging.

The catalog and voice tests iterate over the registry. Adding interface copy requires no edits to `shared/skill-categories.ts`, `shared/voice.ts`, `server/voice/engine.ts`, `plugins/podcast/local.ts`, plugin manifests, the audit or test dictionaries. Verify the selected language with Whisper before relying on speech input. `TINYASR_LANGUAGES` in `server/voice/config.mjs` lists the languages whose sentences tinyasr hears instead. Try amounts with zeros, such as 4,000 and 400,000, before adding one there. Local voices and standard podcasts currently support English and Brazilian Portuguese (Kokoro), and French, German, Italian and Spanish (Supertonic, `SUPERTONIC_LANGUAGES`). For other languages, local reply and approval playback uses a matching offline device voice when available or keeps the text on screen. Adding a local voice separately requires the engine's pinned voice assets, pronunciation support, podcast language validation and voice tests.

### Writing a message

Use `t(key, vars)` in the UI and `translator(locale)` from `shared/messages.ts` on the server. Keep the whole sentence together so the translation can reorder placeholders. Use a numeric `count` for plurals.

```ts
// In the English catalog
"projects.chatCount": { one: "{count} chat", other: "{count} chats" },

// At the call site
t("projects.chatCount", { count: chatCount })
```

`Intl.PluralRules` selects the locale's cardinal category. Supply `other` and any applicable `zero`, `one`, `two`, `few` or `many` forms. A missing category uses `other`. A language can add forms to an English string containing `{count}`. Keep all placeholders in `other`. Specialized forms can omit `{count}` when the words already express the number. Keep all other placeholders in every form.

Use `{askFirst}`, `{alwaysTrust}`, `{alwaysInMind}`, `{off}` and `{brand}` for shared names inside sentences. The UI also supplies `{alwaysKeep}` and `{onlyRelevant}`. For example, `"Reset to {askFirst}"` automatically follows the setting's label. Each UI form and plugin description must fit 140 characters, including expanded labels.

### Main website

The separate `unswitch-web` checkout has its own language list. Follow **Adding a language** in its README. Copy `public/index.html` to `public/fr/index.html`, set `lang` and `og:locale`, translate the page and its `site-text`, and add video copy in `public/assets/js/videos.js`. Run `npm run sync-locales` there to refresh menus, alternate links, metadata, 404 links and the sitemap. Run `npm run check` and preview the site with `npm run dev`.

## 3. Adding a Declarative Skill (Zero Code)

Drop a `SKILL.md` file into `skills/<id>/` (built-in) or `<DATA_DIR>/skills/<id>/` (personal, no rebuild needed).
See [`skills/README.md`](../skills/README.md) for the full frontmatter schema and localization format.

## 4. Building a Code-Backed Plugin

Create a folder under `plugins/<id>/` implementing `HarnessPlugin` (`manifest`, `instructions`, `tools`, `routes`, lifecycle hooks, and optional React settings UI via `registerPluginSettings`). List a settings screen with `loadPluginSettings` in [src/app/plugins.ts](../src/app/plugins.ts).
See [`plugins/README.md`](../plugins/README.md) and study [`plugins/podcast/`](../plugins/podcast/README.md) as a complete reference.

## 5. Adding a Model Provider

The provider registry and built-in registrations serve different purposes.
1. [`server/core/providers.ts`](../server/core/providers.ts) — Provider registration, discovery and dispatch.
2. [`server/engine/models.ts`](../server/engine/models.ts) — Built-in provider definitions, available models, verification and broker-backed authentication.
3. Add a provider mark color/initial in [`src/design/icons.tsx`](../src/design/icons.tsx) and a `models.sub.<id>` text in every UI catalog, listed in `SUBTITLE_KEY` in [`src/features/models/ProviderList.tsx`](../src/features/models/ProviderList.tsx).

## Connector permissions and schedules

Register a connector's scheduling default and use its stable identifier for discovery and dispatch. Custom and unrecognized connectors start off. A tool's review function receives the account, arguments and grants. It has no scheduled-run flag. The trusted run gate stops an enabled scheduled task when its normal decision requires review. Apply host-file rules to every adapter that publishes a file. Add a regression test through normal dispatch for each effect.
