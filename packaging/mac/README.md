# Unswitch for Mac

For most users, the single-command installer in the root [README](../../README.md#quickstart) installs the verified runtime under `~/.local/lib/unswitch` and compiles `/Applications/Unswitch.app` (or `~/Applications/Unswitch.app` if `/Applications` is not writable) locally, avoiding Gatekeeper quarantine and `.pkg` installers.

The instructions below are for building a signed redistributable bundle and installer directly from source.

The Apple Silicon release includes the pinned Gondolin daemon, Linux guest, signed QEMU/HVF monitor (`libkrunfw v5.2.1` + bundled runtime libraries), `llama-server`, and `disclosure-reviewer`. The installed app runs this bundle without a Homebrew runtime dependency. Source developers build the guest and monitor before packaging. [Guest build prerequisites](../../CONTRIBUTING.md#building-and-testing-the-agent-guest)


A Mac app and an installer for Unswitch, so it runs without a command line. The app appears in the Dock and
menu bar, runs the Unswitch runtime on this computer, and opens Unswitch in a standalone browser app window.

Apple Silicon Macs only. Building it requires a supported Node.js LTS version (see package.json). The app contains its own and requires macOS 14.0 or newer (matching the bundled Node runtime and ScreenCaptureKit observer helper).

## Build

From the repo root, with the guest and QEMU build prerequisites installed

```sh
npm run build:guest
packaging/qemu/build.sh
packaging/mac/build.sh
```

Set `QEMU_SOURCE_CACHE` to a directory of upstream archives to reuse previously downloaded sources. The QEMU build checks their pinned hashes. Set `QEMU_KEEP_FAILED_WORK=1` to retain the private compiler directory for diagnosing a failed build.

To offer direct Outlook mail sign-in, publishers can set `UNSWITCH_MICROSOFT_MAIL_CLIENT_ID` to the public application ID before running `packaging/mac/build.sh`. The installer includes that UUID in the signed app. Use a desktop registration with the loopback redirect `http://localhost/microsoft/mail` and delegated Exchange permissions `IMAP.AccessAsUser.All` and `SMTP.Send`. Select support for both personal and organizational accounts to serve both. Leave the ID unset to offer Outlook through Composio only.

You need the Xcode command line tools, `cmake` (to build the offline **Local privacy check** binary and the local chat server), and `npm install` already run in the repo. By default `packaging/mac/build.sh` downloads and SHA-256-verifies the pinned official `darwin-arm64` Node tarball (`packaging/mac/node-pin.json`), or for unsigned local dev builds you can point `NODE_BIN` to an explicit portable build from nodejs.org (Homebrew's Node will not do, because it needs Homebrew's own libraries; signed releases always bundle the SHA-256-pinned official tarball). The script checks `minos <= 14.0` across every bundled Mach-O binary and dynamic library (including QEMU and its relocated libraries), seals `guest-release.sha256`, `qemu.sha256`, `observer.sha256`, `disclosure-reviewer.sha256`, and `local-llm.sha256`, and stops with a clear message if any binary exceeds macOS 14.0 or links non-system libraries. To choose an explicit dev Node:

```sh
NODE_BIN=/path/to/node-v22.x.y-darwin-arm64/bin/node packaging/mac/build.sh
```

The installer bundles Whisper (MIT), tinyasr (Apache-2.0, with Silero VAD under MIT) and Kokoro-82M (Apache-2.0) with CMUdict English G2P (ISC) and TugaPhone Brazilian Portuguese G2P (Apache-2.0) for immediate offline transcription and speech playback, or users can enable ElevenLabs streaming. The Supertonic voice for French, German, Italian and Spanish (OpenRAIL-M) is not in the installer and downloads when one of these languages is used. No GPL phonemizer or `kokoro-js` dependency is included anywhere.

The Node you build with is the Node that is shipped, and the native modules are installed for it.

## What you get

- `packaging/mac/build/Unswitch.app`: the app. It can be run from there or copied anywhere.
- `packaging/mac/build/Unswitch-<version>.pkg`: an installer that puts the app in `/Applications`.

The app contains its own Node binary, the runtime (`server/`, `shared/`, built-in `skills/`, and `plugins/`), its production dependencies, and the built web app. It does
not contain your `.data` folder, `.env`, or anything else personal. The build starts the bundled
runtime once, on a spare port with an empty scratch folder, to check that what it made works.

## Using it

Open Unswitch. It appears in both the Dock and the menu bar. Clicking the Dock icon brings an existing Unswitch window to the front (right-clicking offers New Window, Pair Browser…, and Generate Pairing Link…), or opens Unswitch in a standalone browser app window (or mints a one-time pairing link if no browser is paired yet). **Generate Pairing Link…** automatically sets up Tailscale HTTPS (`https://<machine>.<tailnet>.ts.net:<httpsPort>`) and displays a scannable QR code plus a 60-second one-time link for your phone or another computer on your tailnet with zero browser certificate warnings. Local app windows and **Pair Browser…** stay on `http://localhost:<port>`. The menu has
Open Unswitch, New Window, Pair Browser…, Generate Pairing Link…, Check for Updates…, Show Log and Quit Unswitch. Quitting stops the runtime too.

It uses port 8787, or the next free one up to 8796, and serves Tailscale HTTPS for remote pairing links on port 8788 (or `UNSWITCH_HTTPS_PORT`).

In Finder, a right click on files offers **Send to Unswitch** and **Run Unswitch skill…** under Services. The **Unswitch** menu with the icon and the skills is a Finder extension in the app (`FinderMenu.swift`, `Contents/PlugIns/UnswitchFinder.appex`), and macOS keeps it off until the person turns it on under System Settings → General → Login Items & Extensions → Extensions → By Category → File Providers. It runs in a sandbox (`finder-menu.entitlements`) and reaches only the launcher, over one message port. Finder may leave the menu out in cloud folders such as Dropbox, Google Drive and iCloud Drive, whose own extension it picks instead. So the two entries of Services stay in the right-click menu while it is on. v0.1.30 hid them then; the launcher puts them back once (`FinderServices` in `LauncherProof.swift`).

A right click on selected text or a link in another app has the same two entries. The menu bar and the Dock icon have **Run Skill** and **Capture Part of the Screen…**, and files can be dropped on the icon in the menu bar. **Keyboard Shortcuts** in the menu bar turns on ⌃⌥⌘U (skills with the selected text) and ⌃⌥⌘S (part of the screen). They are off at first, and no page of Unswitch can turn them on. Reading the selection needs Accessibility permission, and capturing needs Screen Recording. Password fields and the apps in `defaultBlockedBundleIds` of `shared/desktop-guardrails.json` are never read. A picture waits in the data folder under `broker-private/pictures` until the window has it.

`unswitch send` and `unswitch skills` in a terminal reach the running app over the same message port as the Finder menu.

## Notifications

The app shows notifications under its own name, also without a window. It asks macOS for permission when the person presses **Turn on**, in the line that Unswitch shows at the top of the window or in **Settings → Notifications**. macOS asks only once, in the corner of the screen and for a few seconds, so Unswitch says first where to look. After a refusal, that page opens the right place in System Settings, and browsers with permission show the notifications instead. macOS can also refuse without asking, for example for an app that runs from a temporary folder. The app then counts as unable to show notifications, so the same page offers those of the browser. Permission belongs to `com.unswitch.app` and its signature.

The app waits for notifications at `/internal/launcher-alerts` of the runtime it started. Both sides sign what they say. A notification never contains private details and can only open a chat, Today, Schedules or Settings.

## Where it keeps things

| What | Where |
| --- | --- |
| Your data (chats, memory, settings, sign-ins, downloaded models) | `~/Library/Application Support/Unswitch` |
| Launcher status | `~/Library/Logs/Unswitch/launcher.log` and its previous rotation, `launcher.log.1` |
| Local signing password for per-user installs | A separate login Keychain entry named `com.unswitch.local-signing` for each certificate |
| Start at login | Managed in macOS System Settings → General → Login Items |

The installed app uses `~/Library/Application Support/Unswitch`. When running from source with `npm run dev`, set `UNSWITCH_DATA_DIR` (for example `export UNSWITCH_DATA_DIR="$PWD/.data-dev"`) so development stays separate from your installed profile.

Release verification includes the complete app signature and a production guest boot with system-only PATH. This exercises the signed monitor bundled inside the app. Also check the installer signature and notarization when releasing a distribution package.

## Signing and notarizing

The package includes the project, Node, and third-party licenses/notices (`THIRD_PARTY_NOTICES.txt`, Gondolin `Gondolin-LICENSE`, Alpine Linux 3.23.7 corresponding source URLs, `llama.cpp` MIT license `llama.cpp-LICENSE`, ONNX Runtime `ONNXRuntime-MIT.txt`, MPL-2.0 for `ical.js`, Apache-2.0 + `NOTICE` for Apache ECharts, SIL OFL-1.1 for Inter and Roboto, MIT for Whisper, Silero VAD and `multilingual-e5-small`, ISC for `cmu-pronouncing-dictionary`, Apache-2.0 notices for Kokoro-82M, tinyasr, TugaPhone / `orthography2ipa`, and `Qwen3.5-4B-GGUF`, and LGPL-3.0/GPL-3.0 for `sharp-libvips` and LGPL-3.0 for `@breezystack/lamejs` (LAME)) in `Contents/Resources/licenses`, an SPDX inventory of the installed production dependencies, and the source revision. The libvips component versions and notices accompany the SPDX file. The compiler inputs and build recipes for the packaged libvips 1.3.5 distribution are recorded at [the upstream revision](https://github.com/lovell/sharp-libvips/tree/2f980c03e4bdb18da89c4761bfd9828d6b4dd158). For a public download, review the included native libraries and bundled transcription model for required notices and corresponding source. An inventory alone does not supply those materials.

Without any settings the app is signed "ad hoc". That works on the Mac that built it, and `install-icon.sh` also accepts an optional `SIGN_IDENTITY="Developer ID Application: ..."` when creating local `.app` launchers. Note that reinstalling an ad-hoc build generates a new ad-hoc code signature, so if you use Computer Use / Fast-Forward you may need to remove (`−`) and re-add `Unswitch.app` in macOS System Settings → Privacy & Security. On another
Mac, Gatekeeper blocks an ad-hoc app the first time: right-click the installer or the app and choose Open, or
on newer macOS go to System Settings, Privacy & Security, and choose Open Anyway.

To make something other people can open normally you need an Apple Developer account with two
certificates in your keychain, "Developer ID Application" and "Developer ID Installer":

```sh
SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
INSTALLER_IDENTITY="Developer ID Installer: Your Name (TEAMID)" \
packaging/mac/build.sh
```

Then have Apple check the installer, and attach the result to it:

```sh
# Once: save your Apple ID, team and an app-specific password under a name.
xcrun notarytool store-credentials unswitch-notary --apple-id you@example.com --team-id TEAMID

xcrun notarytool submit packaging/mac/build/Unswitch-0.1.17.pkg --keychain-profile unswitch-notary --wait
xcrun stapler staple packaging/mac/build/Unswitch-0.1.17.pkg
```

With `SIGN_IDENTITY` set, every program and native library inside the app is signed with the
hardened runtime and a timestamp. The bundled Node also gets the permissions in
`runtime.entitlements`, which it needs to run JavaScript and load the native modules.

## Updating

Quit Unswitch from the menu bar, then run the new installer. Your data stays where it is.

## Mac Calendar

**Connections → Mac Calendar** uses Apple EventKit on macOS 14 or later. It works independently of direct CalDAV, Google client registration and Composio. Users add accounts in Apple Calendar and [confirm each writable calendar in Unswitch](../../docs/connecting-apps.md#mac-calendar). The Mac grants full calendar access. Unswitch limits each connection to the calendar confirmed in a separate Mac dialog. In a chat, users can list events and create, edit or delete individual personal events. The Calendar page also changes repeating events and events with guests, sets how an event repeats, and shows the notes and guests of an event that the user opens. Apple Calendar handles invitations.

The Mac installer builds `unswitch-calendar` from `Calendar.swift` and embeds the privacy descriptions from `Calendar-Info.plist`. The signed helper uses the identifier `com.unswitch.calendar`. The app seals the final signed executable with `calendar.sha256`. For a source checkout, run `bash packaging/mac/build-calendar.sh` to build the standalone helper and digest under `server/calendar/build/`. Checking availability does not access events or request macOS permission.

## Google Calendar registration for publishers

To enable direct Google CalDAV sign-in, provide the **Desktop app** registration JSON as `UNSWITCH_GOOGLE_CALENDAR_DESKTOP` when packaging. The release workflow uses the matching repository variable. Enable the CalDAV API and complete the Google consent and verification requirements for the calendar scope. The broker uses an ephemeral loopback redirect, PKCE, OpenID email verification and direct token renewal.

Direct Dropbox sign-in uses `UNSWITCH_DROPBOX_CLIENT_ID`, the public app key of a scoped Dropbox app with **Full Dropbox** access and **Allow public clients** on. Register these exact redirects: `http://localhost:28787/dropbox/callback`, `http://localhost:28788/dropbox/callback` and `http://localhost:28789/dropbox/callback`. Enable only `account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write`, `sharing.read` and `sharing.write`. Sign-in fails if the granted permissions differ. Never package the app secret. The connector uses the last three to change and share files after review. Without the key, that window says sign-in is unavailable. A Dropbox app in development status accepts up to 500 users. Once 50 have connected, Dropbox allows two weeks to get production approval before it blocks new users. Dropbox reviews requests only from 50 users on, unless you ask for early review.

Google treats [installed desktop applications as public clients](https://developers.google.com/identity/protocols/oauth2/native-app). The release contains the desktop client ID and its public client secret. Never provide a web client, private key or user token. Without a registration the Google preset still fills in the CalDAV address and allows copying it. Users never register their own client.

## Uninstalling

- **Single-command / `--local-repo` installs:** Run `unswitch uninstall` in Terminal to stop Unswitch, clear Unswitch from macOS Privacy & Security permissions (`tccutil reset All com.unswitch.app`), and remove the `.app`, CLI shim, and `~/.local/lib/unswitch` while keeping your data — or `unswitch uninstall --purge-data` to also delete your data and logs. Remove Unswitch from macOS System Settings → General → Login Items if you added it there.
- **`.pkg` installs (manual removal):**
  1. Quit Unswitch from the menu bar.
  2. Run `tccutil reset All com.unswitch.app` in Terminal to clear Privacy & Security permissions.
  3. Delete `/Applications/Unswitch.app`.
  4. Delete `~/Library/Application Support/Unswitch`. This removes all your Unswitch data.
  5. Delete `~/Library/Logs/Unswitch`.
  6. Remove Unswitch from macOS System Settings → General → Login Items, if you added it there.

## For testing

Release builds produced by `packaging/mac/build.sh` intentionally ignore environment overrides (`UNSWITCH_DATA_DIR`, `UNSWITCH_LOG_DIR`, `UNSWITCH_PORT`, `UNSWITCH_TEST_QUIET`) so local processes cannot redirect the installed app's data or port. The `--background` flag works in both release and debug builds and starts the runtime without opening a browser window.

To run automated launcher tests against isolated scratch folders, compile `Launcher.swift` with `-DDEBUG`:

```sh
swiftc -DDEBUG -target arm64-apple-macos14.0 \
  -o packaging/mac/build/Unswitch.app/Contents/MacOS/Unswitch \
  packaging/mac/Launcher.swift packaging/mac/LauncherProof.swift -framework AppKit -framework ApplicationServices

UNSWITCH_DATA_DIR=/private/tmp/unswitch-test/data UNSWITCH_LOG_DIR=/private/tmp/unswitch-test/logs \
UNSWITCH_PORT=8931 UNSWITCH_TEST_QUIET=1 \
packaging/mac/build/Unswitch.app/Contents/MacOS/Unswitch --background
```
