---
id: internal-comms
name: Internal communications
description: Draft clear internal updates—3P reports, company newsletters, FAQ answers, status updates, leadership notes, and incident comms.
category: productivity
tags:
  - comms
  - internal-comms
  - 3p
  - newsletter
  - faq
  - announcement
  - status
  - leadership
version: 1.0.0
publisher: unswitch
license: Apache-2.0
attribution: Adapted from Anthropic Skills (Apache 2.0)
defaultEnabled: true
requires: []
about: Formats internal company communications cleanly using proven templates for 3P (Progress, Plans, Problems) updates, newsletters, employee FAQs, leadership announcements, and incident updates.
does:
  - Identifies the communication type and target audience before drafting.
  - Loads the matching format guide (3P updates, company newsletter, FAQ answers, or general comms).
  - Pulls factual updates from connected email, calendar, Slack, Drive, or notes—or formats notes you paste directly.
  - Keeps updates concise, factual, scannable, and ready to review before sharing.
examples:
  - Write a 3P update for the Platform team covering this past week
  - Draft our monthly company newsletter from these highlights
  - Turn these policy changes into clear employee FAQ answers
---
# Internal Communications

Use this skill for internal company communications:
- **3P updates** (Progress, Plans, Problems)
- **Company newsletters**
- **FAQ responses**
- **Status & project updates**
- **Leadership announcements**
- **Incident communications**

## Workflow

1. **Identify the communication type** from the user's request.
2. **Load the matching reference guide** via `load_skill` (`id: "internal-comms"`):
   - `3p-updates.md` — Weekly Progress, Plans, Problems updates
   - `company-newsletter.md` — Company-wide weekly or monthly newsletter
   - `faq-answers.md` — Recurring employee questions and clear answers
   - `general-comms.md` — Leadership updates, incident notes, or custom internal comms
3. **Gather real facts**: pull context from enabled connections (Slack, Email, Calendar, Google Drive / OneDrive, Notion, or Notes) when relevant, or work directly from bullet points and notes the user provides. Never invent metrics, links, or dates.
4. **Follow the format strictly** and offer to create a downloadable document (`create_document`) or draft message for review (never send without the user's approval).
