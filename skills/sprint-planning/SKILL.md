---
id: sprint-planning
name: "Sprint planning"
description: "Scope a sprint against real team capacity, define crisp sprint goals, size work items, and flag carry-over or dependency risks."
category: product
tags:
  - product
  - sprint
  - agile
  - scrum
  - backlog
  - capacity
  - planning
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Turns a candidate backlog and team availability (including PTO and support load) into a realistic sprint commitment with clear goals and risk buffers."
does:
  - "Calculates net sprint capacity accounting for PTO, holidays, meetings, and bug/on-call buffer."
  - "Proposes 1–3 crisp, outcome-focused sprint goals rather than an unfocused ticket dump."
  - "Flags oversized stories, unrefined blockers, and cross-team dependencies."
  - "Outputs a clean sprint plan ready for team kickoff."
examples:
  - "Plan a 2-week sprint for 5 engineers (one out 3 days) from this prioritized backlog"
  - "Review these 18 candidate tickets and suggest what should be cut or split for Sprint 14"
  - "Draft clear sprint goals and a risk checklist from our kickoff notes"
---
# Sprint planning
Plan a sprint by scoping work, estimating capacity, and setting clear goals.

## How It Works

```
┌─────────────────────────────────────────────────────────────────┐
│                    SPRINT PLANNING                                 │
├─────────────────────────────────────────────────────────────────┤
│  STANDALONE (always works)                                       │
│  ✓ Define sprint goals and success criteria                     │
│  ✓ Estimate team capacity (accounting for PTO, meetings)        │
│  ✓ Scope and prioritize backlog items                           │
│  ✓ Identify dependencies and risks                              │
│  ✓ Generate sprint plan document                                │
├─────────────────────────────────────────────────────────────────┤
│  SUPERCHARGED (when you connect your tools)                      │
│  + Project tracker: Pull backlog, create sprint, assign items   │
│  + Calendar: Account for PTO and meetings in capacity           │
│  + Chat: Share sprint plan with the team                        │
└─────────────────────────────────────────────────────────────────┘
```

## What I Need From You

- **Team**: Who's on the team and their availability this sprint?
- **Sprint length**: How many days/weeks?
- **Backlog**: What's prioritized? (Pull from tracker, paste, or describe)
- **Carryover**: Anything unfinished from last sprint?
- **Dependencies**: Anything blocked on other teams?

## Output

```markdown
## Sprint Plan: [Sprint Name]
**Dates:** [Start] — [End] | **Team:** [X] engineers
**Sprint Goal:** [One clear sentence about what success looks like]

### Capacity
| Person | Available Days | Allocation | Notes |
|--------|---------------|------------|-------|
| [Name] | [X] of [Y] | [X] points/hours | [PTO, on-call, etc.] |
| **Total** | **[X]** | **[X] points** | |

### Sprint Backlog
| Priority | Item | Estimate | Owner | Dependencies |
|----------|------|----------|-------|--------------|
| P0 | [Must ship] | [X] pts | [Person] | [None / Blocked by X] |
| P1 | [Should ship] | [X] pts | [Person] | [None] |
| P2 | [Stretch] | [X] pts | [Person] | [None] |

### Planned Capacity: [X] points | Sprint Load: [X] points ([X]% of capacity)

### Risks
| Risk | Impact | Mitigation |
|------|--------|------------|
| [Risk] | [What happens] | [What to do] |

### Definition of Done
- [ ] Code reviewed and merged
- [ ] Tests passing
- [ ] Documentation updated (if applicable)
- [ ] Product sign-off

### Key Dates
| Date | Event |
|------|-------|
| [Date] | Sprint start |
| [Date] | Mid-sprint check-in |
| [Date] | Sprint end / Demo |
| [Date] | Retro |
```

## Tips

1. **Leave buffer** — Plan to 70-80% capacity. You will get interrupts.
2. **One clear sprint goal** — If you can't state it in one sentence, the sprint is unfocused.
3. **Identify stretch items** — Know what to cut if things take longer than expected.
4. **Carry over honestly** — If something didn't ship, understand why before re-committing.
