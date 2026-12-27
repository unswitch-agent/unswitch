// Voice control of Unswitch's own screens: what is understood on this computer, and the assistant's tool. What happens on the pages is in voice-screen-ui.test.mjs.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { START_THEMES } from "../shared/types/settings.ts";
import { readScreenReply, readScreenStep } from "../shared/screen.ts";
import { isCalled, matching } from "../src/features/screen/match.ts";
import { ownWords } from "../src/features/screen/ownWords.ts";
import { dictated, pressed, understand } from "../src/features/voice/spoken.ts";

const steps = (text: string, around = {}) => { const spoken = understand(text, around); return typeof spoken === "object" ? spoken.steps : spoken; };

describe("short wishes", () => {
  const cases: [string, unknown][] = [
    ["Show me my inbox.", [{ do: "go", page: "inbox" }]], ["Open the calendar", [{ do: "go", page: "calendar" }]], ["Can you go to settings, please?", undefined],
    ["Can you go to settings please", [{ do: "go", page: "settings" }]], ["Take me to the start page", [{ do: "go", page: "start" }]], ["Go back to our chat", [{ do: "go", page: "chat" }]],
    ["Next tab", [{ do: "tab", by: 1 }]], ["Previous message", [{ do: "step", by: -1 }]], ["Next week", [{ do: "step", by: 1 }]],
    ["Open the second one", [{ do: "open", at: 2 }]], ["The last email", [{ do: "open", at: -1 }]], ["Open the message from Ana", [{ do: "open", what: "the message from ana" }]],
    ["Hit reply", [{ do: "write", draft: "reply" }]], ["Reply all", [{ do: "write", draft: "reply_all" }]], ["Forward this to Ana", [{ do: "write", draft: "forward", to: "ana" }]],
    ["Write an email to Ana", [{ do: "write", draft: "mail", to: "ana" }]], ["New event", [{ do: "write", draft: "event" }]],
    ["Archive it", [{ do: "act", act: "archive" }]], ["Delete this", [{ do: "act", act: "delete" }]], ["Mark as unread", [{ do: "act", act: "unread" }]], ["Undo", [{ do: "act", act: "undo" }]],
    ["Scroll down", [{ do: "scroll", to: "down" }]], ["Close this", [{ do: "act", act: "close" }]], ["Go back", [{ do: "act", act: "back" }]],
    ["Dark mode", [{ do: "look", mode: "dark" }]], ["Switch to light mode", [{ do: "look", mode: "light" }]], ["Show the month", [{ do: "calendar", view: "month" }]],
    ["End voice mode", "end"], ["Start dictating", "dictate"],
    ["Abrir a caixa de entrada", [{ do: "go", page: "inbox" }]], ["Próxima aba", [{ do: "tab", by: 1 }]], ["Responder a todos", [{ do: "write", draft: "reply_all" }]], ["Modo escuro, por favor", [{ do: "look", mode: "dark" }]], ["Abra a segunda mensagem", [{ do: "open", at: 2 }]],
    ["Отвори календара", [{ do: "go", page: "calendar" }]], ["Следващия раздел", [{ do: "tab", by: 1 }]], ["Отговори", [{ do: "write", draft: "reply" }]], ["Тъмен режим", [{ do: "look", mode: "dark" }]], ["Отвори първото писмо", [{ do: "open", at: 1 }]],
  ];
  for (const [text, wanted] of cases) it(text, () => assert.deepEqual(steps(text), wanted));
  it("knows every theme by name", () => { for (const theme of START_THEMES) assert.deepEqual(steps(`Use the ${theme} theme`), [{ do: "look", theme }]); });
  it("leaves everything else to the assistant", () => {
    for (const text of ["What does my calendar look like tomorrow?", "Send Ana the report I wrote yesterday", "Reply that I will be there at five", "Delete everything from the shop", "Move lunch to three", "I need to go back to the shop", "What's next", "Is dark mode better for my eyes", "today", "flat"]) assert.equal(understand(text), undefined, text);
  });
  it("reads “today” as a day only on the calendar", () => {
    const [day] = steps("today", { onCalendar: true }) as [{ do: string; day: string }];
    assert.equal(day.do, "calendar");
    assert.match(day.day, /^\d{4}-\d{2}-\d{2}$/);
  });
  it("leaves the answer to a question to the assistant", () => {
    for (const text of ["The first one", "Delete it", "Next", "Reply", "Tasks", "Open the second one"]) assert.equal(understand(text, { asked: true }), undefined, text);
    assert.deepEqual(steps("Go to my inbox", { asked: true }), [{ do: "go", page: "inbox" }]);
  });
  it("uses this app's own names for pages", () => assert.deepEqual(steps("open Correo", { names: { inbox: "Correo" } }), [{ do: "go", page: "inbox" }]));
});

