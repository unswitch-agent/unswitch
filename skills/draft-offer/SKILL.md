---
id: draft-offer
name: "Offer letter drafting"
description: "Draft clear, welcoming employment offer letters and total-compensation summaries with explicit placeholders for legal review."
category: hr
tags:
  - hr
  - offer
  - offer-letter
  - hiring
  - recruiting
  - compensation
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Assembles clean candidate offer letters covering role, start date, base/bonus/equity, benefits, and standard contingencies—flagging terms that need HR or legal verification."
does:
  - "Gathers essential offer terms (title, manager, start date, location, compensation, vesting)."
  - "Drafts a warm, clear offer letter alongside an easy-to-read total-comp summary."
  - "Marks jurisdiction-specific legal clauses clearly for counsel or HR verification."
  - "Outputs a downloadable Word or PDF letter via create_document."
examples:
  - "Draft an offer letter for Jordan Lee as Senior Frontend Engineer starting May 4"
  - "Create a total-compensation summary sheet to accompany this candidate's offer"
  - "Turn these approved hiring terms into a downloadable Word offer template"
---
# Offer letter drafting
Draft a complete offer letter for a new hire.

## What I Need From You

- **Role and title**: What position?
- **Level**: Junior, Mid, Senior, Staff, etc.
- **Location**: Where will they be based? (affects comp and benefits)
- **Compensation**: Base salary, equity, signing bonus (if applicable)
- **Start date**: When should they start?
- **Hiring manager**: Who will they report to?

If you don't have all details, I'll help you think through them.

## Output

```markdown
## Offer Letter Draft: [Role] — [Level]

### Compensation Package
| Component | Details |
|-----------|---------|
| **Base Salary** | $[X]/year |
| **Equity** | [X shares/units], [vesting schedule] |
| **Signing Bonus** | $[X] (if applicable) |
| **Target Bonus** | [X]% of base (if applicable) |
| **Total First-Year Comp** | $[X] |

### Terms
- **Start Date**: [Date]
- **Reports To**: [Manager]
- **Location**: [Office / Remote / Hybrid]
- **Employment Type**: [Full-time, Exempt]

### Benefits Summary
[Key benefits highlights relevant to the candidate]

### Offer Letter Text

Dear [Candidate Name],

We are pleased to offer you the position of [Title] at [Company]...

[Complete offer letter text]

### Notes for Hiring Manager
- [Negotiation guidance if needed]
- [Comp band context]
- [Any flags or considerations]
```

## If Connectors Available

If your HRIS or uploaded roster is connected:
- Pull comp band data for the level/role
- Verify headcount approval
- Auto-populate benefits details

If your ATS or candidate notes is connected:
- Pull candidate details from the application
- Update offer status in the pipeline

## Tips

1. **Include total comp** — Candidates compare total compensation, not just base.
2. **Be specific about equity** — Share count, current valuation method, vesting schedule.
3. **Personalize** — Reference something from the interview process to make it warm.
