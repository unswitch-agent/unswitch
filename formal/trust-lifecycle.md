# Verifying reusable permissions

Run `npm run check:trust-model` for deterministic state exploration. Run `npm run check:trust` to include signed browser, broker and integration checks. The latter runs in `npm run check` on CI and release builds. The runner compares completed checks against the connector and plugin registries. A missing, skipped or duplicate required check fails the command.

## Contract

A covered interactive lookup must dispatch exactly once with zero approval cards, including in a fresh chat. Only an explicit click on the offered permanent choice can widen that permission. A denial delivers nothing. A one-time or spoken approval cannot create a permanent grant. Revocation must make the next uncovered request ask again. One destination's permission cannot substitute for another's.

Read permission allows obtaining data. Disclosure trust allows sending inspectable private filters to the selected destination. The two choices are independent. A plugin read card may also approve the displayed filter once. Account reads can have a separate disclosure decision. Health read revocation rotates the collection generation and clears its trust. Action approvals for unverified tools remain mandatory even when disclosure is trusted.

## Executable models

| Area | State and events | Observations | Transitions |
| --- | --- | --- | ---: |
| Registered lookups | Read and trust bits per enrollment. Ordinary and sensitive filters, deny, voice, once, always, revoke either choice, restart | Exact card sequence, persistence, dispatch count, two further requests in new chats | 1,077 |
| Chat model | All 16 combinations of three category choices and sensitive-data trust. Set and clear each bit | Settings response, all eight source subsets in each state, two concurrent broker requests per edit | 128 |
| Website reading and search | Broad access, exact access and disclosure trust for each tool. Set and clear each bit | Signed Settings edits, stage matching and different sensitive requests through the broker | 96 |
| Outbound plugins | All 16 combinations for the three audio plugins and Shop. Set and clear each bit | All four plugin hooks after disk reload, matching and mismatched destinations | 128 |
| Composio metadata, Other apps and custom MCP | All eight combinations of destination trust. Set and clear each bit | Metadata review, transfer trust, mandatory action approval and MCP credential binding after reload | 48 |

The current registry has 21 account connectors, three ordinary plugin read scopes and two health scopes. The lookup model in [trust-machine.ts](./trust-machine.ts) imports no production policy code. It enumerates reachable states breadth-first until no new states appear. Each account has 44 edges, each ordinary plugin scope has 35, and each health scope has 24. Self-loops count. The checker replays a shortest path to each source state and its outgoing event through the real session, permission store and card decision code. It then probes the resulting state. Failures include the owner and event sequence or the starting mask and edit. The other models enumerate their full bit products directly.

## Checking the checker

Run `npm run check:authorization-mutations`. The harness first requires the unmodified check to pass, then introduces one defect at a time in a disposable copy. The named check must fail with an assertion. A crash, timeout or missing check fails the harness. Defects include dropping only IMAP trust, discarding one provider's saved read, weakening credential binding, losing trust after reload and asking for a second native web approval.

## Limits

The counts describe finite state spaces with synthetic enrollments and payloads. Exhaustiveness applies to the listed events and states. Replaying each edge from one witness does not prove that all histories with the same bits are equivalent. Provider transports are fixtures. The checks do not establish live service availability, arbitrary payload classification, every concurrent interleaving, or behavior of already-installed releases. Separate integration checks exercise signed card clicks, changed enrollments, stale decisions, broker restarts, concurrent requests and scheduled boundaries. Session-only and one-time tools have separate policies. Page permissions are outside these models. The Calendar and Inbox pages read only accounts chosen there and never ask, and [separate tests](../tests/page-sources.test.ts) cover them. They do not receive a permanent disclosure grant.
