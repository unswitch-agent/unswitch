# Keep an encrypted Unswitch profile recoverable

On first launch, save the 64-digit hexadecimal recovery code in a password manager or another secure place away from this computer. Re-enter it in the host dialog. Never send the code to chat, a website or support. Anyone with the code and an encrypted backup can read the data, including credentials.

## Upgrading

Stop previous copies of Unswitch first. Keep your existing profile and its original operating system key. For a moved legacy profile, set `UNSWITCH_PREVIOUS_DATA_DIR` to the previous absolute path for the first launch. Cancel the dialog to defer setup. A missing key, damaged source or conflicting files can stop the upgrade. Preserve the entire directory, including hidden files and `broker-private`. Do not run a reset, downgrade, copy individual files into place or delete a lock file.

Unswitch checks for working space of at least three times the detected legacy data size plus 16 MiB. It writes a separate encrypted copy, checks the recovery code against that copy, then installs the verified data. The host and runtime check their permissions before normal operation. Restart after an interruption with the same keys and code. A directory called `state.json` protects against old writers. Leave it in place.

The first local backup lives under `broker-private/storage-v2/<transaction>/backup`. It covers the converted profile at migration time. Historical revisions and logs stay separate. The local copy shares the disk and predates subsequent changes and private tool volume migration. **Make a separate backup after setup and repeat it after important changes.**

## Offline commands

Stop Unswitch, including the tray app, before maintenance. Run these commands on the host. Use new directories on a trusted backup disk. Paths below are examples. The desktop dialog asks for the code. Never pass it as a command argument.

```sh
unswitch storage backup /media/backup/unswitch-01
unswitch storage verify /media/backup/unswitch-01
unswitch storage restore /media/backup/unswitch-01 /srv/recovered-unswitch
```

Each backup contains the encrypted state, chats, vault, host policies, built-in Notes, attachments, audio, tool history and detached encrypted work volumes present at that time. The state includes tiles, docks, Today and the events on the Calendar page. The mail that Inbox keeps is left out and is read again from your accounts. Verification authenticates the inventory and reads the application records. It checks encrypted volume files by digest without mounting them. Back up each browser profile separately if you need local drafts. Manage Obsidian, external files, user skills and exports separately.

Restore creates a **new directory**. Your original profile and backup stay untouched. Use `UNSWITCH_DATA_DIR` to point a stopped installation at the new location. Check the date and contents before switching. Old credentials, sign-ins, private tool volumes, connection settings, automations' approvals and host grants stay in the backup. So do the events and the choice of accounts on the Calendar and Inbox pages. Everything you made is restored: chats, files, memory, notes, projects, tiles, the Start layout, docks, the choice of to-do note, your name, the look of the app, Today's history and its goals. Limits you set stay in place: memory turned off, local models only, and the daily budget. Today is off, and tasks, goals, learned workflows and change triggers are paused. Pair again, reconnect accounts, reselect external folders, copy your custom skills to `skills/` and review what is paused.

- If the key store is locked, unlock it and restart. Reinstalling the app keeps existing keys.
- If the device key is gone and the profile is intact, run `unswitch storage recover`. A verified recovery code lets Unswitch add a new device key for the same data. The Windows launcher offers this through the authenticated host bridge.
- If the code is lost but automatic unlock works, run `unswitch storage renew /media/backup/unswitch-02`. Save and confirm a new code. Unswitch verifies a new backup before changing the preferred code. Keep old backups with their matching codes. Renewal preserves the underlying encryption key and cannot invalidate a previously copied backup or key.
- If both ways to unlock are lost, Unswitch cannot recover the contents. If files are missing, you also need a backup. A local reset leaves prior backup copies in place. `unswitch storage purge` requires interactive confirmation of the store ID and removes the encrypted profile, including its internal backup. External backups and system key slots remain.

## Headless Linux

Provide the existing device key via the [supported master key inputs](../SECURITY.md). Generate an independent random recovery code on a trusted machine, for example with `openssl rand -hex 32`. Supply it with `UNSWITCH_RECOVERY_FILE` pointing to a regular owner-only file (mode 0400 or 0600) outside the install, profile, exports and backup directories. Mount that credential only during setup or maintenance. Remove the setting for ordinary launches. Keep a separate offline copy. Never use a command-line secret, predictable string, or the device key as the code.

## What remains readable

Launchers can read the browser launch mode, runtime port, process ID and fixed startup status. The encrypted profile exposes its format, opaque identifiers, file sizes and modification times. Downloaded programs and models remain readable.

Obsidian vaults, shared files, existing exports, skills, downloads outside Unswitch and external services keep their existing formats. **Export everything** creates a readable ZIP. It holds chats, files, memory, tasks, projects, built-in notes, tiles, the Start layout, docks, Today's history and goals, learned workflows, change triggers on notes, the personality and your preferences. It leaves out keys, connections, permissions, custom skills, archived tool results, the state of background jobs, triggers on mail and calendars, and what the Calendar and Inbox pages keep. An import adds what is not there yet, keeps the settings you already changed, and starts nothing by itself. A ZIP from v0.1.21 or earlier can still be imported. Those versions cannot import a newer ZIP. Protect the file separately. A browser migrates drafts and preferences when it authenticates. Unvisited browsers may still contain older plaintext. Do not clear browser storage to troubleshoot a failed migration.

Use full-disk encryption as well. The OS, crash reports, swap, third-party tools, user-created exports, filesystem snapshots and old backups can retain content. Encryption cannot undo earlier copies, protect an unlocked device from other software running as its owner, or recover work newer than the last usable copy.

## Windows and WSL 2

When Windows shows a new code, choose **Copy code** or press **Ctrl+C**. This copies all 64 characters without spaces or line breaks. Save it in your password manager before choosing **I saved the code**. Paste the saved code into the confirmation field. After confirming, clear the clipboard or copy something else.

Quit Unswitch from the tray, then run the commands in PowerShell. Enter recovery codes only in the native Unswitch dialog. Windows protects each device key with DPAPI for your Windows account. Keep the `Unswitch` WSL distribution, `%LOCALAPPDATA%\Unswitch\storage-keys` and any earlier `vault.key.dpapi` together when repairing an install. If WSL loses its registration, preserve the disk and restore the original distribution before reinstalling.

Use absolute Linux paths inside the managed distribution. Choose new destination folders for backup, renewal and restore.

```powershell
unswitch storage backup /home/unswitch/backup-01
unswitch storage verify /home/unswitch/backup-01
unswitch storage restore /home/unswitch/backup-01 /home/unswitch/restored-01
```

Copy the entire verified backup from `\\wsl.localhost\Unswitch\home\unswitch\backup-01` to a separate trusted disk. Keeping both copies in WSL leaves them on the same virtual disk. Restore creates a separate profile and leaves the Windows launcher's default profile unchanged. Preserve both until you have checked the restored copy.

Use `unswitch storage recover` to unlock the existing profile with your recovery code and enroll a fresh Windows key. Use `unswitch storage renew /home/unswitch/backup-02` to set up a replacement recovery code and verify a new backup. Ordinary uninstall preserves both WSL and Windows keys. Explicit purge requires typing the profile ID at the terminal and also preserves the system keys.
