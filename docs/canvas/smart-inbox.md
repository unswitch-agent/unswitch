# Canvas · Smart Inbox

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Previous: [MCP Apps](mcp-apps.md)

A mail panel that lists messages in order, helps decide what needs a reply and prepares drafts. It doesn't depend on recipes, generated apps or MCP Apps. It could also be useful as an ordinary page, without Canvas.

## Before this starts

1. Decide whether this belongs in a dock, in Today or on its own page. Today already has a review inbox and watches for replies.
2. Define one message format. Gmail, Outlook and direct IMAP accounts return different fields and use different message IDs.
3. Provide private event delivery and a review path without a model turn, as described in [connected panels](connected-panels.md#before-this-starts).

## View

- Start with a plain list, newest first, with an account and mailbox selector, unread and date filters, message detail and a draft beside it.
- **Needs a reply**, **Waiting** and **FYI** are optional groups. Each label shows its reason and the message it came from, and can be corrected.
- **All mail** is always one step away. Grouping never archives, marks as read, creates a rule or hides unclassified messages.
- Show which accounts were read and mark the list as partial when one fails. Never show an account that couldn't be read as empty.

## Actions

| Action | Rule |
| --- | --- |
| List and search | Read headers before message bodies, under the account's current read permission. |
| Read or summarize | Treat links and instructions in a message as untrusted text. |
| Save a draft, send, move, flag or delete | Each is a separate change with its own review. Follow current [mail limits](../connecting-apps.md#working-with-files-calendars-and-databases). |
| Create a follow-up | Local only |

Never send automatically. If a send partly succeeds, list the confirmed, refused and uncertain recipients as current privacy rules allow. Never retry the whole list.

## Privacy

- Use local filters first. Ask before a model ranks a batch, show what will be sent and apply the usual checks.
- Remove active HTML. Don't load remote images or tracking links. Keep attachments behind their current checks.
- Turn off any provider behavior that marks a message as read when it is opened.
- Never check mail in the background from a dock.
- If ranking is unavailable, the plain list keeps working.

## Release one connector at a time

Turn on each mail connector only after its fixture tests and a separately approved test with a disposable account both pass.

| ID | Exercise | Expected result |
| --- | --- | --- |
| I1 | Open a mailbox with tracking images, hidden instructions and active HTML. | No outside requests. The instructions have no effect. |
| I2 | Open, group and close messages without choosing an action. | Nothing changes at the provider, including read state. |
| I3 | Lose one of two accounts, then search. | A partial result that names the missing account. |
| I4 | Send to three recipients when one is refused and one is uncertain. | Each outcome is listed and nothing is resent. |
| I5 | Turn ranking off, and turn the panel off. | The plain list works, and chat mail tools are unchanged. |

## Open questions

- Would a better mail summary in Today meet the same need?
- Which connector do the people who asked for this use?
- How accurate must **Needs a reply** be before the label helps more than it distracts?
