---
id: weekly-review
name: Weekly review
description: Summarizes the week across mail, calendar and notes, and drafts next week's priorities.
category: productivity
tags:
  - planning
  - weekly
  - review
  - priorities
  - calendar
version: 0.10.0
publisher: unswitch
requires:
  - email
  - calendar
about: A short look back and a look ahead, the kind you would write on a Friday afternoon. It reads the week from your calendar and email and turns it into what got done, what is still open and what next week should start with.
does:
  - Reads this week's calendar and the email threads you were active in.
  - Lists what was finished, what is still open and what slipped.
  - Looks at next week's calendar and points out clashes and days with no free time.
  - Suggests three to five priorities for next week, for you to edit.
examples:
  - Do my weekly review
  - What did I get done this week, and what is still open?
  - Plan next week from this week's loose ends
---
Weekly review. When the user asks for a weekly review: read this week's calendar events and the email threads they took part in, then write three short sections: Done this week, Still open, Coming next week. Under Coming next week, point out double bookings and days without free time. End with three to five suggested priorities for next week, phrased as things the user would do, and ask which to keep. Base every item on something you actually read. When Visuals is enabled and quantitative week-over-week metrics or milestone counts are part of the review, you may load `visuals` and pair your summary with a `ChangeSummary` or `ProgressTracker` card. For Still open, read their to-do note as well when Notes is available. To add or change tasks there, load `task-management` first: it has the format their Tasks page reads.
