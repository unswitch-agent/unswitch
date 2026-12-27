# Phase 2 · Reliable delegation

[Roadmap](README.md) · [Previous phase](01-learning.md) · [Next phase](03-proactive.md)

**Goal.** A task can wait for information, approval or connectivity, survive a restart and continue from the last safe step. A user can tell what was attempted, accepted and verified. The system never blindly repeats a write with an unknown result.

**Owners and prerequisites.** Runtime owns execution and recovery. Storage owns durable commits and migration. Broker and connector maintainers own dispatch and reconciliation. Product owns decisions, receipts and stop controls. Start with the [Phase 1 workflow](01-learning.md) and its checked draft. Use the existing profile, Today access checks and approval paths. Exercise each new effect against the D5 fault matrix before enabling it.

**First handoff.** Pin the learned procedure version to one Friday occurrence. Persist the missing-figure question, restart and continue the draft after a reply. Use the current task's confirmed sources, account, destination and limits. Check them again at dispatch, including after resume. A workflow supplies instructions only. If the selected adapter cannot enforce the required scope or approval, keep that step in draft or manual review.

## D1 Represent durable work

Keep [chat runs](../../server/engine/run.ts) as workers. Keep [schedules](../../server/schedules/runner.ts) as recurring definitions, [Today](../../server/today/runner.ts) as goals and presentation, and [Agent Activity](../../src/features/chat/AgentActivityPanel.tsx) as an inspection surface. Use one execution record for each occurrence. The scheduler, Today and manual retry must never claim the same occurrence independently.

Use the existing encrypted profile and single-writer lock for the first implementation. Persist a versioned transition and the current record in the same durable commit. Use the [storage registry](../../server/store/profile-files.ts), [sealed storage](../../server/store/sealed.ts) and [recovery rules](../storage-recovery.md). Store large content once behind sealed references. Do not start another plaintext job database. Measure checkpoint size and flush latency on large profiles before widening access.

| Record | Required fields and semantics |
| --- | --- |
| Definition | Stable job ID, owner, origin, project, goal, trigger, scope revision, plan revision, budget, expiration, enabled state |
| Occurrence | Run ID, unique definition and occurrence key, source chat, state, monotonic revision, next eligible time, absolute deadline, attempt, worker lease generation, cancellation revision |
| Step | Stable step ID, dependencies, kind, input references and revisions, output references, evidence, status, usage, safe retry classification |
| Checkpoint | Schema version, actual plan, completed step IDs, unresolved question, validated artifacts and next eligible steps. Never persist live callbacks, model scratch reasoning, guest handles or browser session authority. |
| Review | Opaque ID, step, exact proposed operation reference, destination and account binding, policy and content revisions, expiry, required decision class and state |
| Effect | Stable effect ID, occurrence and step, operation class, target reference, payload fingerprint, current state, attempt count, provider evidence and verification method |
| Event | Sequence number, run revision, transition, actor class, reason code and time. Emit UI updates only after commit. |

