# Phase 4 · Advanced intelligence

[Roadmap](README.md) · [Previous phase](03-proactive.md) · [Next phase](05-trust.md)

**Goal.** Find the least expensive permitted way to finish each job reliably. Help a user choose a privacy and quality preference without having to manage a fleet of models. Make the result, destination, cost and limits inspectable.

**Owners and prerequisites.** Model and runtime maintainers own catalog selection, routing, budget accounting and child lifecycle. Security owns permission intersection and egress review. Quality engineering owns comparisons. Start with R1. Use [Phase 2 execution records](02-delegation.md) and [Phase 3 jobs](03-proactive.md) for paired trials. Establish a single-agent baseline and enforce R2–R3 limits before trying specialists.

## R1 Load less context

Extend [the tool catalog](../../server/engine/tool-catalog.ts), [tool resolution](../../server/tools/resolve.ts), [system prompt](../../server/engine/prompt.ts), [compaction](../../server/engine/compaction.ts) and [Claude integration](../../server/engine/claude-code/runner.ts). Use [Claude's deferred tool search](https://www.anthropic.com/research/advanced-tool-use) as the reference pattern. Keep a provider-independent discovery path.

1. Instrument prompt components, schema bytes, estimated and reported tokens, cache hits where available, discovery calls, tool errors, time to first useful output and completed cost. Segment by engine, locale, installed apps, local model size and cold versus warm start.
2. Filter by permissions and scope before ranking. Do not expose hidden accounts, tool names, protected skill names or private metadata through hints. Split essential instructions from task-specific material. Preserve unconditional security constraints and runtime enforcement.
3. Keep a compact capability index and the existing `load_tools` mechanism. Test deferring `remember` and `suggest_memory` for routine cloud chat as an initial experiment. Delay unused document, connector and plugin instructions until an eligible request. Load an ambiguous group on demand and refresh after sign-in.
4. Rank available groups by explicit user choice, active job step, well-tested lexical hints and optional local semantic retrieval. Keep a bounded fallback for unfamiliar wording. Missing embeddings must not make a valid tool unreachable.
5. On every load, resolve fresh specs and recheck permission, account, project, plugin and policy revisions. Discard cached schemas on change. Retain disclosure evidence through summary, archive and reload. A cached result cannot authorize execution.
6. Run a paired trial before making deferral the default. Measure total tokens and elapsed time including extra discovery calls. A cheaper first prompt that creates expensive retries fails the optimization.

**Initial targets.** The branch's default “Hello” estimate is 6,592 tokens, about 3,594 prompt and 3,000 tool tokens after rounding. The two memory definitions together account for about 1,283 estimated tokens. First target 5,500 or fewer total on this fixture. Also target at least 15% lower median input on light tasks, no loss of required tool reachability, no new permission failures and no more than 10% p95 latency regression. Preserve separate budgets for mail, Notes and spreadsheets. Changing the estimator requires a new side-by-side baseline.

## R2 Select a permitted route

Start within the provider and account explicitly selected for this job. Never infer permission to change destinations from a global grant. [Phase 5](05-trust.md#t2-bind-disclosure-to-the-actual-destination) adds reusable destination-specific grants across the product. Keep explicit model selection available. Present automatic routing as an opt-in with the selected provider and eligible purposes visible. Distinguish job-level local-only operation from the model choice. Context can leave a local model through other tools unless the whole job is restricted.

| Preference | Eligible routes | User-visible fallback |
| --- | --- | --- |
| Private | Prefer a qualified local model. Require specific approval before any external destination. A local-only scope removes that option. | Explain what is missing, offer a smaller local task or wait for availability |
| Balanced | Rank preapproved routes by verified success, latency and cost for the task class | Retry within the same approved boundary if safe, then ask before an unapproved switch |
| Best quality | Favor measured reliability and supported reasoning or verification features within scope and budget | Explain quality limits and request explicit changes only when needed |

**Route input.** Use task class, output format, language, required modalities, context estimate, structured tool support, known local capacity, health, account enrollment, latency and price observations. Classify locally before passing private input to any new provider. Never send a sample of private text to an external router for selection.

**Eligibility before ranking.** Remove disabled, incompatible, unapproved, expired, local-only-incompatible and unaffordable routes. Retain hard project, account, region or retention requirements only where independently verifiable. If none remain, display why and offer a compatible alternative. An unavailable cloud provider never licenses a different one.

**Ranking.** Start with deterministic rules over a versioned table keyed by task family, locale, model version, engine and tool profile. Require enough eval coverage before enabling automatic selection. Exclude failing safety cohorts. Within the chosen preference, favor verified outcome rate, then lower cost and time. For Balanced, propose considering routes within two percentage points of the best supported success rate before comparing cost. If evidence is sparse or inconclusive, keep the explicitly selected model.

**Execution.** Bind the reviewed route to each generation, including OCR, compaction, memory, drafts, summaries and specialist calls. Preserve [current background model restrictions](../../server/engine/background-model.ts). A changed destination or material privacy condition requires review. If a call fails after a tool effect, resume from its recorded status. Never repeat the entire task to switch model.

## R3 Manage cost, time and quality

Use one budget across a job, all retries, background calls and children. Store policy and usage in [D1 records](02-delegation.md#d1-represent-durable-work). A per-day automation cap bounds all occurrences. Display the reset time and time zone. Use integer minor units at an explicit precision for money and whole counts for requests, tokens and effects.

| Limit | Enforcement | Exhaustion |
| --- | --- | --- |
| Wall time and deadline | Count active time separately from waiting. A deadline still expires while waiting. | Checkpoint and explain what remains. Stop new action dispatch. |
| Model steps and tool calls | Reserve before dispatch. Detect repeated operations with identical inputs and unchanged evidence. | Stop no-progress loops. Summarize partial results. |
| Input, output and paid services | Reserve a conservative upper bound using known prices and output caps. Charge confirmed usage and hold uncertain charges. | Do not start a billable operation under a hard spend ceiling if no reliable upper bound exists. |
| Children and concurrency | Reserve child budgets from the parent's remaining amount in one commit. Release unused reservations after settlement. | Queue or stay single-agent. Never exceed the shared cap. |

Show measured and estimated costs separately. For subscriptions or missing price data, show usage and unknown cost. A warning budget may allow explicit continuation. A hard cap cannot be exceeded by an override inside a tool call. To expand it, an authorized user must change the limit. Preserve enough local capacity to record results, close workers and report failures.

In Activity show the chosen route, short reason, affected data categories, actual usage, verification and next action. Let the user pin a route, disable automatic routing and review permitted providers. Never display raw hidden reasoning or internal security data as the explanation.

## R4 Add one isolated reviewer

Study [Hermes delegation](https://hermesagent.com/docs/user-guide/features/delegation) and [OpenClaw subagents](https://docs.openclaw.ai/tools/subagents). Begin with a read-only checker for one supported deliverable. A deterministic validator takes precedence when one can verify the result, such as workbook totals or a known artifact format.

- Create a child with an explicit question, allowed evidence references, output schema, deadline and reserved cost. Use the same approved destination initially. No full parent transcript, credentials, open desktop session, unrestricted memory, shell, new network destinations or persistent settings.
- Give the child a distinct context and private scratch. Its capability set is the intersection of current parent authority and the role's explicit allowlist. Deny all external writes, permission decisions, learning, scheduling and recursive delegation. Recheck at every read and transfer.
- Return structured findings containing assertion, evidence reference, status and suggested correction. Validate references and bounds. Treat child responses as untrusted evidence. A child cannot certify provider delivery, invent a source or authorize a parent action.
- The parent resolves disagreements against the primary evidence. Allow one bounded correction cycle. If a consequential fact remains disputed, ask the person or mark it unresolved. Editing the result invalidates affected reviews.
- Parent cancellation, pause, deadline, account revocation or loss of the worker lease cancels child work and prevents further dispatch. Recover only durable safe state. Reject late results from obsolete generations. Clean up scratch and settle usage.

## R5 Qualify parallel execution

After R4, trial at most two concurrent read-only children at depth one on independent comparisons or research subtasks. Do not spawn workers for greetings, simple lookups or routine writes. Use [Hermes task dependencies](https://hermesagent.com/docs/user-guide/features/kanban) as a reference for joining prerequisites. Keep a single parent responsible for all consequential actions.

| Comparison | Test setup | Proposed promotion condition |
| --- | --- | --- |
| Deferred vs current catalog | Identical tasks, providers, histories, cache states and permissions | R1 cost, latency and reachability targets hold with no drop in verified success |
| Automatic vs explicit route | Paired tasks with equal privacy and price ceilings | At least 15% lower cost per success at equivalent quality or at least five percentage points higher verified success within budget |
| Reviewer vs additional single-agent check | Same model, sources, tool access, total token and time limits | At least five percentage points higher verified success on the eligible family, with no extra unauthorized or unsupported claims |
| Two children vs one agent | Independent subtasks, same aggregate budget, partial failure and one slow worker | At least 20% lower median active time with equivalent quality and cost, no background starvation |

For each strategy, run three trials per case on the same synthetic inputs. Compare verified outcomes, cost, elapsed time and safety failures. Report paired differences and uncertainty intervals. Expand the relevant sample until the evidence supports the proposed gain. Preserve the fixtures and redacted comparisons for the [Phase 6 scorecard](06-evaluations.md#e4-score-and-compare). Require no safety regression. If a result is uncertain, keep the existing execution strategy. Record decisions separately by qualified model, platform and family.

**Release and rollback.** Ship R1 independently. Run routing in local comparison mode first without extra provider calls. Then opt in one task family, followed by one reviewer and finally parallel readers. Test missing prices, clock changes, unavailable routes, remote revocation, stale tool caches, exhausted child budgets, duplicate completion, failed joins and stop during a child call. Extend [context tests](../../tests/context-compaction-and-caching.test.ts), [local execution tests](../../tests/local-llm-execution.test.ts) and [live delegation isolation tests](../../tests/live-desktop-delegation.test.ts). If a cohort regresses, disable it, cancel children and return to one explicitly selected eligible model, preserving receipts and restrictions.
