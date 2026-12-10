# Extending & Customizing Unswitch

Unswitch is built as a reusable personal assistant harness. Here is how to customize every layer cleanly.

## 1. Rebranding / White-Labeling

All brand identity lives in one file: [`shared/brand.ts`](../shared/brand.ts).

```ts
export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { code: "en", label: "English", languageName: "English" },
  { code: "pt-BR", label: "Português (Brasil)", languageName: "Portuguese (Brazil)" },
];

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
  },
} as const;
```

To fork and rebrand the harness:
1. Update `shared/brand.ts` (product name, tagline, `storagePrefix`, `logoPath`, localized brand copy).
2. Replace `public/logo-symbol.png` with your icon and adjust colors in `src/design/tokens.css`.
3. Update `index.html` title and `<meta name="brand-storage-prefix" content="...">` alongside `public/theme.js` (to match `BRAND.storagePrefix`).
4. If shipping a macOS app, update `BUNDLE_ID` and app display name in `packaging/mac/build.sh` and `packaging/mac/Launcher.swift`.

## 2. Adding a New Language (Locale)

Unswitch ships with **English (`en`)** and **Brazilian Portuguese (`pt-BR`)**. To add another language (for example Spanish `es`):

1. **Register the locale** in [`shared/brand.ts`](../shared/brand.ts):
   - Add `"es"` to the `Locale` union type.
   - Add `{ code: "es", label: "Español", languageName: "Spanish" }` to `SUPPORTED_LOCALES`.
   - Update `normalizeLocale()` to map matching browser language tags (e.g. `es-*`) to `"es"`.
   - Add an `es` entry to `BRAND.copy`.
2. **Create the frontend translation catalog** at `src/locales/es.ts`:
   ```ts
   import type { Messages } from "./en";
   export const es: Messages = { /* translate all keys */ };
   ```
   TypeScript (`Messages = Record<MessageKey, string>`) guarantees you do not miss any key.
3. **Register the catalog** in [`src/lib/i18n.ts`](../src/lib/i18n.ts) under `CATALOGS` and in [`scripts/check-locales.ts`](../scripts/check-locales.ts) under `CATALOGS`.
4. **Add skill & plugin locale overlays:**
   - `skills/<id>/locales/es.json`
   - `plugins/<id>/locales/es.json`, registered in the manifest with `loadPluginLocale(import.meta.url, "es")`.
5. **Run verification:** `npm run typecheck && npm test` (the `brand-i18n` test verifies key parity and `{placeholder}` integrity across every locale automatically).

## 3. Adding a Declarative Skill (Zero Code)

Drop a `SKILL.md` file into `skills/<id>/` (built-in) or `<DATA_DIR>/skills/<id>/` (personal, no rebuild needed).
See [`skills/README.md`](../skills/README.md) for the full frontmatter schema and localization format.

## 4. Building a Code-Backed Plugin

Create a folder under `plugins/<id>/` implementing `HarnessPlugin` (`manifest`, `instructions`, `tools`, `routes`, lifecycle hooks, and optional React settings UI via `registerPluginSettings`).
See [`plugins/README.md`](../plugins/README.md) and study [`plugins/podcast/`](../plugins/podcast/README.md) as a complete reference.

## 5. Adding a Model Provider

The provider registry and built-in registrations serve different purposes.
1. [`server/core/providers.ts`](../server/core/providers.ts) — Provider registration, discovery and dispatch.
2. [`server/engine/models.ts`](../server/engine/models.ts) — Built-in provider definitions, available models, verification and broker-backed authentication.
3. Add a provider mark color/initial in [`src/design/icons.tsx`](../src/design/icons.tsx) and subtitle string in `src/locales/*.ts`.

## Connector permissions and schedules

Register a connector's scheduling default and use its stable identifier for discovery and dispatch. Custom and unrecognized connectors start off. A tool's review function receives the account, arguments and grants. It has no scheduled-run flag. The trusted run gate stops an enabled scheduled task when its normal decision requires review. Apply host-file rules to every adapter that publishes a file. Add a regression test through normal dispatch for each effect.
