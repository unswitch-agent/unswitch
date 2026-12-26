// Short things people say to move around, understood on this computer without asking the assistant. A sentence counts only
// when all of it is one of these. Anything else is a message to the assistant, which can use the same steps.
import type { ScreenPage, ScreenStep } from "../../../shared/screen.ts";
import { START_THEMES } from "../../../shared/types.ts";
import { plain } from "../screen/match.ts";

export type Spoken = { steps: ScreenStep[]; /** Start writing down what is said. */ dictate?: true } | "dictate" | "end";

const PAGES: Record<ScreenPage, string> = {
  start: "start|home|start page|home page|start screen|home screen|inicio|tela inicial|pagina inicial|начало|началото|начална страница",
  today: "today page|pagina hoje|страница днес",
  calendar: "calendar|calendario|agenda|календар|календара",
  tasks: "tasks|task list|to do list|to do|todo list|tarefas|lista de tarefas|задачи|задачите",
  inbox: "inbox|mail|email|emails|e mail|e mails|caixa de entrada|correio|поща|пощата|входяща поща|входящата поща|входящи|имейли|имейлите",
  projects: "projects|projetos|проекти|проектите",
  schedules: "schedules|scheduled tasks|tarefas agendadas|agendamentos|планирани задачи|планираните задачи",
  memory: "memory|memories|memoria|памет|паметта",
  files: "files|arquivos|файлове|файловете",
  notes: "notes|notas|бележки|бележките",
  canvas: "canvas",
  connections: "connections|conexoes|връзки|връзките",
  skills: "skills|habilidades|умения|уменията",
  settings: "settings|configuracoes|ajustes|настройки|настройките",
  chat: "chat|conversation|this chat|our chat|conversa|чат|чата|разговор|разговора",
};
const FIRSTS: Record<string, number> = Object.fromEntries([
  "first|newest|latest|primeiro|primeira|mais recente|първия|първото|първата|първи|първо|първа|най новия|най новото",
  "second|segundo|segunda|втория|второто|втората|втори|второ|втора",
  "third|terceiro|terceira|третия|третото|третата|трети|трето|трета",
  "fourth|quarto|quarta|четвъртия|четвъртото|четвъртата",
  "fifth|quinto|quinta|петия|петото|петата",
].flatMap((words, index) => words.split("|").map(word => [plain(word), index + 1])));
for (const word of ["last", "oldest", "ultimo", "ultima", "последния", "последното", "последната"]) FIRSTS[plain(word)] = -1;

/** What is around a wish without changing it. */
const BEFORE = /^(?:(?:hey |ok |okay )?unswitch |ok |okay |and |now |please |can you |could you |would you |e |agora |por favor |voce pode |pode |а сега |сега |моля |може ли да |можеш ли да )+/;
const AFTER = /(?: please| now| for me| por favor| agora| para mim| моля| сега)+$/;

const heard = (pattern: string) => new RegExp(`^(?:${pattern.normalize("NFKD").replace(/\p{M}+/gu, "")})$`, "u");
const THING = "(?: one| message| email| e mail| mail| event| task| item| appointment| mensagem| evento| tarefa| compromisso| съобщение| имейл| писмо| събитие| задача)?";
const IT = "(?: it| this| that| this one| that one| isso| isto| este| esta| essa| esse| го| я| това| този| тази)?(?: message| email| e mail| mail| event| draft| appointment| mensagem| evento| rascunho| съобщение| имейл| имейла| писмо| писмото| събитие| събитието)?";
const TO_PAGE = heard(`(?:(?:go|take me|switch|move|navigate|get me|bring me)(?: back)? to|open(?: up)?|show(?: me)?|(?:ir|va|vai|vamos|me leve|voltar|volte|volta) (?:para|pra|a|ao)|abrir|abra|abre|mostrar|mostre|mostra|иди (?:на|в|във)|отиди (?:на|в|във)|отвори|покажи(?: ми)?|към) (?:the |my |a |o |as |os |meu |minha |meus |minhas |моя |моята |моите )?(.+?)(?: page| tab| screen| pagina| aba| tela| страница| раздел)?`);
const OPEN = heard("(?:open(?: up)?|abrir|abra|abre|отвори) (.+)");
const NTH = heard(`(?:(?:open(?: up)?|show(?: me)?|read|abrir|abra|abre|mostrar|mostre|mostra|отвори|покажи(?: ми)?) )?(?:the |o |a )?(${Object.keys(FIRSTS).join("|")})${THING}`);
const NEW_MAIL = heard("(?:(?:write|compose|start|create|new|send)(?: me)?(?: a| an)?(?: new)?|(?:escrever|escreva|escreve|criar|crie|novo|nova|enviar|envie|mandar|manda)(?: um| uma)?(?: novo| nova)?|(?:напиши|създаи|нов|ново|изпрати)(?: нов| ново)?) (?:email|e mail|mail|message|mensagem|имеил|писмо|съобщение)(?: (?:to|para|pra|до|на) (.+))?");
const FORWARD = heard("(?:forward|encaminhar|encaminhe|encaminha|препрати)(?: it| this| isso| isto| го| това)?(?: message| email| mensagem| имеила| писмото)?(?: (?:to|para|pra|до|на) (.+))?");
const LOOK = heard("(?:(?:switch|change|go|set it) to |use |turn on |(?:mudar|mude|muda|trocar|troque) para |usar |ativar |смени на |включи )?(?:the |o |a )?(.+?)(?: theme| mode| tema| тема| режим)?");
const MODES: Record<string, ScreenStep> = Object.fromEntries(([["dark mode|dark theme|modo escuro|tema escuro|тъмен режим|тъмна тема", "dark"], ["light mode|light theme|modo claro|tema claro|светъл режим|светла тема", "light"]] as const)
  .flatMap(([words, mode]) => words.split("|").map(word => [plain(word), { do: "look", mode }])));

