---
id: risk-assessment
name: "Operational risk register"
description: "Identify, score, and track operational risks with likelihood/impact ratings, owners, early-warning indicators, and mitigation plans."
category: operations
tags:
  - operations
  - risk
  - risk-register
  - mitigation
  - continuity
  - planning
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Builds and maintains practical risk registers for launches, migrations, supply chains, or business operations—focusing on concrete mitigations and contingency triggers."
does:
  - "Surfaces technical, operational, vendor, people, and schedule risks systematically."
  - "Scores each risk by likelihood and impact to prioritize the top exposures."
  - "Defines preventive mitigations, contingency plans, trigger signals, and owners."
  - "Exports a clean risk register table or Excel tracker."
examples:
  - "Build an operational risk register for our upcoming warehouse move"
  - "What could go wrong during next week's billing system cutover? Score and mitigate each risk"
  - "Turn these project concerns into a prioritized risk table with owners and triggers"
---
# Risk Assessment

Systematically identify, assess, and plan mitigations for operational risks.

## Risk Assessment Matrix

| | Low Impact | Medium Impact | High Impact |
|---|-----------|---------------|-------------|
| **High Likelihood** | Medium | High | Critical |
| **Medium Likelihood** | Low | Medium | High |
| **Low Likelihood** | Low | Low | Medium |

## Risk Categories

- **Operational**: Process failures, staffing gaps, system outages
- **Financial**: Budget overruns, vendor cost increases, revenue impact
- **Compliance**: Regulatory violations, audit findings, policy breaches
- **Strategic**: Market changes, competitive threats, technology shifts
- **Reputational**: Customer impact, public perception, partner relationships
- **Security**: Data breaches, access control failures, third-party vulnerabilities

## Risk Register Format

For each risk, document:
- **Description**: What could happen
- **Likelihood**: High / Medium / Low
- **Impact**: High / Medium / Low
- **Risk Level**: Critical / High / Medium / Low
- **Mitigation**: What we're doing to reduce likelihood or impact
- **Owner**: Who is responsible for managing this risk
- **Status**: Open / Mitigated / Accepted / Closed

## Output

Produce a prioritized risk register with specific, actionable mitigations. Focus on risks that are controllable and material.
