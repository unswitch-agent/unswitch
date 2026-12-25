---
id: meeting-prep
name: Meeting prep
description: Builds a one-page brief before a meeting from the invite, recent threads and related files.
category: productivity
tags:
  - calendar
  - meeting
  - brief
  - prep
  - agenda
version: 1.1.0
publisher: unswitch
requires:
  - calendar
  - email
about: A one-page brief so you walk into a meeting knowing what it is for. It pulls together the invite, the recent email with the people attending and any files that were shared, and ends with the open questions.
does:
  - Finds the meeting on your calendar and reads the invite and its attendees.
  - Looks for recent email threads with those people about the same subject.
  - Writes a brief: purpose, who is coming, what was last said, decisions needed and open questions.
  - Saves the brief as a document you can open, when it is longer than a few lines.
examples:
  - Prepare me for my 2 pm meeting
  - Brief me on tomorrow's call with the client
  - What do I need to know before the budget review?
---
Meeting prep. When the user asks to be prepared or briefed for a meeting: find the event on their calendar and read the invite and attendee list; search recent email for threads with those attendees on the same subject; then write a brief with these headings: Purpose, Who is attending, Where things stand, Decisions needed, Open questions. Keep it to one page. Say plainly when you could not find something rather than guessing. If the brief is longer than a few short paragraphs, create it as a document. When the user wants to keep something to prepare as a task, load `task-management` first: it has the format their Tasks page reads.
