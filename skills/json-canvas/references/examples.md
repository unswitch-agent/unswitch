# JSON Canvas Safe Examples

All examples below follow JSON Canvas 1.0 and Unswitch's host canvas safety rules (only `text`, `file`, and `group` nodes; no `link` nodes or `url` properties).

## 1. Mind Map (`.canvas`)

```json
{
  "nodes": [
    {
      "id": "1a2b3c4d5e6f7001",
      "type": "text",
      "x": 0,
      "y": 0,
      "width": 280,
      "height": 110,
      "color": "6",
      "text": "# Product Strategy"
    },
    {
      "id": "1a2b3c4d5e6f7002",
      "type": "text",
      "x": -360,
      "y": -140,
      "width": 260,
      "height": 120,
      "color": "4",
      "text": "## Customers\n- Mid-market teams\n- Self-serve onboarding"
    },
    {
      "id": "1a2b3c4d5e6f7003",
      "type": "text",
      "x": 380,
      "y": -140,
      "width": 260,
      "height": 120,
      "color": "5",
      "text": "## Roadmap\n- Offline sync\n- Team templates"
    },
    {
      "id": "1a2b3c4d5e6f7004",
      "type": "text",
      "x": 380,
      "y": 140,
      "width": 260,
      "height": 120,
      "color": "2",
      "text": "## References\n- [Design Spec](https://example.com/spec)"
    }
  ],
  "edges": [
    {
      "id": "e100000000000001",
      "fromNode": "1a2b3c4d5e6f7001",
      "fromSide": "left",
      "toNode": "1a2b3c4d5e6f7002",
      "toSide": "right",
      "toEnd": "arrow"
    },
    {
      "id": "e100000000000002",
      "fromNode": "1a2b3c4d5e6f7001",
      "fromSide": "right",
      "toNode": "1a2b3c4d5e6f7003",
      "toSide": "left",
      "toEnd": "arrow"
    },
    {
      "id": "e100000000000003",
      "fromNode": "1a2b3c4d5e6f7001",
      "fromSide": "right",
      "toNode": "1a2b3c4d5e6f7004",
      "toSide": "left",
      "toEnd": "arrow"
    }
  ]
}
```

## 2. Project Board with Groups & Local Note Links (`.canvas`)

```json
{
  "nodes": [
    {
      "id": "2a00000000000001",
      "type": "group",
      "x": 0,
      "y": 0,
      "width": 360,
      "height": 420,
      "color": "3",
      "label": "To Do"
    },
    {
      "id": "2a00000000000002",
      "type": "text",
      "x": 30,
      "y": 50,
      "width": 300,
      "height": 130,
      "text": "### Finalize pricing tiers\n- Owner: Alex\n- Due: Friday"
    },
    {
      "id": "2a00000000000003",
      "type": "file",
      "x": 30,
      "y": 210,
      "width": 300,
      "height": 170,
      "file": "Projects/Launch-Checklist.md"
    },
    {
      "id": "2a00000000000004",
      "type": "group",
      "x": 420,
      "y": 0,
      "width": 360,
      "height": 420,
      "color": "4",
      "label": "Done"
    },
    {
      "id": "2a00000000000005",
      "type": "text",
      "x": 450,
      "y": 50,
      "width": 300,
      "height": 130,
      "text": "### Customer interviews\nCompleted 12 calls and summarized findings."
    }
  ],
  "edges": [
    {
      "id": "e200000000000001",
      "fromNode": "2a00000000000005",
      "fromSide": "left",
      "toNode": "2a00000000000002",
      "toSide": "right",
      "toEnd": "arrow",
      "label": "informs"
    }
  ]
}
```
