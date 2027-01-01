# Plugins

**Plugins** are code-backed extensions that add new tools, HTTP API endpoints, lifecycle hooks, and optional settings panels to the harness.

> **Skill or Plugin?**
> If your extension only needs written instructions using existing connections and artifacts, make it a zero-code **Skill** in [`skills/`](../skills/README.md).
> Build a **Plugin** when you need custom executable tools, local media processing, third-party API integrations with private keys, or a custom settings UI.

## Built-in Plugins

- **[`plugins/podcast/`](podcast/README.md)** — Records two-host audio episodes from any source material using local voices or your own ElevenLabs API key (with an outbound disclosure review before sending scripts to ElevenLabs).
- **[`plugins/next-clicks/`](next-clicks/README.md)** — An experiment: numbers the controls you will probably click next on a Mac, from recorded clicks and an offline decision model.
- **[`plugins/standup/`](standup/README.md)** — Records performed standup comedy acts from any source material using ElevenLabs Text-to-Dialogue (`eleven_v4`) and the shared ElevenLabs API key from Settings → Voice (ElevenLabs only, no Kokoro option).
- **[`plugins/music/`](music/README.md)** — Composes original songs and instrumental tracks using ElevenLabs Music (`music_v2_5`) and the shared ElevenLabs API key from Settings → Voice (paid ElevenLabs plan required; no Kokoro option).
- **[`plugins/visuals/`](visuals/README.md)** — Renders validated interactive charts, diagrams, KPI cards, timelines, and progress meters in both chat and live Voice Mode, with vector PDF and Markdown + SVG `.zip` export.
- **[`plugins/fastforward/`](fastforward/README.md)** — Experimental cross-platform (macOS, Windows, and Linux) Fast-Forward prompt preparation, on-device Ghost Text completions (macOS), and opt-in Computer Use desktop controls (off by default).
- **[`plugins/garmin/`](garmin/README.md)** — Optional read-only Garmin Connect health metrics via your Personal API Key with per-chat consent (off by default).
- **[`plugins/openbudget/`](openbudget/README.md)** — Read balances and bank transactions. With Investor, review positions, trades and dividends. Choose permissions separately for account and investment reads.
- **[`plugins/oura/`](oura/README.md)** — Optional read-only Oura Ring Cloud API v2 health metrics via OAuth 2.0 (PKCE) with per-chat consent (off by default).
- **[`plugins/shop/`](shop/README.md)** — Anonymous product search, store lookup, cart management, and checkout-link handoff via Shopify's public Shop MCP (`https://mcp.shop.com/`), with Ask-first writes and no payment execution (off by default).
- **[`plugins/hosted-apps/`](hosted-apps/README.md)** — An experiment: small apps the assistant builds from a description. Each one runs in an offline VM and has a tile and a page (under Settings → Experimental, off by default).
- **[Hosted Browser](browser/)** — A supervised browser in an isolated virtual machine, for interactive sites, forms and pages that need a sign-in (off by default).
- **[Slack DM](slack-channel/)** — Chat with Unswitch through a private Slack conversation (off by default).
- **[Telebee](telebee/)** — Places phone calls and answers incoming ones, with a review before each call (off by default).
- **[Telegram](telegram/)** pairs a dedicated bot to one private chat and optionally collects new messages. Unswitch asks before each read by default. You can also choose per-chat or automatic access.

