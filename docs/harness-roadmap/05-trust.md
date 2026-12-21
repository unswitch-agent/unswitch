# Phase 5 · Strengthen trust

[Roadmap](README.md) · [Previous phase](04-intelligence.md) · [Next phase](06-evaluations.md)

**Goal.** A person can predict what a task may read, what may leave the device and which changes require a decision. Switching provider, restoring a backup or connecting a second account cannot silently widen that authority.

**Owners.** Security and runtime maintain the decision and dispatch paths. The desktop team owns independent confirmation. Product and design own disclosure copy, account selection, Security Center and recovery. Start with the current [trust model](../../SECURITY.md) and the permission and recovery tests from Phases 1–4. Inventory effective access in T6, then apply the common rules to existing chats, learned procedures, resumable jobs, triggers, routing and specialists.

## T1 Separate memory from retention

**First patch.** Correct the [chat menu](../../src/app/ChatMenu.tsx), [setup](../../src/features/setup/Setup.tsx), help and all three locales. Describe the actual toggle. Proposed copy is “Memory is paused. This conversation stays in your history.” A sentence typed into chat cannot promise deletion. Surface the actual mode indicator at creation, resume and export.

| Choice | Conversation and files | Personalization and search | Network policy |
| --- | --- | --- | --- |
| Normal | Existing encrypted history and Files behavior | Existing memory, project and search preferences | Current authorized destinations |
| Pause memory | Retain encrypted history. Explain separately retained files. | Skip recall, memory tools, extraction, suggestions and later cross-chat retrieval while paused | Unchanged |
| Temporary | Session-only buffers. Discard on close, logout, expiry or process death. No background resume. | No history, index, embeddings, cloud prompt caching request, learning, export, backups or persistent activity payload | Explicit model selection and normal disclosure gates. Explain external retention. |
| Local only | Independent switch for chat or project, compatible with the rows above | Eligible local retrieval only | Block remote models, connectors, external search, networked tools, remote speech, cloud OCR, Live and remote handoffs for this scope |

Temporary mode initially supports local or explicitly selected cloud conversation and local read-only attachments. Hide unsupported tools. Refuse work requiring persistent external effects, scheduling or persistent files until the user explicitly starts a normal job. Offer a separate, reviewed save of selected output. Never silently convert the session. No recovery guarantee for unsaved work. Keep temporary content out of browser persistence, thumbnail caches, diagnostic reports, SSE replay and crash recovery. Use memory only or encrypted scratch with a session-only key and startup cleanup. Document limits such as OS swap and provider retention. Local-only mode excludes remote paired clients from the protected content, including bootstrap and event streams. Enabling it cannot recall earlier disclosures.

**Evidence.** Reload paused chats and confirm history survives. Search from another chat and confirm no paused match. For temporary mode, put distinct synthetic markers in prompt, file, title, response and errors. Close, crash and restart. Check all owned stores, indexes, exports and browser caches for marker recovery. Exercise project moves, existing chats, cloud defaults and offline failure. A local-only job produces zero remote requests, including background calls.

## T2 Bind disclosure to the actual destination

[Model disclosure settings](../../server/store/model-context.ts) now bind to one provider. The [broker](../../server/broker/grants.ts) also checks enrollment, operation, category and scheduled task for covered requests. The full target key uses the provider, destination boundary, opaque account enrollment generation, project or explicit personal scope, purpose and data category. A display name, email address or mutable alias is insufficient. A key rotation that cannot establish continuing account identity requires review. Token refresh under a verified unchanged identity can keep the grant.

- Keep categories `memory`, `tools` and `files` independent from sensitivity policy. Distinguish direct chat, background processing and unattended work. List the covered purposes on the card. Default new grants to the narrowest requested scope.
- Show the receiving service and model before sending. Under a routing service, restrict reuse to the reviewed route and any verifiable downstream constraints. Block unattended delivery if the required downstream boundary is unknown. A new destination asks again.
- Recompute [transfer decisions](../../server/disclosure/model-transfer.ts) for initial generation, tool output, retry, summarization, compaction, notetaking, schedule drafts and model escalation. Keep Live grants separate. Recheck account and policy revisions after asynchronous review and immediately before dispatch.
- Migrate old global allows and trust to inactive review suggestions. Preserve effective restrictions. Never distribute the old grant to every provider or silently choose the current model. Hold affected automations with one review entry per scope. Revocation cancels pending sends. Revoking then re-enabling cannot revive an older request.
- Use [permission commits](../../server/store/permission-commit.ts) and the [ownership checker](../../scripts/permission-ownership-check.ts). Store sensitive keys outside model-visible state. Expose only labels, revision and available actions to the UI. Offer reset by provider and reset all.