describe("dictation", () => {
  it("writes down all but a few words that stand alone", () => {
    for (const [text, wanted] of [
      ["Send.", { do: "send" }], ["Scratch that.", { do: "scratch" }], ["New paragraph", { do: "paragraph" }], ["That's all.", { do: "stop" }], ["Нов ред", { do: "line" }], ["Enviar", { do: "send" }],
      ["Subject: Lunch on Friday.", { do: "subject", words: "Lunch on Friday" }], ["Subject to approval, we can start.", { do: "write", words: "Subject to approval, we can start." }],
      ["Send my regards to Ana.", { do: "write", words: "Send my regards to Ana." }], ["Open the door for them.", { do: "write", words: "Open the door for them." }],
    ] as const) assert.deepEqual(dictated(text), wanted, text);
  });
});

describe("finding things by what they are called", () => {
  const item = (...words: string[]) => ({ words, open: () => undefined });
  const mail = [item("Ana Kaneva", "Garden room"), item("Shop", "Your order"), item("Ana Petrova", "Invoice for May")];
  const found = (what: string, sure = false) => matching(what, mail, sure).map(({ words }) => words[1]);
  it("takes the best, and keeps those that are equally good apart", () => {
    assert.deepEqual(found("the email from the shop"), ["Your order"]);
    assert.deepEqual(found("the invoice from Ana"), ["Invoice for May"]);
    assert.deepEqual(found("Ana"), ["Garden room", "Invoice for May"]);
    assert.deepEqual(found("my bank"), []);
  });
});

describe("steps and answers", () => {
  it("takes only what is on the list", () => {
    assert.deepEqual(readScreenStep({ do: "go", page: "inbox" }), { do: "go", page: "inbox" });
    assert.deepEqual(readScreenStep({ do: "write", draft: "event", repeat: "weekday" }), { do: "write", draft: "event", repeat: "weekday" });
    for (const wrong of [{ do: "write", draft: "event", repeat: "FREQ=DAILY" }, { do: "click", what: "Allow" }, { do: "act", act: "approve" }, { do: "go", page: "/api/settings" }, { do: "open" }, { do: "move", what: "Lunch", start: "soon" }, { do: "look", theme: "glass" }, null])
      assert.equal(typeof readScreenStep(wrong), "string", JSON.stringify(wrong));
  });
  it("takes nothing but fixed words from the window", () => {
    assert.deepEqual(readScreenReply({ answer: "done", done: 1, page: "inbox", subject: "Private words" }), { answer: "done", done: 1, page: "inbox" });
    for (const wrong of [{ answer: "Private words", done: 1 }, { answer: "done", done: 99 }, { answer: "done" }]) assert.equal(readScreenReply(wrong), undefined, JSON.stringify(wrong));
  });
});

describe("buttons by their names", () => {
  it("understands which one is meant, and which way", () => {
    const cases: [string, ReturnType<typeof pressed>][] = [
      ["Filter unread emails", { what: "unread emails", on: true, exact: false }],
      ["Show me only the unread ones, please.", { what: "the unread ones", on: true, exact: false }],
      ["Can you click on New message?", undefined],
      ["Click on New message", { what: "new message", exact: false }],
      ["Turn off unread", { what: "unread", on: false, exact: false }],
      ["Mostrar apenas não lidas", { what: "nao lidas", on: true, exact: false }],
      ["Desligar não lidas", { what: "nao lidas", on: false, exact: false }],
      ["Покажи само непрочетените", { what: "непрочетените", on: true, exact: false }],
      ["Unread", { what: "unread", exact: true }],
      ["I was thinking about whether we could move the dinner", undefined],
    ];
    for (const [text, wish] of cases) assert.deepEqual(pressed(text), wish, text);
  });

  it("takes only the app's own texts for names", () => {
    const own = ownWords([{ "a.unread": "Unread", "a.choose": "Choose {name}", "a.count": { one: "{count} file", other: "{count} files" }, "a.title": "{name}: {title}", "b.unread": "Unread" }]);
    assert.deepEqual(own("Unread"), { text: "Unread", keys: ["a.unread", "b.unread"] });
    assert.deepEqual(own(" Unread 3 "), { text: "Unread", keys: ["a.unread", "b.unread"] });
    assert.deepEqual(own("Choose Ana, Garden room"), { text: "Choose …", keys: ["a.choose"] }, "what it is about is left out");
    for (const text of ["Garden room", "Ana: Garden room", "Unread by Ana", ""]) assert.equal(own(text), undefined, text);
  });

  it("asks for the whole name where a slip would matter", () => {
    for (const [said, name] of [["archive", "Archive"], ["the archive button", "Archive"], ["pay the invoice", "Pay the invoice"]] as const) assert.ok(isCalled(said, [name]), said);
    for (const [said, name] of [["archive it all", "Archive"], ["pay", "Pay the invoice"], ["", "Archive"]] as const) assert.ok(!isCalled(said, [name]), said);
  });
});