See [Messaging on this computer](../docs/connecting-apps.md#messaging-on-this-computer) for setup and limits.

## Plugin Structure

A plugin lives in its own folder under `plugins/<id>/`:

```text
plugins/my-plugin/
├── manifest.ts         # Metadata, description, examples, and locale overlay loader
├── server.ts           # HarnessPlugin export (instructions, tools, routes, hooks)
├── client.tsx          # Optional React settings panel registered via registerPluginSettings()
├── locales/
│   └── pt-BR.json      # Optional translated metadata
└── README.md           # User-readable documentation for this plugin
```

Keep browser/React code in `.tsx` files and Node/server code in `.ts` files so frontend (`tsconfig.json`) and backend (`tsconfig.server.json`) builds stay cleanly separated.

## Server Contract (`HarnessPlugin`)

Defined in [`server/core/plugins.ts`](../server/core/plugins.ts):

```ts
export interface HarnessPlugin {
  manifest: PluginManifest;
  instructions: (ctx: PluginContext) => string;
  tools?: (ctx: PluginContext) => ToolSpec[];
  routes?: (runtime: PluginRuntime) => Hono;
  allowDisabledPostPaths?: readonly string[];
  publicRoutes?: (runtime: PluginRuntime) => Hono;
  onBrokerReady?: () => void | Promise<void>;
  onStart?: (ctx: PluginContext) => void | Promise<void>;
  onToggle?: (ctx: PluginContext, enabled: boolean) => void | Promise<void>;
  onToolStart?: (chatId: string, toolName: string, spec?: ToolSpec) => void | Promise<void>;
  onConnectionReady?: (chatId: string, app: string) => void | Promise<void>;
  onRunEnd?: (chatId: string) => void | Promise<void>;
  onLocaleChanged?: (ctx: PluginContext) => void | Promise<void>;
  onChatDeleted?: (chatId: string) => void | Promise<void>;
  onReset?: (options: { forgetKeys: boolean }) => void | Promise<void>;
  needsSetup?: (ctx: PluginContext) => boolean;
  disclosure?: PluginDisclosureConfig;
  formattingGuidance?: string;
}
```

Set `locales: loadPluginLocales(import.meta.url)` in `manifest.ts` using the helper from `server/core/plugin-locales.ts`. It discovers each `locales/<locale>.json` file when the manifest loads. Use canonical BCP 47 tags such as `bg` or `zh-Hant`. Adding a translation requires no manifest edit. Each missing field falls back to the English manifest. Run `npm run check-locales` to check the overlays for every supported language.

Keep tool approval messages in `shared/locales/plugins/` and call `translator(ctx.locale)` from `shared/messages.ts` to render them. See [Adding a language](../docs/extending.md) for the full checklist.

Every tool returned by `tools(ctx)` is automatically tagged with `pluginId` so disabling the plugin takes effect immediately even mid-run.

### Private reads

Classify each plugin in [the read consent audit](../scripts/read-consent-check.ts). For a plugin with its own account read permissions, follow these steps.

1. Register each independently revocable scope in [`PLUGIN_READ_POLICIES`](../shared/consent-registry.ts). Bind grants to the verified account. Reset them on account replacement or removal.
2. Mark private tools with `readsPrivateData: true`, bind `targetIdentity`, validate the operation and return [`reviewPluginRead`](../server/connectors/plugin-consent.ts) from the review. The shared engine handles chat grants and the click-only permanent option.
3. Expose each scope and its `readVersion` in status. Check `matchesReadVersion` before granting access in `PATCH /permissions` so a stale panel cannot authorize a replacement account. Render [`PluginReadPermissionsControl`](../src/features/connections/PluginReadPermissionsControl.tsx) in Details. Test revoking while a review is open, switching accounts, spoken approval, and reuse of only the selected scope.

Health plugins use `withHealthGate` for their separate scheduled policy. Built-in account connectors use `accountReads`. Run `npm run check` to check the wiring and include negative fixtures in `tests/static-invariants.test.ts` when adding a new permission pattern.

### How Hooks Work
- **`manifest`** — Static metadata (plus optional `locales` map keyed by locale code, e.g. `"pt-BR"`) and `hasSettings: true` if the plugin registers a frontend settings panel.
- **`instructions(ctx)`** — Returns the dynamic system prompt snippet appended when the plugin is enabled.
- **`tools(ctx)`** — Returns `ToolSpec` definitions added to the assistant only while the plugin is enabled. Every tool automatically flows through `RunSession.gate()` for activity tracking and approval cards.
- **`routes(runtime)`** — Returns a Hono sub-router mounted automatically under `/api/plugins/<id>/*` (protected by the runtime's session cookie and origin gates). A step that only works at the computer itself, such as a sign-in that returns to a loopback address, takes `onHostOnly(reason)` or `signInOnHostOnly(name)` from `server/security/gate.ts`, which refuse paired phones.
- **`allowDisabledPostPaths`** — Optional list of `POST` sub-paths under `/api/plugins/<id>` allowed even while the plugin is disabled (for local settings cleanup or emergency stop actions).
- **`publicRoutes(runtime)`** — Optional browser-facing OAuth callback sub-router mounted at `/oauth/<id>/*` (must enforce single-use cryptographic `state` and PKCE).
- **`onChatDeleted` / `onReset`** — Clean up temporary chat resources or reset plugin settings. Saved library files survive chat deletion. The runtime removes their stored copies when the user deletes the file or its project.

## Frontend UI Slot (Optional)

If your plugin needs custom configuration controls inside its Details modal:

1. Set `hasSettings: true` in `manifest.ts`.
2. In `plugins/<id>/client.tsx`, call `registerPluginSettings("<id>", MySettingsComponent)` from `@/lib/pluginUi`.
3. In [`src/app/plugins.ts`](../src/app/plugins.ts), add `loadPluginSettings("<id>", () => import("@plugins/<id>/client"))`, so the screen loads when it is opened. Import the client directly only if the plugin also draws something outside its settings.

To give a plugin a page of its own in the menu, and to draw the page of the tiles it fills, call `registerPluginPages()` in `client.tsx`. See [`plugins/hosted-apps/client.tsx`](hosted-apps/client.tsx).

## Experiments

Build an idea that may be thrown away as a plugin with `experimental: true` in its manifest. **Settings → Experimental** is off by default, and while it is off the plugin isn't in the catalog, has no tools or instructions, isn't mentioned to the assistant, and its routes answer only `DELETE` and `allowDisabledPostPaths`. While it is on, the plugin is listed there with a switch of its own, which starts off whatever `defaultEnabled` says, and with its settings panel below.

- **Keep everything in `plugins/<id>/`.** The slots in [`src/lib/pluginUi.tsx`](../src/lib/pluginUi.tsx) draw only for a plugin that is ready. Where core code has to know about the experiment, ask `hasActiveExtension(userId, "<id>")` on the server, or look for it with `state === "ready"` in the store's `plugins` in the browser. Both are false while the switch is off. Don't add another setting.
- **Start and stop in `onToggle`.** It also runs for an experiment that was on when the main switch changes, so it has to stop anything in the background. Hooks for chats and tool calls run for every plugin, on or off, so check there too.
- **Lock scheduled tasks** with `lockedOffScheduled: true` unless the idea is about them.

To remove one, delete its folder and its entries in `shared/capabilities.ts`, `plugins/index.ts` and `src/app/plugins.ts`, and follow what `npm run check` still reports. Add its ID to `RETIRED_PLUGIN_IDS` in [`server/store/retired-plugins.ts`](../server/store/retired-plugins.ts), which clears saved choices and settings from existing profiles. To keep one, remove `experimental: true`.

## Registering a Plugin

1. Export your `HarnessPlugin` from `plugins/<id>/server.ts`.
2. Call `registerPlugin(myPlugin)` inside `registerBuiltInPlugins()` in [`plugins/index.ts`](index.ts).
3. If it has a frontend settings panel, list it in [`src/app/plugins.ts`](../src/app/plugins.ts) as described above.
4. Run `npm run typecheck`, `npm test`, and `npm run build`.