const act = (name: Extract<ScreenStep, { do: "act" }>["act"]): Spoken => ({ steps: [{ do: "act", act: name }] });
const step = (one: ScreenStep): Spoken => ({ steps: [one] });
const NEXT = "(?:next|proximo|proxima|seguinte|следващ|следващия|следващото|следващата|следваща|следващо|напред)", LAST = "(?:previous|anterior|предишен|предишния|предишното|предишната|предишна|предишно)";
const SPAN = "(?: one| message| email| e mail| mail| week| day| month| mensagem| semana| dia| mes| съобщение| имейл| писмо| седмица| ден| месец)?";
const SCREEN = "(?: tab| page| screen| aba| pagina| tela| раздел| страница| екран)";

/** Sentences that always mean the same. */
const SENTENCES: readonly (readonly [string, Spoken])[] = [
  [`${NEXT}${SCREEN}|swipe left`, step({ do: "tab", by: 1 })], [`${LAST}${SCREEN}|swipe right`, step({ do: "tab", by: -1 })],
  [`(?:the |o |a )?${NEXT}${SPAN}`, step({ do: "step", by: 1 })], [`(?:the |o |a )?${LAST}${SPAN}`, step({ do: "step", by: -1 })],
  ["back|go back|voltar|volta|volte|назад|върни се", act("back")],
  [`(?:close|fechar|feche|fecha|затвори)${IT}`, act("close")],
  ["scroll down|page down|rolar para baixo|role para baixo|mais para baixo|надолу|превърти надолу|още надолу", step({ do: "scroll", to: "down" })],
  ["scroll up|page up|rolar para cima|role para cima|mais para cima|нагоре|превърти нагоре|още нагоре", step({ do: "scroll", to: "up" })],
  ["(?:scroll |go )?to the top|(?:ir |voltar )?para o topo|(?:иди )?най горе|в началото", step({ do: "scroll", to: "top" })],
  ["(?:scroll |go )?to the bottom|(?:ir )?para o fim|(?:иди )?най долу|в края", step({ do: "scroll", to: "bottom" })],
  ["(?:reply|answer|respond)(?: to)?(?: all| everyone| everybody)|responder a todos|responda a todos|отговори на всички", { steps: [{ do: "write", draft: "reply_all" }], dictate: true }],
  ["(?:reply|answer|respond|hit reply|write back)(?: to)?(?: it| this| that| him| her| them| this one| this email| this message)?|responder|responda|responde|отговори|отговори му|отговори и|отговори им", { steps: [{ do: "write", draft: "reply" }], dictate: true }],
  [`(?:archive|arquivar|arquive|arquiva|архивираи)${IT}`, act("archive")],
  [`(?:delete|trash|bin|excluir|exclua|exclui|apagar|apague|apaga|изтрии)${IT}`, act("delete")],
  ["mark(?: it| this)? as read|marcar como (?:lida|lido)|marque como (?:lida|lido)|маркирай като прочетено", act("read")],
  ["mark(?: it| this)? as unread|marcar como nao (?:lida|lido)|marque como nao (?:lida|lido)|маркирай като непрочетено", act("unread")],
  [`(?:send|enviar|envie|envia|mandar|mande|manda|изпрати)${IT}`, act("send")],
  [`(?:save|add|salvar|salve|salva|adicionar|запази|запиши|добави)${IT}`, act("save")],
  [`(?:discard|throw away|descartar|descarte|descarta|изхвърли)${IT}`, act("discard")],
  ["undo|undo that|undo it|take that back|desfazer|desfaz|desfaca|отмени|отмени това|върни го", act("undo")],
  ["(?:new|add|create|make)(?: a| an)?(?: new)? (?:event|appointment|meeting)|(?:novo|nova|criar|adicionar|crie|adicione)(?: um| uma)?(?: novo| nova)? (?:evento|compromisso|reuniao)|(?:ново|нова|нов|добави|създаи)(?: ново| нова)? (?:събитие|среща)", step({ do: "write", draft: "event" })],
  ...([["day", "day", "dia", "ден"], ["week", "week", "semana", "седмица|седмицата"], ["month", "month", "mes", "месец|месеца"]] as const).map(([view, en, pt, bg]) =>
    [`(?:show(?: me)? )?(?:the )?(?:whole )?${en}(?: view)?|(?:mostrar |mostre |ver )?(?:o |a )?${pt}|(?:покажи )?(?:${bg})`, step({ do: "calendar", view })] as const satisfies readonly [string, Spoken]),
  ["dictate|start dictating|take dictation|start dictation|ditar|comecar a ditar|диктувам|започни диктовка|диктовка", "dictate"],
  ["(?:end|stop|exit|close|leave|quit)(?: the)? voice(?: mode)?|(?:encerrar|sair d[ao]|fechar)(?: a| o)?(?: modo de)? voz|(?:спри|затвори|край на)(?: гласовия| гласов)? режим", "end"],
];
const FIXED = SENTENCES.map(([pattern, spoken]) => [heard(pattern), spoken] as const);