**Evidence.** Test provider A → B, account replacement under the same name, same-account renewal, project transfer, route change, permission reversal during classification, missing enrollment, stale backup, failed write and two active tabs. A grant for A never authorizes B.

## T3 Keep a mandatory credential check

Move structural credential classification ahead of optional semantic trust in [disclosure policy](../../server/disclosure/policy.ts), [prechecks](../../server/disclosure/precheck.ts) and the final broker dispatch paths. Reuse [secret patterns](../../server/security/secret-patterns.ts). Keep provider authentication in typed broker-owned transport fields. Apply the following decisions to application data.

| Finding | Attended action | Unattended action |
| --- | --- | --- |
| Broker credential or managed authentication material in content | Block and offer to remove the content | Block |
| Recognizable user-provided key, password-bearing header or private key | Redact by default. Permit a fresh on-screen one-time exception only for an explicitly supported reviewed destination. | Stop for review, no saved override |
| Uninspectable protected content, unknown origin or unavailable required check | Offer a safe alternative or explicit eligible review of the full object. Block if adequate review is impossible. | Stop |
| No mandatory finding | Continue through category checks, destination policy and any optional semantic review | Apply the same checks and hold any required decision |

Use the same classification for both engines, web traffic, direct and hosted apps, MCP, generated files, OCR, speech, attachments and archived results. Define separate capabilities for continuous media, which cannot promise frame-by-frame secret detection. Where the required check cannot be enforced, keep that capability unavailable for protected tasks. Explain residual exposure at session start. Review an edited or redacted payload afresh. Never include the match in logs or speech.

Replace the current [standing trust expectation](../../tests/claude-model-transfer.test.ts) with explicit tests for ordinary trusted data and mandatory matches. Preserve one-time decisions, classifier uncertainty and withdrawal behavior. Add Bulgarian and mixed-language cases to [reviewer qualification](../../scripts/disclosure-qualification.ts).

## T4 Independently authorize high-impact actions

The [broker serves the production UI](../../server/broker/trusted-ui.ts) and [reviews covered operations](../../server/broker/transaction.ts) independently on the host. The controller still assembles chat context, identifies tasks and requests access within existing grants. Verify every path for increases in lasting permissions, bulk deletion, consequential desktop submission and external sharing of protected content before claiming full coverage.

