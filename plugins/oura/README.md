# Oura Ring Plugin

Read-only integration with the official **Oura Cloud API v2** (`https://api.ouraring.com/v2/usercollection/*`) via OAuth 2.0.

> Oura deprecated and retired Personal Access Tokens in December 2025. Connecting uses a free personal OAuth 2.0 application created in the Oura Developer Portal, with automatic single-use refresh-token rotation stored encrypted in this computer's local vault (`vault.enc`).

## Setup

1. Enable **Oura Ring** under **Skills & Plugins**.
2. Open [developer.ouraring.com/applications](https://developer.ouraring.com/applications) and click **New Application**.
3. Paste the exact Redirect URI shown in Unswitch (by default `http://localhost:8787/oauth/oura/callback`).
4. Copy your **Client ID** and **Client Secret** into Unswitch and click **Save & sign in with Oura**.

## Permissions

- **Health data reads:** Defaults to **Ask once per chat** (revocable under **Connections → Chats with access to health data**). Once connected, you can switch to **Allow without asking** in **Skills & Plugins → Oura Ring → Details**.
- **Scheduled tasks:** Off by default. Enable **Allow in scheduled tasks** (here or under **Connections → Scheduled task access → Tools → Oura**) and choose **Same as chat**, **Ask first** or **Always allow**. Reconnecting or disconnecting resets both permissions back to asking. The current connection keeps working until the new sign-in finishes.

## Tools

- `oura_get_daily_summary` — Daily Readiness, Sleep, and Activity scores + contributors.
- `oura_get_sleep_periods` — Detailed nightly sleep periods (deep/light/REM, efficiency, latency, HR, HRV).
- `oura_get_workouts` — Auto-detected & logged workouts plus optional guided/unguided sessions.
- `oura_get_heart_rate` — Continuous heart rate summarized by source (`awake`, `rest`, `sleep`, `workout`).
- `oura_get_stress_and_resilience` — Daytime stress, resilience, nightly SpO2, cardiovascular age, and VO2 max.
- `oura_get_profile_and_tags` — Personal info and user-entered enhanced tags.
