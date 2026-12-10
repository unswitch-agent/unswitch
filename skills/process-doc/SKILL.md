---
id: process-doc
name: "Process docs & SOPs"
description: "Document business processes into clear SOPs, step-by-step workflows, RACI ownership matrices, and bottleneck improvements."
category: operations
tags:
  - operations
  - sop
  - process
  - raci
  - workflow
  - documentation
  - optimization
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: "Adapted from Anthropic Knowledge Work Plugins (Apache 2.0)"
defaultEnabled: true
requires: []
about: "Turns tribal knowledge or messy notes into repeatable Standard Operating Procedures (SOPs) with clear roles, decision points, handoffs, and streamlining suggestions."
does:
  - "Documents end-to-end steps with triggers, inputs, outputs, exceptions, and SLAs."
  - "Builds a clear RACI matrix (Responsible, Accountable, Consulted, Informed) to remove ambiguity."
  - "Highlights redundant handoffs, approval bottlenecks, and simplification opportunities."
  - "Outputs clean SOP documents ready for Notes, Notion, or downloadable Word/PDF."
examples:
  - "Turn these rough notes into a clear customer-refund SOP with a RACI table"
  - "Document our quarterly vendor onboarding workflow and highlight bottlenecks"
  - "Write a standard operating procedure for publishing monthly product releases"
---
# Process docs & SOPs
Document a business process as a complete standard operating procedure (SOP).

## How It Works

Walk me through the process — describe it, paste existing docs, or just tell me the name and I'll ask the right questions. I'll produce a complete SOP.

## Output

```markdown
## Process Document: [Process Name]
**Owner:** [Person/Team] | **Last Updated:** [Date] | **Review Cadence:** [Quarterly/Annually]

### Purpose
[Why this process exists and what it accomplishes]

### Scope
[What's included and excluded]

### RACI Matrix
| Step | Responsible | Accountable | Consulted | Informed |
|------|------------|-------------|-----------|----------|
| [Step] | [Who does it] | [Who owns it] | [Who to ask] | [Who to tell] |

### Process Flow
[ASCII flowchart or step-by-step description]

### Detailed Steps

#### Step 1: [Name]
- **Who**: [Role]
- **When**: [Trigger or timing]
- **How**: [Detailed instructions]
- **Output**: [What this step produces]

#### Step 2: [Name]
[Same format]

### Exceptions and Edge Cases
| Scenario | What to Do |
|----------|-----------|
| [Exception] | [How to handle it] |

### Metrics
| Metric | Target | How to Measure |
|--------|--------|----------------|
| [Metric] | [Target] | [Method] |

### Related Documents
- [Link to related process or policy]
```

## If Connectors Available

If your Notes or knowledge base is connected:
- Search for existing process documentation to update rather than duplicate
- Publish the completed SOP to your wiki

If your project tracker is connected:
- Link the process to related projects and workflows
- Create tasks for process improvement action items

## Tips

1. **Start messy** — You don't need a perfect description. Tell me how it works today and I'll structure it.
2. **Include the exceptions** — "Usually we do X, but sometimes Y" is the most valuable part to document.
3. **Name the people** — Even if roles change, knowing who does what today helps get the process right.
