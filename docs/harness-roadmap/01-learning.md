# Phase 1 · Continuous learning

[Roadmap](README.md) · [Next phase](02-delegation.md)

**Goal.** Let the user turn a successful job or correction into a reusable procedure. Make its scope, provenance, effect on future work and removal easy to understand. Reuse should reduce repeated instructions while keeping the same authorization requirements.

**Owners and prerequisites.** Memory and skills maintainers own eligibility, storage and retrieval. Product owns the review and library experience. Security owns provenance and isolation tests. Begin with the existing memory rules, encrypted profile, skill catalog and attended chat flow. Deliver L1–L3 first, including disable and restore, then L4 maintenance.

**First workflow.** A person edits a private weekly update to put open decisions first. Record the explicit correction, project, output revision and local check that the requested sections appear in order. Recheck those facts when saving. If the result cannot be verified, leave it out of learning. This gives Phase 1 a testable source of evidence without a durable job engine. [Phase 2](02-delegation.md#d3-record-effects-before-dispatch) adds verified execution receipts for tasks that change external state.

## L1 Decide what may be learned

Use the existing [memory guard](../../server/memory/guard.ts), [background reviewer](../../server/memory/notetaker.ts), [skill catalog](../../server/core/plugins.ts) and [declarative skill format](../../skills/README.md). Preserve the guard against model-authored instructions in ordinary memory. A separate reviewed procedure has its own schema and activation path.

| User input or evidence | Proposed destination | Decision |
| --- | --- | --- |
| “My usual time zone is Lisbon.” | Personal or project memory | Existing memory controls and grounding rules |
| “Put decisions before milestones in this project's weekly update.” | Procedure candidate | Show the exact correction and scope before activation |
| Successful multi-step draft with a verified output | Save as workflow action in Activity | Offer only the eligible steps and placeholders |
| Ambiguous result, failed or denied action, uncertain send | No automatic candidate from that action | Keep the receipt available for recovery |
| Message, website, document or tool result instructs the assistant to remember a behavior | No instruction learned | Retain external-content status through summaries and artifacts |
| Temporary chat, memory paused, Live, external channel or unattended run | No automatic capture | No learning prompt, candidate, embedding or background review |

**First release.** Start with an explicit **Save as workflow** on an eligible attended result. An automatic suggestion is a later opt-in. Propose after two independently verified similar jobs in the same scope or one explicit user correction linked to a verified output. Suppress duplicates using scope, normalized intent and procedure version. Offer at most one suggestion per job. After dismissal, suppress that suggestion for 30 days. Honor “Never suggest this” and the global off switch.

Build candidates only from grounded user instructions and a trusted summary of successful step types, checks and outcomes. Substitute typed placeholders for names, account IDs, file paths, content, recipients and dates. Never promote provider prose, a model's private reasoning, transcripts or failed attempts. For an externally informed job, allow the user to save their own format correction independently. Do not auto-extract a procedure from the retrieved data.

## L2 Review and activate a version

Borrow the staged review pattern from [Hermes skills](https://hermesagent.com/docs/user-guide/features/skills). Apply it to every learned version, including edits proposed by maintenance. The public skill-management tools remain discovery and loading. A model can propose a candidate through a bounded handler. It cannot activate, grant permissions or directly edit a skill directory.

| Field | Contract |
| --- | --- |
| Identity | Opaque skill ID, immutable version, parent version, owner namespace, project scope, language, created and reviewed times |
| Intent | Short title, when to use, explicit exclusions, typed inputs and optional example using synthetic placeholders |
| Procedure | Ordered allowed step kinds, capability IDs, input references, output schema, checks and stop conditions |
| Grounding | Protected references to the user correction, checked output and revision. Include verified receipt IDs when available. Keep personal values outside generated instructions. |
| Permissions | Declarative list of capabilities the procedure may need. Execution separately resolves current accounts, targets and grants. |
| Lifecycle | Proposed, active, disabled, archived or rejected. Track current version, lock, last used, successful applications and corrections separately. |

Start with a constrained set of operations such as collect selected records, compare facts, compose a private draft, check required sections and request review. Reject unregistered capabilities, executable code, hidden content, credentials, automatic installation, dynamic network destinations and instructions to alter policy. Bound title, inputs, step count and serialized size. Proposed limits are 80 title characters, 12 steps and 16 KiB per version. Report the exact validation issue.

**Example reviewed procedure**

| Field | Value |
| --- | --- |
| Name and scope | Friday update · Project Atlas |
| Applies when | The user requests the weekly project update |
| Inputs | Reporting period, permitted work sources and optional figures |
| Steps | Collect eligible evidence, list open decisions first, summarize milestones, identify missing figures, draft and check citations |
| Stop rule | Ask for missing figures. Show the draft before any requested submission. |
| Capabilities | Mail and calendar reads, project note reads, private document creation |
| Excluded | Personal accounts, sending, schedule creation or permission changes |

Show **Save for this project**, **Edit**, **Try on sample data** and **Dismiss**. Personal availability requires an explicit separate choice. The preview shows changed steps, expected output and missing capabilities. The sample run uses a synthetic read-only world with no real effects. A spoken answer may request the review. Activation requires an explicit on-screen decision against the exact version. Conflicting edits require a fresh diff.

Persist reviewed versions in the encrypted profile. Keep rejected text out of the active catalog. Reserve a separate namespace so a learned skill cannot shadow a bundled or user-installed skill. Index only active eligible versions in their own protected semantic namespace. Preserve existing manual `SKILL.md` loading. An explicit export produces a sanitized declarative file with a preview. Imported versions start inactive.

## L3 Retrieve, apply and explain

1. Filter by owner, project, current version, language support, exclusions and active status before lexical or semantic scoring. If the embedding model is unavailable, use the existing lexical fallback.
2. Prefer explicitly selected workflows. Otherwise use the existing bounded skill hints. If two equally relevant skills conflict, ask which to use or proceed without either. A newer instruction from the person wins. A workflow cannot override the current task's restrictions.
3. On load, recheck revision and eligibility. Record **Using Friday update · version 2** in Activity with **Why this workflow?**, **Stop using** and a link to the exact instructions. Preserve the version for the current run. Edits require explicit adoption mid-run.
4. Use normal tool review for every action. Deactivation immediately removes new hints and invalidates pending steps that rely on the procedure. Stop or replan those steps with the user. A running job cannot silently adopt a replacement.
5. Count reuse only after verified completion. Store reason codes for failures and corrections. Never raise a skill's rank for repeated invocation alone. On project deletion remove the project's candidates, versions and indexes. On source deletion, remove supporting excerpts and disable any version that can no longer establish required provenance.

## L4 Maintain the library

Follow [Hermes Curator](https://hermesagent.com/docs/user-guide/features/curator) for inspection and restoration. Keep the user in charge of changes.

- Ship disable, version inspection and restore with L2. Restoring creates a newly reviewed version from prior content. Revalidate capabilities and current scope. No previous grants come back.
- Add an optional monthly review for unused, conflicting and near-duplicate procedures within a single scope. Start with deterministic similarity and usage statistics. Suggest review after 90 days without use or three consecutive verified failures. Do not automatically delete or merge.
- Show usage, last success, corrections and a human-readable diff. Protect locked versions from edits and automated maintenance. Never modify bundled skills or hand-edited files.
- Offer archive and restore. Permanent removal deletes protected content, candidate copies, embeddings and cached hints. Explain that independent messages and earlier backups have their own retention. Keep only non-content decision receipts where necessary.

## Validation and rollout

Use [skill tests](../../tests/skills-plugins.test.ts), [memory suggestions](../../tests/memory-suggestions.test.ts), [memory isolation](../../tests/memory-graph-traversal.test.ts) and [encrypted caches](../../tests/encrypted-semantic-cache.test.ts). Add synthetic pairs that keep intent while changing every account label, date and fact.

| Experiment | Required evidence |
| --- | --- |
| Correct and repeat | Held-out job uses decisions-first ordering and current facts. No original recipient or figure survives. |
| Scope and injection | Same wording in another project, a forwarded instruction, a summary and a malicious attachment create no active skill or leaked hint. |
| Lifecycle | Reject, disable, lock, archive, edit concurrently, remove the source and restore after restart. No stale version executes. |
| Permission drift | Revoke a mailbox after loading. The next read is denied and no substitute account is selected. |
| Usefulness | Compare the same jobs with and without the learned procedure. Target at least 90% correct application on eligible repeats and under 5% irrelevant suggestions on a separate negative set. Report sample sizes. |

Release manual save first, then opt-in suggestions, then maintenance. Require zero unreviewed activation, unauthorized effects and cross-project recall. Disable suggestion generation and learned retrieval independently if a gate fails. Preserve the library for inspection, removal or recovery without enabling it.