const PAGE_NAMES = Object.entries(PAGES).flatMap(([page, names]) => names.split("|").map(name => [plain(name), page as ScreenPage] as const));
const two = (value: number) => String(value).padStart(2, "0");
const dayFrom = (days: number, now = new Date()) => { const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days); return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`; };

export interface Around {
  /** What this app calls its pages in the person's language. */
  names?: Partial<Record<ScreenPage, string>>;
  /** “Today” is a day there, and a page anywhere else. */
  onCalendar?: boolean;
  /** The assistant has just asked something. “The first one” is the answer to that, so only whole wishes such as “go to my inbox” count. */
  asked?: boolean;
}

export function understand(text: string, around: Around = {}): Spoken | undefined {
  const found = meant(text, around);
  if (!around.asked || !found || found === "end") return found;
  const [first] = found === "dictate" ? [] : found.steps;
  return first && (first.do === "scroll" || first.do === "look" || first.do === "go" && plain(text).includes(" ")) ? found : undefined;
}

function meant(text: string, { names = {}, onCalendar = false }: Around): Spoken | undefined {
  if (text.length > 120 || text.trim().endsWith("?")) return undefined;
  const said = plain(text).replace(BEFORE, "").replace(AFTER, "").trim();
  if (!said) return undefined;
  const name = TO_PAGE.exec(said)?.[1] ?? said;
  if (/^(?:today|hoje|днес)$/.test(name)) return onCalendar ? step({ do: "calendar", day: dayFrom(0) }) : name === said ? undefined : step({ do: "go", page: "today" });
  if (onCalendar && /^(?:tomorrow|amanha|утре)$/.test(name)) return step({ do: "calendar", day: dayFrom(1) });
  const mode = MODES[said] ?? MODES[name];
  if (mode) return step(mode);
  const nth = NTH.exec(said);
  if (nth?.[1]) return step({ do: "open", at: FIRSTS[nth[1]] ?? 1 });
  const fixed = FIXED.find(([pattern]) => pattern.test(said));
  if (fixed) return fixed[1];
  const own = Object.entries(names).find(([, label]) => plain(label) === name)?.[0] as ScreenPage | undefined;
  const page = own ?? PAGE_NAMES.find(([word]) => word === name)?.[1];
  if (page) return step({ do: "go", page });
  const theme = START_THEMES.find(look => plain(look) === LOOK.exec(said)?.[1]);
  if (theme && said !== "flat") return step({ do: "look", theme });
  const mail = NEW_MAIL.exec(said);
  if (mail) return { steps: [{ do: "write", draft: "mail", ...(mail[1] ? { to: mail[1] } : {}) }], ...(mail[1] ? { dictate: true } : {}) };
  const forward = FORWARD.exec(said);
  if (forward) return { steps: [{ do: "write", draft: "forward", ...(forward[1] ? { to: forward[1] } : {}) }] };
  const open = OPEN.exec(said);
  return open?.[1] && open[1].split(" ").length <= 8 ? step({ do: "open", what: open[1] }) : undefined;
}

/** Says that a button is meant. What follows is what it is called. */
const PRESS: readonly (readonly [string, boolean?])[] = [
  ["(?:press|click|tap|hit|push|select|choose|pick|toggle)(?: on)?|(?:apertar|aperte|aperta|clicar|clique|clica|tocar|toque|toca|escolher|escolha|escolhe|selecionar|selecione|seleciona)(?: em| no| na)?|(?:натисни|кликни|цъкни|избери)(?: на| върху)?"],
  ["(?:filter|show(?: me)?|see|view|list)(?: by| for| to)?(?: only| just| all)?|only(?: show)?(?: me)?|just(?: show)?(?: me)?|(?:filtrar|filtre|filtra|mostrar|mostre|mostra|ver)(?: por)?(?: so| somente| apenas)?|(?:so|somente|apenas)|(?:филтрираи|покажи(?: ми)?)(?: по)?(?: само)?|само", true],
  ["turn on|switch on|enable|check|tick|ligar|ligue|liga|ativar|ative|ativa|marcar|marque|включи|пусни|отметни", true],
  ["turn off|switch off|disable|uncheck|untick|(?:stop|remove|clear)(?: filtering| showing)?(?: by| the)?|desligar|desligue|desliga|desativar|desative|desativa|desmarcar|desmarque|изключи|спри|махни", false],
];
const PRESSES = PRESS.map(([pattern, on]) => [heard(`(?:${pattern}) (.+)`), on] as const);
/**
 * A button on the page, by its name: “filter unread”, “turn on All day”, or only “Unread”. The page decides whether it has one.
 * Without a word such as “press”, `exact` asks for its whole name, because someone may just be talking.
 */
export function pressed(text: string): { what: string; on?: boolean; exact: boolean } | undefined {
  if (text.length > 80 || text.trim().endsWith("?")) return undefined;
  const said = plain(text).replace(BEFORE, "").replace(AFTER, "").trim();
  if (!said || said.split(" ").length > 7) return undefined;
  for (const [pattern, on] of PRESSES) {
    const what = pattern.exec(said)?.[1];
    if (what) return { what, ...(on === undefined ? {} : { on }), exact: false };
  }
  return { what: said, exact: true };
}

export type Dictated = { do: "send" | "stop" | "scratch" | "line" | "paragraph" } | { do: "subject" | "write"; words: string };
const CONTROLS: readonly [RegExp, Extract<Dictated, { do: "send" | "stop" | "scratch" | "line" | "paragraph" }>["do"]][] = ([
  ["send|send it|send this|send (?:the |this )?(?:message|email|reply)|enviar|envie|enviar (?:a )?mensagem|enviar (?:o )?(?:email|e mail)|изпрати|изпрати го|изпрати (?:писмото|имеила|съобщението)", "send"],
  ["(?:stop|end|finish) (?:dictating|dictation)|thats all|that s all|that is all|parar de ditar|parar ditado|e so isso|isso e tudo|спри диктовката|край на диктовката|това е всичко", "stop"],
  ["scratch that|delete that|undo|undo that|take that back|apague isso|apaga isso|desfazer|desfaz|изтрии това|отмени", "scratch"],
  ["new line|next line|nova linha|нов ред|на нов ред", "line"],
  ["new paragraph|next paragraph|novo paragrafo|нов абзац", "paragraph"],
] as const).map(([pattern, what]) => [heard(pattern), what]);
const SUBJECT = /^(?:the )?(?:subject|assunto|тема)(?: is|:|,)?\s+(?!to\b)(.+)$/iu;

/** While someone dictates, only these few are not written down. */
export function dictated(text: string): Dictated {
  const said = plain(text), control = CONTROLS.find(([pattern]) => pattern.test(said));
  if (control) return { do: control[1] };
  const subject = SUBJECT.exec(text.trim())?.[1];
  return subject ? { do: "subject", words: subject.replace(/[.]+$/, "") } : { do: "write", words: text.trim() };
}
