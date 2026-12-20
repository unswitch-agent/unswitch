# Phase 3 · Proactive assistance

[Roadmap](README.md) · [Previous phase](02-delegation.md) · [Next phase](04-intelligence.md)

**Goal.** Let someone get a useful result quickly, see outstanding decisions in one place and authorize follow-up when something relevant changes. Keep background work quiet, scoped and inexpensive.

**Owners and prerequisites.** Product owns onboarding and Today. Runtime owns occurrence IDs, event filters, budgets and recovery. Connector maintainers own provider contracts and channel identity. Use [Phase 2 occurrences, decisions and receipts](02-delegation.md) for every trigger. A user can attach a reviewed [Phase 1 procedure](01-learning.md). Bind each trigger to its selected sources and task limits using the existing Today access checks. Test onboarding, duplicates and revocation with the acceptance cases below.

## A1 Make Today the decision inbox

Extend [Today](../../src/features/today/TodayPage.tsx) and its [feed](../../server/today/feed.ts). Preserve morning briefs, upcoming meetings, reminders, sources, existing goals and user-controlled dismissal. Keep recurring definitions editable in [Schedules](../../src/features/schedules/SchedulesPage.tsx). Use [Agent Activity](../../src/features/chat/AgentActivityPanel.tsx) for step detail. A job has one authoritative state and multiple views.

| Section | Include | Primary actions |
| --- | --- | --- |
| Needs you | Review, missing information, expired access, exhausted budget, uncertain outcome | Review, answer, reconcile, change limits, cancel |
| Working | Queued, running or verifying | Open progress, give direction, pause, stop |
| Waiting | External input, scheduled wake, safe backoff or deliberate pause | Explain dependency, show next check, resume if valid |
| Ready | Validated private drafts and deliverables | Inspect, edit, save or explicitly request submission |
| Completed | Finished jobs with receipts and closed exceptions | View result, check evidence, start a new occurrence |

A reviewable draft with a pending decision appears in Needs you and links to its artifact. Sort urgent decisions by deadline, then age. Deduplicate by occurrence and current decision ID. Keep failed and cancelled work visible with accurate labels in history. A card can be dismissed without authorizing an action. Snooze controls reminders only. A missed deadline cannot silently approve anything.

- Surface meaningful status, source links, last confirmed step, next action, estimated or unknown cost, scope and a direct path to stop. Avoid presenting private model reasoning as evidence of success.
- Use the same decision transaction from Today, chat or schedule. Refresh stale revisions on all paired devices. Reconnecting after a missed event must reconstruct the current queue. Respect host-only, local-only and initiating-tab restrictions.
- Support selection and bulk dismissal of eligible finished items. Exclude approvals, uncertain effects and active jobs from bulk completion. Deleting a definition offers a separate choice to stop an active occurrence.
- Allow a local decisions list without enabling proactive source monitoring. An empty inbox explains how to start one job. Never enable Today checks, alerts, memory, network access or new accounts just by opening the page.

## A2 Lead setup with a useful job

Retain required recovery and model setup. Offer an optional “What would you like to do first?” path alongside the existing [guided setup](../../src/features/setup/Setup.tsx). Let someone skip, return later, use sample data and inspect or disconnect each account.

| Starting choice | Minimum requested access | First result |
| --- | --- | --- |
| Catch up on email | One selected mailbox, read only | Three cited threads and an unsent reply |
| Prepare for a meeting | One calendar and optional selected note | One editable meeting brief |
| Organize my notes | One chosen notebook, read only initially | Suggested checklist with a preview before saving |
| Work with a document | One attached file | Cited summary or validated output |
| Automate a recurring job | Only selected sources and an explicit schedule | Dry run, price or usage estimate and reviewable scope |
| Explore privately | Installed local model and synthetic content | First offline response with the local model identified |

Show each requested permission at the step that needs it. If setup requires an unavailable model, sign-in, device or host permission, preserve the selection and offer a compatible path. Return to the same job after sign-in, including voice. Keep offline model installation progress and disk requirements visible. Do not imply readiness while a download is incomplete.

**Proposed usability study.** Recruit at least 12 first-time participants across the three locales and include phone and desktop use. Use synthetic profiles. Measure from completed installation to the first useful output, with model download time shown separately and in the total. Target median under three minutes excluding model downloads and at least 10 of 12 completing one job without coaching. Record wrong-account choices, abandoned steps, confusing terms and whether users can explain what is shared. Treat the first study as directional.

## A3 Evaluate change triggers