1. The broker independently classifies a typed operation against a canonical effect registry and actual provider request. Unknown high-impact classifications are blocked. A model-supplied risk score never reduces the requirement.
2. Freeze the account enrollment, operation, complete recipients and destination, payload and attachments, task and step revision, initiating session, expiry and policy generation. The broker produces the trusted summary and exact preview. Have the host display it independently of page code. A remote client may request review and see its status.
3. Require an explicit host decision for these classes. Reject unattended, expired, mismatched and replayed decisions. Preserve ordinary localized voice approvals for eligible low-risk single requests. Unsupported hosts leave high-impact work pending or manual with a clear reason.
4. Consume the one-use decision atomically with authorization of the exact dispatch. Recheck revocation and cancellation. A changed request needs a new decision. A crash after consumption becomes an uncertain effect under [D3](02-delegation.md#d3-record-effects-before-dispatch).
5. Store only a minimal protected receipt. Independently review the broker classifier, native presentation, dispatch boundary and remaining trusted components before expanding coverage. Do not claim full runtime independence for unconverted paths.

**Acceptance.** Missing host proof, an approval for a different attachment, a changed recipient, expired session, denied request, replay, cancellation and a second racing decision cause no extra dispatch. A fresh valid approval authorizes one matching request. Existing folder and desktop enrollment still happen only on the host in Settings.

## T5 Scope every autonomous assignment

Consolidate [Today access](../../server/today/access.ts), Phase 2 job restrictions and Phase 3 trigger limits into a shared restriction on top of [scheduled eligibility](../../server/schedules/connectors.ts). Migrate each existing scope without widening it. Recheck Phase 4 child scopes against the migrated parent. A schedule's prompt is never its permission list.

| Stored field | Meaning and check |
| --- | --- |
| `scopeId, revision, owner, projectId` | Immutable revision, bound to one approved assignment. Any widening needs review. |
| `sources[]` | App, exact account enrollment, resource selectors, permitted read operations and disclosure categories. Reject ambiguous selectors. |
| `effects[]` | Typed effect, target, maximum count, allowed content class and review rule. Empty means draft only. |
| `destinations[]` | Allowed model routes and external recipients. No generic fallback. |
| `limits` | Deadline, wall time, calls, tokens, spend where known and per-run effect count. Reserve before starting each step. |
| `provenance` | Protected references to source revisions, external-content markers and their derivations. Missing evidence stops automatic transfer. |

Apply scope before tool discovery and at the broker boundary. A selected source never grants a read. Derived artifacts inherit the union of source restrictions. Deleting or changing a required source invalidates downstream reviews. Preserve hard locks on Computer Use, Hosted Browser and Telegram in schedules. For imported or broad legacy tasks, show a suggested narrow scope, pause pending explicit review and offer a draft-only conversion.

## T6 Security Center

Extend [Doctor](../../scripts/doctor.ts) with a read-only inventory and surface it in [Privacy and security](../../src/features/settings/sections/PrivacySection.tsx). Use [OpenClaw's audit](https://docs.openclaw.ai/gateway/security/running-the-audit) as the reference for stable finding IDs. Explain the impact, affected scope, last use if known, direct fix, confirmation needed and result of rechecking. Health states are healthy, attention, blocked and unknown. A failed probe cannot show healthy.

| Proposed check | Seeded condition | User action |
| --- | --- | --- |
| `isolation.unverified` | Worker or vault verification unavailable | Block affected execution and show platform recovery |
| `model.legacyTrust` | Migrated global rule | Review purpose and destination |
| `task.broadScope` | Missing task scope or stale account | Pause and narrow |
| `device.stale` | Idle paired browser | Inspect last use, expire or revoke just that browser |
| `grant.unused` | No observed use for 30 days | Inspect, shorten or remove. Unknown use remains unknown. |
| `transfer.unresolved` | Missing provenance or unresolved write | Open protected receipt and reconcile |

Add individual device revocation alongside [revoke others](../../server/routes/session.ts), configurable remote idle expiry and fresh authentication before sensitive privilege changes. Suggested remote idle timeout is 30 days. Show remaining sessions before bulk removal. Revoke active streams and pending decisions when a device is removed.

**Pause all automation** persists across restart. Stop admission for schedules, Today, triggers, channel-initiated work and their descendants. Cancel pending dispatch, let already submitted effects reconcile and preserve manual chat and emergency stop. Resume explicitly, preview missed work and never backfill sends automatically.

## Release and rollback

- Start with the read-only inventory, accurate copy and mandatory decision tests. Release destination grants with the review and reset controls next. Enable temporary mode, high-impact host controls and new task scopes separately after their gates pass.
- Require complete coverage of registered high-impact routes, all seeded findings, zero unauthorized transfers and no lost restrictions after fault injection. Exercise [authorization](../../tests/authorization-lifecycle.test.ts), [recovery](../../tests/restore-safety.test.ts), [scheduled access](../../tests/scheduled-authorization.test.ts) and [pairing](../../tests/privacy-pairing-ui.test.mjs).
- Roll back by disabling the affected execution class and retaining the restrictive reader. Do not restore global trust or pre-revocation device state. If a host cannot validate the new policy, offer read-only recovery.
- Review against [OWASP agent controls](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html) and [tool misuse mitigation](https://genai.owasp.org/agentic-applications-2026/asi02-tool-misuse-and-exploitation/). Record remaining limitations in the security model.
