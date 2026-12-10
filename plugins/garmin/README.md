# Garmin Connect Plugin

Read-only integration with the official **Garmin Connect Personal API** (`https://personal.connectapi.garmin.com`, or `.cn` for China accounts).

## Setup

1. Enable **Garmin Connect** under **Skills & Plugins**.
2. Open [Garmin Personal API Key settings](https://connect.garmin.com/app/settings/personalApiToken) (or [connect.garmin.cn](https://connect.garmin.cn/app/settings/personalApiToken) for China accounts) and sign in.
3. Click **Create Key**, accept the terms, pick an expiration window (30 days to 1 year), and copy the key immediately (Garmin only displays it once).
4. Paste the key in **Skills & Plugins → Garmin Connect** and click **Verify & connect**.

Unswitch encrypts your Personal API Key in this computer's local vault (`vault.enc`, protected by the OS keyring) and automatically exchanges it for short-lived 24-hour Bearer tokens in memory.

## Permissions

- **Health data reads:** Defaults to **Ask once per chat** (revocable under **Connections → Chats with access to health data**). Once connected, you can switch to **Allow without asking** in **Skills & Plugins → Garmin Connect → Details**.
- **Scheduled tasks:** Off by default. Enable **Allow in scheduled tasks** (here or under **Connections → Scheduled task access → Tools → Garmin**) and choose **Same as chat**, **Ask before reading**, or **Allow reads without asking**. Replacing or removing the key resets both permissions back to asking.

## Tools

- `garmin_get_activities` — Search/list recent workouts and activities.
- `garmin_get_activity_details` — Detailed stats for a single activity by ID.
- `garmin_get_daily_summary` — Daily rollups (steps, resting HR, calories, stress, hydration).
- `garmin_get_sleep` — Single-night sleep stages/scores or multi-day sleep summaries.
- `garmin_get_recovery` — Daily HRV and Body Battery reports.
- `garmin_get_metrics` — VO2 max / Max MET and weight / body composition trends.