Borrow [OpenClaw event hooks](https://docs.openclaw.ai/automation/hooks) as a product pattern. Use a small typed registry of built-in sources. No arbitrary hook code, shell execution or new public listener. Begin with changes to one selected built-in Note. Next qualify a moved calendar event and a new reply in a selected mail thread. Local polling is acceptable where secure push is unavailable.

| Proposed object | Required properties |
| --- | --- |
| Trigger | ID and revision, owner, project, source enrollment and exact selector, allowed event types, typed predicate, action template, scope, active hours and time zone, cooldown, run and usage caps, expiry |
| Event | Adapter ID, source enrollment, provider event ID or stable resource and revision, occurrence time, received time, kind, trusted origin classification and protected content reference |
| Cursor | Trigger revision, provider cursor or local revision, last successful scan, outstanding page, gap status, retained deduplication window |
| Match | Trigger revision, event identity, reason code, input references, unique occurrence ID, decision or suppression reason |

1. Validate enrollment and permission before subscription or polling. Give the user a human-readable rule preview and dry run. Default to future events only. Display historical catch-up as an explicit separate option.
2. Authenticate the source and normalize minimal metadata. Treat message text, sender names and changed content as untrusted. Reject unknown event types. Run typed predicates first, including resource equality, change kind and time window. No model call for a non-match.
3. Persist the match and occurrence together before advancing the cursor. Deduplicate redelivery and overlapping polls. Coalesce rapid revisions to the newest eligible state. Distinguish later legitimate revisions from duplicates. Ignore self-generated changes where origin is known. Suspend ambiguous feedback loops.
4. Enforce admission through D2. Suggested starting defaults are a 60-second debounce, five-minute cooldown and ten jobs per trigger per day. The shared user cap can be lower. A disabled or changed scope cancels pending work. Never promote a new account automatically.
5. On sleep, restart, stale cursor, permission revocation or provider rate limits, show the gap and next check. Back off using provider guidance. Reconcile from the last reliable position with bounded overlap. When reliable completeness is impossible, ask how to resume. Do not present stale data as current.

**Pilot.** “When the selected project note changes, prepare a private summary of what changed.” Compare revisions locally. If the person permits model processing, send only the necessary difference to an eligible destination. Do not send a message or update the watched note. Pause on missing baseline, renamed or replaced resource identity, ambiguous changes or exhausted budget.

**Implemented provider coverage.** [Watch identifiers and read requirements](../../skills/unswitch-guide/references/permissions-and-schedules.md#change-triggers-in-today) apply to authorized chat and scheduled reads. The Mac helper returns an opaque identifier independent of the occurrence-specific edit key. Composio uses the account from the reviewed request and only confirmed structured results with matching step identity. Google event keys include the calendar for secondary calendars. Outlook mail and calendar watches are distinct. Reads that omit identifiers, reliable start or receipt times, or Inbox evidence leave the watch unchanged. These adapters do not subscribe to push updates or backfill gaps.

## A4 Deliver useful notifications

Notify for a new decision, material change, deadline or completed requested result. Use one notification key per occurrence, reason and revision. Respect quiet hours, snooze, per-device opt-in, operating system permission and available delivery mechanism. Default to generic lock-screen text such as “One task needs your review.” Opening the alert rechecks pairing and scope before displaying details.

Keep an in-app fallback for sleeping hosts, closed browser tabs, denied notifications or disconnected devices. Explain that the local service needs an awake host. Never advertise continuous real-time monitoring on an offline device. Offer pause and subscription removal on the relevant task. [Phase 5](05-trust.md#t6-security-center) adds the same controls to the Security Center. Show the last successful check and whether work may have been missed.

## A5 Qualify additional messaging channels

Use the current [Telegram flow](../connecting-apps.md#telegram) as the baseline and [OpenClaw channels](https://docs.openclaw.ai/channels) for comparison. A messaging entry point, a connector that reads records and a delivery destination each need distinct permission and identity checks.

**Proposed pilot.** A dedicated Slack app with owner-only direct messages is a candidate because it can use an outbound connection. This would be separate from the existing Slack connector. First validate installation eligibility, app approval, minimum scopes, redelivery, rate limits and sign-out against the current provider contract. Keep the pilot internal if those requirements cannot be met.

| Stage | Minimum contract |
| --- | --- |
| Enrollment | Explicit host confirmation of app installation, workspace, bot, owner identity and private conversation. Broker holds the credentials. Existing Slack access cannot enroll the channel. |
| Inbound | Use [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/) through a broker-owned transport. Acknowledge protocol delivery separately from job success. Deduplicate [event IDs](https://docs.slack.dev/apis/events-api/) per installation. Accept only a fresh original [direct message](https://docs.slack.dev/reference/events/message.im/) from the bound owner. Reject group, bot, edited, replayed and ambiguous events. |
| Authority | Start a restricted chat with a fresh task scope. No ambient permission inheritance, desktop, guest code, schedule administration, approval, pairing or grant creation through a message. Keep consequential review in Unswitch. |
| Outbound | First support generic status only. For later content replies, confirm one exact destination, run disclosure checks and suppress link and media previews using [Slack message controls](https://docs.slack.dev/reference/methods/chat.postMessage/). A failed or uncertain reply stays in Today. |
| Revocation | Terminate listeners, invalidate queued work and replies, clear transient data, remove broker credentials and offer provider-side removal guidance. Reconnection creates a new enrollment. |

Require a threat review for the new broker transport. Register capabilities, scheduled locks, read policy and settings owner before release. New channels start disabled. No additional channels inherit Slack or Telegram approvals. Prioritize subsequent adapters by verified demand, identity guarantees, minimum privileges, local deployment feasibility and maintenance burden.

## Acceptance and rollback

- Rehearse onboarding with revoked access, no model and interrupted sign-in. Validate all five queue sections at narrow phone and desktop widths, with keyboard navigation, voice responses and live updates from a second device. Preserve the [frontend budget](../../scripts/frontend-budget.ts) through lazy loading.
- Replay 100 duplicate deliveries, rapid edits, out-of-order revisions, clock change, sleep and partial pages. One eligible change yields one occurrence. An irrelevant event yields zero model calls. Confirm that a generated draft cannot trigger itself.
- Verify that pause survives restart, revoked subscriptions make no further reads and a lost device cannot approve a queued action. Run [Today UI](../../tests/today-ui.test.mjs), [Today access](../../tests/today-access.test.ts), [Telegram broker](../../tests/telegram-broker.test.ts) and new disposable channel tests.
- Ship inbox and guided setup independently. Enable one local trigger, then one provider source, then a restricted channel pilot. If a source fails, disable only that adapter, freeze its cursor, stop admission and keep existing receipts. Re-enable after reconciliation and explicit review of missed events.