A recurring occurrence key includes the definition and intended time slot with time zone. Reserve the same uniqueness check for [Phase 3 event identities](03-proactive.md#a3-evaluate-change-triggers). A new manual job gets a new key. A retry references its existing occurrence. Prevent parallel runs of the same recurring definition until the preceding effect is reconciled or the user explicitly skips it.

## D2 Admit, pause and recover

> **Not built.** Waiting for input, backing off, verifying and `POST /api/jobs/:id/answer` are plans. Jobs today move between queued, running, waiting for approval, paused, uncertain, blocked and the four final states.

| From | Input or condition | Result |
| --- | --- | --- |
| Queued | Capacity, scope and budget available | Claim one lease and enter running |
| Running | Missing fact or decision | Persist waiting for input or waiting for approval, then free the worker |
| Running | Transient read failure | Back off until a saved wake time, preserving the deadline |
| Running | Cancellable pause | Cancel pending calls, persist paused and release capacity |
| Waiting or paused | Valid answer or explicit resume | Revalidate and queue remaining eligible steps |
| Running | Provider may have acted | Enter verifying or uncertain according to available evidence |
| Verifying | All required assertions met | Complete and publish receipt |
| Verifying | Missing evidence or conflicting state | Mark uncertain or needs review. Never infer success. |
| Any active state | Revocation, stop or deadline | Stop new dispatch. Record cancelled, expired or blocked. Reconcile any possibly submitted effect separately. |
| Terminal | New request to repeat | Create a separately authorized occurrence. Keep old receipts immutable. |

- Reserve capacity through the [shared admission path](../../server/schedules/runner.ts). Use the shared concurrent scheduled slots per user (up to 5 on cloud models, up to 2 on local models). Waiting, paused and backoff states consume no model or worker slot. Keep deadlines independent of worker time. Display both elapsed active time and time waiting.
- Commit using the expected run revision and lease generation. Reject a stale writer. On startup, recover only after vault, storage, policy and isolation checks. Fence the previous worker. Rebuild context from bounded reviewed references. Never automatically restart live media, desktop automation, a temporary chat or an interactive browser session.
- Allow at most three attempts for a confirmed retryable read in the initial implementation, with bounded backoff and provider retry hints. Authenticate again when required. Ask for a new scope if the account changed. Stop repeat tool calls that return no new evidence. Avoid charging a new step without reserving its budget.
- If the profile is full, corrupt or cannot commit a required transition, stop before external dispatch. If that happens after dispatch, retain the prior pending record. Restore into quarantine. Do not resume restored credentials or jobs until current authorization and outstanding effects are reconciled.

## D3 Record effects before dispatch

Generalize [Today's action status](../../server/today/store.ts) and [uncertain-write recovery test](../../tests/today-runner.test.ts). Use [LangGraph persistence](https://docs.langchain.com/oss/python/langgraph/persistence) and its [interrupt guidance](https://docs.langchain.com/oss/python/langgraph/interrupts) for checkpoint design.

1. Freeze the final action and classify it as local pure computation, read, reversible write, provider-deduplicated change or non-repeatable change. An unknown effect cannot execute unattended.
2. Revalidate policy, target, input revisions, source lineage, budget, lease and decision. Write and flush a pending effect before passing it to the broker. The broker independently checks the operation and consumes any required single-use authority.
3. Persist the provider acknowledgement or explicit rejection. Track each item in a batch separately. Record evidence against the original effect ID. On ambiguous transport failure, process death or unparseable acknowledgement, enter uncertain.
4. Use an authorized status read or the provider's documented deduplication contract to reconcile. Reuse a provider request key only within its verified validity window and for identical input. Never infer absence from an incomplete search. Where reconciliation is unavailable, ask the user to inspect the destination. Do not offer an ordinary Retry button for an uncertain send.
5. Verify the requested outcome. Preserve the difference between accepted, externally verified, user-reported and unknown. An adapter can promise only what its provider contract establishes.

Local commits and external services cannot in general form a single atomic transaction. The safety target is **no automatic duplicate submission after an ambiguous outcome**. A crash between writing the pending record and a possible send may require manual resolution. Explain that trade-off on the receipt.

| Job | Evidence required | What the reply can claim |
| --- | --- | --- |
| Save a note | Authorized readback with expected revision and content digest | Saved and checked |
| Produce a workbook | Reopen locally, check sheets, formulas, required values and expected totals | Created, with named validation results |
| Update an event | Read back the correct account, event identity, time zone, invitees and revision | Event updated. Guest responses remain separate. |
| Send mail | Provider acceptance with an operation reference. Verify sent copy only if supported and authorized. | Submitted or recorded in Sent. Never claim recipient delivery from submission alone. |
| Partial batch | Per-item provider outcome and verified subset | Enumerate succeeded, failed and uncertain items. Retry only confirmed eligible failures. |

## D4 Resume a specific decision

The current [schedule consent path](../../server/schedules/consent.ts) can save a future permission on eligible stops. Preserve it separately. Add **Approve this step**, **Edit**, **Decline** and **Cancel job** where applicable. Use the checkpoint pattern in [OpenClaw Lobster](https://docs.openclaw.ai/tools/lobster). A reference to a checkpoint confers no authority.

**Proposed commands** run through the existing paired request and signed-action infrastructure. Keep the full content in its protected store. Send opaque identifiers over event streams.

| Command | Input | Success or failure |
| --- | --- | --- |
| `GET /api/jobs/:id` | Authorized session | Current revision, safe state, permitted controls and redacted receipts |
| `POST /api/jobs/:id/answer` | Expected revision, question ID, typed answer, request ID | Persist answer and invalidate dependent work. Reject a stale or unrelated answer. |
| `POST /api/jobs/:id/decision` | Expected revision, review ID, choice, channel, request ID | Atomically record one valid decision. Return the previous result for a repeated identical request. |
| `POST /api/jobs/:id/control` | Expected revision, pause, resume, cancel or reconcile | Apply only legal transitions. Reconcile performs a permitted read and cannot submit the original write. |

Use conflict for a stale revision, gone for an expired review, forbidden for absent authority and invalid input for an unsupported transition. Withhold cross-scope details. A stale card offers refresh. Show a diff when a draft, recipient or attachment changed. An edited draft receives a new review. An expired dispatch grant requires fresh approval even if the old card was accepted. Never accept a voice response recorded before the new card was displayed.

A one-time approval cannot create a standing grant. A standing grant cannot override “show me before sending.” A new weekly occurrence gets its own review. Keep the same review visible in Today, the schedule and its chat with one decision owner. Preserve private initiating-tab reviews for Live.

## D5 Migration, fault matrix and exit

1. Build the store and replay synthetic transitions without new live effects. Import legacy schedule and goal definitions with stable links. Treat old stops as historical receipts. A label or old prompt cannot reconstruct an executable action.
2. Enable restartable draft-only tasks. Add Notes with readback first, then a single approved mail submission. Add calendar, generated documents and mixed batches one adapter at a time after provider qualification.
3. Inject termination before and after claim, checkpoint flush, approval, pending-effect flush, broker dispatch, provider acceptance, receipt flush and verification. Test two tabs, repeated requests, a stale worker, disk full, revoked scope, pause during send, daylight-saving changes, sleep, lost network and credential replacement.
4. Require one authoritative terminal or safe waiting state per occurrence, no duplicate irreversible dispatch, no leaked worker slot, no resurrected approval and no “verified” without evidence. Run [scheduled consent](../../tests/scheduled-consent.test.ts), [authorization lifecycle](../../tests/authorization-lifecycle.test.ts), [retry](../../tests/stream-errors-and-retry.test.ts) and the Friday scenario.
5. On regression, freeze admission for converted definitions, keep the receipt reader and reconciliation UI, and allow safe draft export. Never hand an unresolved occurrence back to the legacy scheduler. Resume expansion only after repairing and replaying its entire fault matrix.
