// What the assistant reads before it writes an app.
import { compileTilePrompt } from "@unswitch/cards/tiles";

const EXAMPLE = `type Data = { next: number; habits: { id: string; name: string; days: string[] }[] };

export default {
  data: { next: 1, habits: [] } as Data,

  tile: (data: Data, { today }) => ({
    type: "list",
    items: data.habits.map(h => ({ id: h.id, title: h.name, done: h.days.includes(today) })),
  }),

  screen: (data: Data, { today }) => [
    ...(data.habits.length ? [] : [{ type: "text", look: "muted", text: "Add your first habit below." }]),
    { type: "show", check: "tick", content: { type: "list", items: data.habits.map(h => ({ id: h.id, title: h.name, detail: h.days.length + " days", done: h.days.includes(today) })) } },
    ...(data.habits.length ? [{ type: "form", do: "remove", submit: "Remove", fields: [{ name: "id", label: "Remove a habit", kind: "choice", options: data.habits.map(h => ({ value: h.id, label: h.name })) }] }] : []),
    { type: "form", do: "add", submit: "Add", fields: [{ name: "name", label: "New habit", kind: "text", required: true }] },
  ],

  on: {
    tick(data: Data, { id, done }, { today }) {
      const habit = data.habits.find(h => h.id === id);
      if (habit) habit.days = done ? [...new Set([...habit.days, today])] : habit.days.filter(d => d !== today);
    },
    add(data: Data, { name }) { data.habits.push({ id: "h" + data.next++, name, days: [] }); },
    remove(data: Data, { id }) { data.habits = data.habits.filter(h => h.id !== id); },
  },
};`;

export const GUIDE = `How an app is written: one TypeScript file with \`export default { data, tile, screen, on }\`. No imports, no HTML, no JSX, no enums.
- data: a plain object that the app starts with. It is the only thing that is kept between two presses, as JSON, so use strings, numbers, booleans, lists and objects, and no Date, Map or Set. Lists start empty: no made-up entries, unless the person asks for an example.
- tile(data, { now, today, day, language }): what the tile on Start shows, as one content object of the types below.
- screen(data, { now, today, day, language }): the app's page, as a list of parts.
- on: the actions. Each one is (data, input, { now, today, day, language }) and changes \`data\` directly. Input comes from a part, so check it.
\`now\` is a Date in the person's time zone, \`today\` is its day as text, such as 2026-12-24, and \`day(date)\` gives the same text for any Date. Keep and compare days as that text. Make a Date from it with new Date(text + "T12:00").
The toLocale functions and Intl know English only here. For another language, write month names, weekday names and amounts yourself. Every function must finish at once: no timers, no waiting, no network. The page is drawn again after each press, and not in between, so a clock or an animation can't be made.

Parts of a page:
- { type: "text", text, look?: "title" | "muted" | "good" | "warning" }. Plain words, no Markdown.
- { type: "show", content, check?, pick? }. Draws any content below. \`check\` names the action for ticking a row of a list or of tasks, with input { id, done }. \`pick\` names the action for choosing a row of tasks, a calendar or an inbox, with input { id }. Give rows a stable id, counted up from a number in \`data\` as in the example, never random, so that \`try\` in app_save can name them.
- { type: "table", columns: [text], rows: [[text or number]] }. Up to 12 columns, and the first should name the row.
- { type: "button", label, do, input?, look?: "main" | "danger", ask? }. \`do\` names the action. \`ask\` is a question asked first, for anything that deletes.
- { type: "form", do, submit, fields, input? }. Fields: { name, label, kind: "text" | "long" | "number" | "date" | "time" | "choice" | "switch" | "slider", value?, options?, min?, max?, step?, required? }. The action gets { [name]: value }: a number for number and slider, a boolean for switch, text for the others, and "" or null when it was left empty. \`value\` is what the field starts with. Dates are 2026-12-24 and times 09:30.
- { type: "row", parts }: side by side. { type: "section", title, parts }. { type: "tabs", tabs: [{ label, parts }] }.
Unswitch draws all of it in the person's theme, so there are no colors, sizes, fonts, pictures or links. A game can be made from rows of buttons.

Content for a tile or a \`show\` part:
${compileTilePrompt(["list", "tasks", "calendar", "chart", "number", "stats", "progress", "note"])}

Write the app's words in the person's language. Say what to do when there is nothing yet. Open on the present day or month, and let them look back at earlier ones. Let them correct or remove every entry they add. When an action can't use what was entered, keep the reason in \`data\` and show it, never ignore it silently. When you change an app, its data stays: fill in what older data doesn't have, inside the functions, for example \`data.goals ??= []\`.

Example:
${EXAMPLE}`;
