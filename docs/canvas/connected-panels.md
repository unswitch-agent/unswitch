# Canvas · Connected panels

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Next: [Markdown views](markdown-views.md)

Add Hosted Browser, charts and calendar to a dock, then let a panel follow a value in another one. This is the expected next step if the first release passes its two-week test. Browser and charts come first. Calendar follows because it needs more new groundwork.

## Before this starts

| Needed | Why |
| --- | --- |
| The first Canvas release passes its [continue rule](../canvas.md#9-when-to-stop) | These panels only matter if people come back to docks. |
| Private events for one window | The [event stream](../../server/routes/session.ts) sends ordinary events to every paired client. Live panels need delivery to one window, as Live Desktop already has. |
| A review path without a model turn, for calendar | A [`RunSession`](../../server/engine/session.ts) belongs to a chat run. Dragging an event has no run to attach its approval to. **Built for the Calendar page**, where a press permits [one exact change](../../server/broker/page-changes.ts). |
| One calendar event format | Google Calendar, Outlook, Mac Calendar and CalDAV each return their own shape. **Done** in [shared/pages.ts](../../shared/pages.ts). |

The rules in [Canvas section 7](../canvas.md#7-security-and-privacy) apply to every panel here. Each effect keeps its existing tool, permission and card. Add no general “act on any panel” tool.

## Hosted Browser

- **View.** Reuse the [browser panel](../../plugins/browser/BrowserPanel.tsx) with its origin, controller, status, blocked-resource notices, **Take control**, **Hand back**, **Pause** and **Stop**. Keep the VM frame stream and masked input. Never load a website in a frame on the Unswitch page.
- **One browser.** Keep [one disposable VM](../../server/broker/browser-authority.ts), one controlling window and one owning chat. A second browser panel stays dormant and shows **Browser in use** with a link to the active view. Never evict a session or transfer control automatically.
- **Visibility.** The person must be able to see the page while the assistant uses it. Today the browser checks whether the window is hidden or its panel is minimized. In a dock, also pause when the panel is behind a tab, covered by a review or scrolled out of view. A mounted panel is not proof that anyone is watching.
- **On return.** Check the mode and controller again and repaint before accepting input. Discard element references after any pause, navigation or mode change.
- **Private input.** Never give the assistant login fields, cookies, signed links or keystrokes from a takeover.
- **Reopening.** A saved dock holds a dormant panel with an optional public start page. It never navigates by itself. A copy starts empty.

## Charts

- **View.** Extend the [visuals catalog](../../plugins/visuals/catalog.ts) with charts that stay in a dock. Start with line, bar and donut. Always offer a table with the same numbers. Load ECharts once, only when a chart is present.
- **State.** Keep the data source, units, filters, hidden series, selected point and last refresh. Identify points by a stable source ID, never by reading pixels.
- **Actions.** Switch between compatible types, filter, highlight, open the source rows and use the existing exports. Editing a chart never edits its source.
- **Accuracy.** Show units, missing values, rounding, filters, date zone and any downsampling. Label estimated or synthetic values. If access to the source is withdrawn, clear the chart and anything derived from it.

## Calendar

- **View.** Agenda, day, week and month, with agenda first on phones. Show the account, calendar, time zone, conflicts and freshness. Mark results as partial when one account fails, and never treat a failed read as free time.
- **Changes.** In a dock, dragging an event creates a proposal, never an edit. On the Calendar page a drag is the person's own change. Send it through the connector and review that chat uses. Permission to change a title doesn't cover inviting guests.
- **Time.** Resolve relative dates and daylight-saving changes in the zone on screen. Show both zones when they differ. Ask when a time is ambiguous or when an edit could mean one occurrence or the whole series.
- **Review.** Show the account, time, audience, changed guests and notifications. Check the event version again before saving. Respect [provider limits](../connecting-apps.md#caldav-calendars).
- **Order.** Ship one provider completely before adding the next.

## Live links

The first release copies a value once. A live link keeps a panel up to date with a value in another panel.

1. Links work only between panels in the same dock and carry one typed value or table.
2. Check type, unit, project, source and destination before creating the link. Refuse cycles.
3. Show the link, its source, its last update and **Disconnect**.
4. A link may update another local panel. It may not refresh a provider, write a note, send anything, call a model or pass data into an isolated app.
5. Private data stays marked as private through every link, copy and export. A chart of private messages is still private.
6. If the source is hidden from the assistant, revoked or deleted, stop the link and clear the values that came from it.

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| P1 | Hide, cover or scroll away from a browser the assistant is using, then disconnect its owner. | It pauses at once, accepts no stale input, and **Stop** still works. |
| P2 | Request a second browser from another dock. | One VM, no takeover, a clear path to the active view. |
| P3 | Remove access to a chart's source while a link is active. | The chart and linked values clear. Other panels keep working. |
| P4 | Move an event across a daylight-saving change, edit a series, add a guest and lose one account. | Correct time and scope, guest review, no assumed free time. |
| P5 | Open a dock with a browser, two notes, a file, two charts, a calendar and a calculator. | Typing, **Stop** and voice interruption stay responsive on desktop and phone. |

## Open questions

- Which of the three did people ask for in the first release test?
- Do links need more than one value or table to be useful?
- The Calendar page can already change events. Does a dock need more than looking?
