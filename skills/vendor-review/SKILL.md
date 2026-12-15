---
id: vendor-review
name: "Vendor evaluation"
description: "Evaluate new vendors or renewals using structured total-cost analysis, weighted scoring, risk checks, and clear recommendations."
category: operations
tags:
  - operations
  - vendor
  - procurement
  - rfp
  - tco
  - renewal
  - comparison
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Structures objective vendor comparisons and renewal reviews—total cost of ownership, capability fit, security/compliance posture, switching cost, and final recommendation."
does:
  - "Builds a weighted evaluation scorecard across features, reliability, support, and security."
  - "Compares 1-year and 3-year Total Cost of Ownership (licenses, implementation, overages)."
  - "Assesses lock-in, migration effort, and operational/compliance risks."
  - "Delivers a clear buy/renew/replace recommendation plus an Excel comparison sheet if desired."
examples:
  - "Compare these three payroll vendors on 3-year TCO, features, and implementation risk"
  - "Should we renew Vendor X at a 15% price hike or switch? Build a decision matrix"
  - "Create a weighted vendor scorecard spreadsheet from these RFP responses"
---
# Vendor evaluation
Evaluate a vendor with structured analysis covering cost, risk, performance, and fit. When Visuals is enabled and comparing 2–4 concrete vendor options, load `visuals` to present the top pick and alternatives in a `RecommendationCard` (and source-backed compliance checks in a `CitedAnswer`).

## What I Need From You

- **Vendor name**: Who are you evaluating?
- **Context**: New vendor evaluation, renewal decision, or comparison?
- **Details**: Contract terms, pricing, proposal document, or current performance data

## Evaluation Framework

### Cost Analysis (Total Cost of Ownership)
- Total cost of ownership (not just license fees)
- Implementation and migration costs
- Training and onboarding costs
- Ongoing support and maintenance
- Exit costs (data migration, contract termination)

### Risk Assessment
- Vendor financial stability
- Security and compliance posture
- Concentration risk (single vendor dependency)
- Contract lock-in and exit terms
- Business continuity and disaster recovery

### Performance Metrics
- SLA compliance
- Support response times
- Uptime and reliability
- Feature delivery cadence
- Customer satisfaction

### Comparison Matrix
When comparing vendors, produce a side-by-side matrix covering: pricing, features, integrations, security, support, contract terms, and references.

## Output

```markdown
## Vendor Review: [Vendor Name]
**Date:** [Date] | **Type:** [New / Renewal / Comparison]

### Summary
[2-3 sentence recommendation]

### Cost Analysis
| Component | Annual Cost | Notes |
|-----------|-------------|-------|
| License/subscription | $[X] | [Per seat, flat, usage-based] |
| Implementation | $[X] | [One-time] |
| Support/maintenance | $[X] | [Included or add-on] |
| **Total Year 1** | **$[X]** | |
| **Total 3-Year** | **$[X]** | |

### Risk Assessment
| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| [Risk] | High/Med/Low | High/Med/Low | [Mitigation] |

### Strengths
- [Strength 1]
- [Strength 2]

### Concerns
- [Concern 1]
- [Concern 2]

### Recommendation
[Proceed / Negotiate / Pass] — [Reasoning]

### Negotiation Points
- [Leverage point 1]
- [Leverage point 2]
```

## If Connectors Available

If your Notes or knowledge base is connected:
- Search for existing vendor evaluations, contracts, and performance reviews
- Pull procurement policies and approval thresholds

If your procurement or contract files is connected:
- Pull current contract terms, spend history, and renewal dates
- Compare pricing against existing vendor agreements

## Tips

1. **Upload the proposal** — I can extract pricing, terms, and SLAs from vendor documents.
2. **Compare vendors** — "Compare Vendor A vs Vendor B" gets you a side-by-side analysis.
3. **Include current spend** — For renewals, knowing what you pay now helps evaluate price changes.
