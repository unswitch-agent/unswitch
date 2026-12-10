---
id: status-report
name: "Status reporting"
description: "Generate executive project and operational status reports with RAG health indicators, KPIs, milestones, risks, and decisions needed."
category: operations
tags:
  - operations
  - status
  - report
  - rag
  - kpis
  - executive
  - milestones
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Distills project updates, calendar milestones, and team notes into a crisp Green/Amber/Red executive status report focused on progress, risks, and decisions needed."
does:
  - "Leads with overall Green / Amber / Red status and a 2-sentence executive summary."
  - "Tracks key milestones (planned vs. actual), KPI trends, and workstream health."
  - "Surfaces blockers, risks with owners/mitigations, and explicit decisions needed."
  - "Formats cleanly for email, chat, slides, or downloadable reports."
examples:
  - "Write a weekly executive status report for the ERP migration project from these notes"
  - "Summarize these three workstream updates into a single RAG status dashboard"
  - "Turn our Q2 operational metrics into a concise monthly leadership report"
---
# Status reporting
Generate a polished status report for leadership or stakeholders. See the **risk-assessment** skill for risk matrix frameworks and severity definitions.

## Output

```markdown
## Status Report: [Project/Team] — [Period]
**Author:** [Name] | **Date:** [Date]

### Executive Summary
[3-4 sentence overview — what's on track, what needs attention, key wins]

### Overall Status: 🟢 On Track / 🟡 At Risk / 🔴 Off Track

### Key Metrics
| Metric | Target | Actual | Trend | Status |
|--------|--------|--------|-------|--------|
| [KPI] | [Target] | [Actual] | [up/down/flat] | 🟢/🟡/🔴 |

### Accomplishments This Period
- [Win 1]
- [Win 2]

### In Progress
| Item | Owner | Status | ETA | Notes |
|------|-------|--------|-----|-------|
| [Item] | [Person] | [Status] | [Date] | [Context] |

### Risks and Issues
| Risk/Issue | Impact | Mitigation | Owner |
|------------|--------|------------|-------|
| [Risk] | [Impact] | [What we're doing] | [Who] |

### Decisions Needed
| Decision | Context | Deadline | Recommended Action |
|----------|---------|----------|--------------------|
| [Decision] | [Why it matters] | [When] | [What I recommend] |

### Next Period Priorities
1. [Priority 1]
2. [Priority 2]
3. [Priority 3]
```

## If Connectors Available

If your project tracker is connected:
- Pull project status, completed items, and upcoming milestones automatically
- Identify at-risk items and overdue tasks

If your team chat (e.g. Slack) is connected:
- Scan recent team discussions for decisions and blockers to include
- Offer to post the finished report to a channel

If your calendar is connected:
- Reference key meetings and decisions from the reporting period

## Tips

1. **Lead with the headline** — Busy leaders read the first 3 lines. Make them count.
2. **Be honest about risks** — Surfacing issues early builds trust. Surprises erode it.
3. **Make decisions easy** — For each decision needed, provide context and a recommendation.
