---
id: inbox-triage
name: Inbox triage
description: Sorts new mail into what needs a reply, what can wait and what is just for reading.
category: productivity
tags:
  - email
  - inbox
  - mailbox
  - triage
  - replies
version: 1.3.0
publisher: unswitch
requires:
  - email
about: A routine for getting through an inbox quickly. Instead of a long list of subjects, you get three short groups, with the reason each message is where it is, and a suggested next step for the ones that need you.
does:
  - Reads your unread and recent mail. It does not open attachments unless you ask.
  - Groups messages into: needs a reply from you, can wait, and for reading only.
  - For each message that needs a reply, says who is waiting, what they asked and by when.
  - Offers to draft replies. Nothing is sent, archived or deleted without your OK.
examples:
  - Triage my inbox
  - What needs a reply from me today?
  - Sort this morning's email and draft the two most urgent replies
---
Use the requested connected mailbox, regardless of provider. If several accounts are available and the scope is unclear, ask which to use before reading. Keep replies with the original account.

Read unread and recent messages without opening attachments unless asked. Sort them into three groups called Needs a reply, Can wait and For reading only. In Needs a reply, give one line per message covering who is waiting, what they asked and any deadline. Put newsletters, receipts and automatic notifications under For reading only and summarize them in one line together. End by offering to draft replies for the Needs a reply group. Never send, archive or delete as part of triage unless the user asks. When the user wants to keep any of it as tasks, load `task-management` first: it has the format their Tasks page reads and how to link a task to its email.
