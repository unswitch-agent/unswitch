// Short things people say to move around, understood on this computer without asking the assistant. A sentence counts only
// when all of it is one of these. Anything else is a message to the assistant, which can use the same steps.
import type { ScreenPage, ScreenStep } from "../../../shared/screen.ts";
import { START_THEMES } from "../../../shared/types.ts";
import { plain } from "../screen/match.ts";

export type Spoken = { steps: ScreenStep[]; /** Start writing down what is said. */ dictate?: true } | "dictate" | "end";

const PAGES: Record<ScreenPage, string> = {
  start: "start|home|start page|home page|start screen|home screen|inicio|tela inicial|pagina inicial|начало|началото|начална страница|accueil|page d accueil|ecran d accueil|startseite|startbildschirm|inizio|pagina iniziale|schermata iniziale|pagina de inicio|pantalla de inicio",
  today: "today page|pagina hoje|страница днес|page aujourd hui|heute seite|seite heute|pagina oggi|pagina hoy|pagina de hoy",
  calendar: "calendar|calendario|agenda|календар|календара|calendrier|kalender",
  tasks: "tasks|task list|to do list|to do|todo list|tarefas|lista de tarefas|задачи|задачите|taches|liste de taches|liste des taches|aufgaben|aufgabenliste|attivita|elenco attivita|lista delle attivita|tareas|lista de tareas|pendientes",
  inbox: "inbox|mail|email|emails|e mail|e mails|caixa de entrada|correio|поща|пощата|входяща поща|входящата поща|входящи|имейли|имейлите|boite de reception|boite mail|courrier|courriels|mails|posteingang|postfach|posta in arrivo|posta|bandeja de entrada|correo|correos",
  projects: "projects|projetos|проекти|проектите|projets|projekte|progetti|proyectos",
  schedules: "schedules|scheduled tasks|tarefas agendadas|agendamentos|планирани задачи|планираните задачи|taches planifiees|geplante aufgaben|attivita pianificate|tareas programadas",
  memory: "memory|memories|memoria|памет|паметта|memoire|gedachtnis",
  files: "files|arquivos|файлове|файловете|fichiers|dateien|archivos",
  notes: "notes|notas|бележки|бележките|notizen",
  canvas: "canvas|canevas|lienzo",
  connections: "connections|conexoes|връзки|връзките|connexions|verbindungen|connessioni|conexiones",
  skills: "skills|habilidades|умения|уменията|competences|fahigkeiten|abilita",
  settings: "settings|configuracoes|ajustes|настройки|настройките|reglages|parametres|einstellungen|impostazioni|configuracion",
  chat: "chat|conversation|this chat|our chat|conversa|чат|чата|разговор|разговора|discussion|cette discussion|unterhaltung|gesprach|diesen chat|conversazione|questa chat|conversacion|este chat",
};
const FIRSTS: Record<string, number> = Object.fromEntries([
  "first|newest|latest|primeiro|primeira|mais recente|първия|първото|първата|първи|първо|първа|най новия|най новото|premier|premiere|plus recent|plus recente|erste|ersten|erstes|neueste|neuesten|neuestes|primo|prima|piu recente|primero|primera|primer|mas reciente",
  "second|segundo|segunda|втория|второто|втората|втори|второ|втора|deuxieme|seconde|zweite|zweiten|zweites|secondo|seconda",
  "third|terceiro|terceira|третия|третото|третата|трети|трето|трета|troisieme|dritte|dritten|drittes|terzo|terza|tercero|tercera|tercer",
  "fourth|quarto|quarta|четвъртия|четвъртото|четвъртата|quatrieme|vierte|vierten|viertes|cuarto|cuarta",
  "fifth|quinto|quinta|петия|петото|петата|cinquieme|funfte|funften|funftes",
].flatMap((words, index) => words.split("|").map(word => [plain(word), index + 1])));
for (const word of ["last", "oldest", "ultimo", "ultima", "последния", "последното", "последната", "dernier", "derniere", "letzte", "letzten", "letztes", "mas antiguo"]) FIRSTS[plain(word)] = -1;

/** What is around a wish without changing it. */
const BEFORE = /^(?:(?:hey |ok |okay )?unswitch |ok |okay |and |now |please |can you |could you |would you |e |agora |por favor |voce pode |pode |а сега |сега |моля |може ли да |можеш ли да |et |alors |maintenant |s il te plait |s il vous plait |peux tu |pouvez vous |tu peux |und |jetzt |bitte |kannst du |konnen sie |ora |adesso |per favore |puoi |y |ahora |puedes )+/;
const AFTER = /(?: please| now| for me| por favor| agora| para mim| моля| сега| s il te plait| s il vous plait| maintenant| pour moi| bitte| jetzt| fur mich| per favore| adesso| per me| ahora| para mi)+$/;

const heard = (pattern: string) => new RegExp(`^(?:${pattern.normalize("NFKD").replace(/\p{M}+/gu, "")})$`, "u");
const THING = "(?: one| message| email| e mail| mail| event| task| item| appointment| mensagem| evento| tarefa| compromisso| съобщение| имейл| писмо| събитие| задача" +
  "| courriel| evenement| tache| rendez vous| nachricht| termin| aufgabe| messaggio| attivita| appuntamento| mensaje| correo| tarea| cita)?";
const IT = "(?: le| la| les| ca| cela| ceci| ce| cet| cette| es| das| die| den| dies| diese| dieses| diesen| lo| il| questo| questa| el| eso| esto| esta| it| this| that| this one| that one| isso| isto| este| esta| essa| esse| го| я| това| този| тази)?(?: message| email| e mail| mail| event| draft| appointment| mensagem| evento| rascunho| съобщение| имейл| имейла| писмо| писмото| събитие| събитието" +
  "| courriel| evenement| brouillon| rendez vous| nachricht| termin| entwurf| messaggio| appuntamento| bozza| mensaje| correo| cita| borrador)?";
const TO_PAGE = [heard(`(?:(?:go|take me|switch|move|navigate|get me|bring me)(?: back)? to|open(?: up)?|show(?: me)?|(?:ir|va|vai|vamos|me leve|voltar|volte|volta) (?:para|pra|a|ao)|abrir|abra|abre|mostrar|mostre|mostra|иди (?:на|в|във)|отиди (?:на|в|във)|отвори|покажи(?: ми)?|към) (?:the |my |a |o |as |os |meu |minha |meus |minhas |моя |моята |моите )?(.+?)(?: page| tab| screen| pagina| aba| tela| страница| раздел)?`),
  heard("(?:(?:va|vas|allez|aller|allons|retourne|retournez|reviens|revenez|passe|passez|passer|emmene moi|amene moi) (?:a|au|aux|dans|sur|en)|(?:ouvre|ouvrez|ouvrir|affiche|affichez|afficher|montre|montrez|montrer|utilise|activer|active(?= l[ea]? ))(?: moi)?) (?:la |le |les |l |mon |ma |mes )?(?:page |onglet |ecran )?(.+?)"),
  heard("(?:(?:geh|gehe|gehen|wechsle|wechsel|wechseln|spring|springe|navigiere|zuruck|bring mich)(?: sie)?(?: zuruck)? (?:zu|zum|zur|in|auf|an)|(?:offne|offnen|zeig|zeige|zeigen|aktiviere|aktivieren)(?: sie)?(?: mir)?) (?:den |die |das |dem |der |mein |meine |meinen |meinem |meiner )?(?:seite |tab )?(.+?)(?: seite| tab)?"),
  heard("(?:den |die |das |mein |meine |meinen )?(.+?) (?:offnen|anzeigen|zeigen)"),
  heard("(?:(?:vai|andiamo|andare|torna|tornare|passa|passare|portami) (?:a|al|alla|alle|allo|ai|agli|all|in|nel|nella|nelle|negli|nei|su|sul|sulla)|apri|aprire|mostra|mostrami|mostrare|fammi vedere|usa|attiva) (?:il |la |lo |le |i |gli |l )?(?:mio |mia |miei |mie )?(?:pagina |scheda )?(.+?)"),
  heard("(?:(?:ve|vete|ir|vamos|vaya|llevame|volver|vuelve|cambia|cambiar|pasa|pasar) (?:a|al)|abre|abrir|abra|muestra|muestrame|mostrar|ensename|usa|activa) (?:la |el |las |los |mi |mis )?(?:pagina de |pagina |pestana de |pestana |pantalla de )?(.+?)")];
const OPEN = heard("(?:open(?: up)?|abrir|abra|abre|отвори|ouvre|ouvrez|ouvrir|offne|offnen|offnen sie|apri|aprire) (.+)");
const NTH = heard(`(?:(?:open(?: up)?|show(?: me)?|read|abrir|abra|abre|mostrar|mostre|mostra|отвори|покажи(?: ми)?|(?:ouvre|ouvrez|ouvrir|affiche|montre|lis)(?: moi)?|offne|offnen|zeig|zeige|zeig mir|lies|apri|aprire|mostrami|leggi|muestra|muestrame|lee) )?(?:the |o |a |le |la |l |il |lo |den |die |das |der |el )?(${Object.keys(FIRSTS).join("|")})${THING}`);
const NEW_MAIL = [heard("(?:(?:write|compose|start|create|new|send)(?: me)?(?: a| an)?(?: new)?|(?:escrever|escreva|escreve|criar|crie|novo|nova|enviar|envie|mandar|manda)(?: um| uma)?(?: novo| nova)?|(?:напиши|създаи|нов|ново|изпрати)(?: нов| ново)?) (?:email|e mail|mail|message|mensagem|имеил|писмо|съобщение)(?: (?:to|para|pra|до|на) (.+))?"),
  heard("(?:(?:ecris|ecrivez|ecrire|redige|rediger|cree|creer|envoie|envoyer|envoyez)(?: moi)?|nouveau|nouvel)(?: un)?(?: nouveau| nouvel)? (?:e mail|email|mail|message|courriel)(?: (?:a|au|aux|pour) (.+))?"),
  heard("(?:schreib|schreibe|schreiben|verfasse|verfassen|erstelle|erstellen|sende|schick|schicke|neue)(?: sie)?(?: eine?)?(?: neue)? (?:e mail|email|mail|nachricht)(?: an (.+?))?(?: schreiben| verfassen| senden)?"),
  heard("(?:scrivi|scrivere|componi|crea|invia|manda|nuova|nuovo)(?: un| una)?(?: nuovo| nuova)? (?:email|e mail|mail|messaggio)(?: (?:a|ad|al|alla|per) (.+))?"),
  heard("(?:escribe|escribir|redacta|redactar|crea|crear|envia|enviar|manda|mandar|nuevo)(?: un)?(?: nuevo)? (?:correo|email|e mail|mail|mensaje)(?: (?:a|al|para) (.+))?")];
const FORWARD = [heard("(?:forward|encaminhar|encaminhe|encaminha|препрати)(?: it| this| isso| isto| го| това)?(?: message| email| mensagem| имеила| писмото)?(?: (?:to|para|pra|до|на) (.+))?"),
  heard("(?:transfere|transferez|transferer|fais suivre|faire suivre)(?: le| la| ca| cela| ce)?(?: message| courriel| e mail| mail)?(?: (?:a|au|aux) (.+))?"),
  heard("(?:leite|leiten sie)(?: es| das| die| diese)?(?: nachricht| e mail| mail)?(?: an (.+?))? weiter"), heard("(?:es |das |die nachricht |diese nachricht )?(?:an (.+) )?weiterleiten"),
  heard("(?:inoltra|inoltrare|inoltralo|inoltrala)(?: questo| questa| il| lo| la| l)?(?: messaggio| email| e mail| mail)?(?: (?:a|ad|al|alla) (.+))?"),
  heard("(?:reenvia|reenviar|reenvialo)(?: esto| este| el)?(?: mensaje| correo| email| e mail)?(?: (?:a|al) (.+))?")];
const LOOK = [heard("(?:(?:switch|change|go|set it) to |use |turn on |(?:mudar|mude|muda|trocar|troque) para |usar |ativar |смени на |включи )?(?:the |o |a )?(.+?)(?: theme| mode| tema| тема| режим)?"),
  heard("(?:(?:passe|passez|mets) (?:au |en |le |la )?|utilise |active (?=l[ea]? )|(?:wechsle|wechseln|wechsel) (?:zu |zum |in )|nutze |aktiviere |(?:passa|cambia) (?:a |al |alla )|usa |attiva |activa )?(?:le |la |das |den |il |lo |el )?(?:theme |design |tema )?(.+?)(?: theme| design| tema)?")];
const MODES: Record<string, ScreenStep> = Object.fromEntries(([["dark mode|dark theme|modo escuro|tema escuro|тъмен режим|тъмна тема|mode sombre|theme sombre|dunklen modus|dunkler modus|dunkelmodus|dunkles design|modalita scura|tema scuro|modo oscuro|tema oscuro", "dark"], ["light mode|light theme|modo claro|tema claro|светъл режим|светла тема|mode clair|theme clair|hellen modus|heller modus|hellmodus|helles design|modalita chiara|tema chiaro|tema claro", "light"]] as const)
  .flatMap(([words, mode]) => words.split("|").map(word => [plain(word), { do: "look", mode }])));

const act = (name: Extract<ScreenStep, { do: "act" }>["act"]): Spoken => ({ steps: [{ do: "act", act: name }] });
const step = (one: ScreenStep): Spoken => ({ steps: [one] });
const NEXT = "(?:next|proximo|proxima|seguinte|следващ|следващия|следващото|следващата|следваща|следващо|напред|suivant|suivante|prochain|prochaine|nachste|nachsten|nachster|nachstes|prossimo|prossima|successivo|successiva|siguiente)", LAST = "(?:previous|anterior|предишен|предишния|предишното|предишната|предишна|предишно|precedent|precedente|vorherige|vorherigen|vorheriger|vorheriges)";
const SPAN = "(?: one| message| email| e mail| mail| week| day| month| mensagem| semana| dia| mes| съобщение| имейл| писмо| седмица| ден| месец| nachricht| termin| woche| tag| monat)?";
// Where the word for next comes after what it belongs to.
const ROMANCE_SPAN = "(?:(?:le |la |l |il |el )?(?:message|e mail|email|mail|courriel|evenement|semaine|jour|mois|messaggio|evento|settimana|giorno|mese|mensaje|correo|semana|dia|mes))";
const SCREEN = "(?: tab| page| screen| aba| pagina| tela| раздел| страница| екран| seite| reiter| ansicht)";
const ROMANCE_SCREEN = "(?:onglet|page|ecran|scheda|pagina|schermata|pestana|pantalla)";

/** Sentences that always mean the same. */
const SENTENCES: readonly (readonly [string, Spoken])[] = [
  [`${NEXT}${SCREEN}|${ROMANCE_SCREEN} ${NEXT}|swipe left`, step({ do: "tab", by: 1 })], [`${LAST}${SCREEN}|${ROMANCE_SCREEN} ${LAST}|swipe right`, step({ do: "tab", by: -1 })],
  [`(?:the |o |a |le |la |il |el |die |der |das |den )?${NEXT}${SPAN}|${ROMANCE_SPAN} ${NEXT}|weiter|avanti`, step({ do: "step", by: 1 })], [`(?:the |o |a |le |la |il |el |die |der |das |den )?${LAST}${SPAN}|${ROMANCE_SPAN} ${LAST}`, step({ do: "step", by: -1 })],
  ["back|go back|voltar|volta|volte|назад|върни се|retour|reviens|revenir|retourne|en arriere|zuruck|geh zuruck|gehe zuruck|indietro|torna indietro|atras|vuelve|volver|vuelve atras|ve atras", act("back")],
  [`(?:close|fechar|feche|fecha|затвори|ferme|fermer|fermez|schlie(?:ss|ß)(?:e|en)?|chiudi|chiudere|chiudilo|cierra|cerrar|cierralo)${IT}`, act("close")],
  ["scroll down|page down|rolar para baixo|role para baixo|mais para baixo|надолу|превърти надолу|още надолу|(?:fais )?defile(?:r)? vers le bas|descends|descendre|plus bas|(?:scroll |scrolle |scrollen |weiter )?nach unten(?: scrollen)?|weiter runter|runter|scorri (?:in |verso il )?(?:giu|basso)|piu giu|(?:desplaza|desplazate) hacia abajo|baja|mas abajo", step({ do: "scroll", to: "down" })],
  ["scroll up|page up|rolar para cima|role para cima|mais para cima|нагоре|превърти нагоре|още нагоре|(?:fais )?defile(?:r)? vers le haut|remonte|remonter|plus haut|(?:scroll |scrolle |scrollen |weiter )?nach oben(?: scrollen)?|weiter hoch|hoch|scorri (?:in |verso l )?(?:su|alto)|piu su|(?:desplaza|desplazate) hacia arriba|sube|mas arriba", step({ do: "scroll", to: "up" })],
  ["(?:scroll |go )?to the top|(?:ir |voltar )?para o topo|(?:иди )?най горе|в началото|(?:va |remonte )?tout en haut|(?:va )?en haut de la page|ganz nach oben|(?:geh |gehe )?zum anfang|(?:vai |torna )?all inizio|(?:vai )?in cima|(?:ve )?al principio|arriba del todo", step({ do: "scroll", to: "top" })],
  ["(?:scroll |go )?to the bottom|(?:ir )?para o fim|(?:иди )?най долу|в края|(?:va |descends )?tout en bas|(?:va )?en bas de la page|ganz nach unten|(?:geh |gehe )?(?:zum|ans) ende|(?:vai )?alla fine|(?:vai )?in fondo|(?:ve )?al final|abajo del todo", step({ do: "scroll", to: "bottom" })],
  ["(?:reply|answer|respond)(?: to)?(?: all| everyone| everybody)|responder a todos|responda a todos|отговори на всички|(?:repondre|reponds|repondez) a tous|(?:allen|an alle) antworten|antworte allen|(?:rispondi|rispondere) a tutti|(?:responde|contesta) a todos", { steps: [{ do: "write", draft: "reply_all" }], dictate: true }],
  ["(?:reply|answer|respond|hit reply|write back)(?: to)?(?: it| this| that| him| her| them| this one| this email| this message)?|responder|responda|responde|отговори|отговори му|отговори и|отговори им|(?:repondre|reponds|repondez)(?: lui| leur| y)?|(?:antworte|antworten)(?: ihm| ihr| ihnen| darauf)?|rispondi|rispondere|rispondigli|rispondile|contesta|contestar|respondele|contestale", { steps: [{ do: "write", draft: "reply" }], dictate: true }],
  [`(?:archive|arquivar|arquive|arquiva|архивираи|archiver|archivez|archiviere|archivieren|archivia|archiviare|archivialo|archiviala|archiva|archivar|archivalo)${IT}`, act("archive")],
  [`(?:delete|trash|bin|excluir|exclua|exclui|apagar|apague|apaga|изтрии|supprime|supprimer|supprimez|efface|effacer|losche|losch|loschen|elimina|eliminare|eliminalo|cancella|cancellare|cancellalo|cancellala|eliminar|borra|borrar|borralo|borrala)${IT}`, act("delete")],
  ["mark(?: it| this)? as read|marcar como (?:lida|lido)|marque como (?:lida|lido)|маркирай като прочетено|marque(?:r|z)?(?: le| la| ca)? comme lue?|(?:als gelesen markieren|markiere?(?: es| das| sie)? als gelesen)|segna(?:re|lo|la)?(?: questo)? come lett[oa]|marca(?:r|lo|la)?(?: esto)? como leid[oa]", act("read")],
  ["mark(?: it| this)? as unread|marcar como nao (?:lida|lido)|marque como nao (?:lida|lido)|маркирай като непрочетено|marque(?:r|z)?(?: le| la| ca)? comme non lue?|(?:als ungelesen markieren|markiere?(?: es| das| sie)? als ungelesen)|segna(?:re|lo|la)?(?: questo)? come (?:non lett[oa]|da leggere)|marca(?:r|lo|la)?(?: esto)? como no leid[oa]", act("unread")],
  [`(?:send|enviar|envie|envia|mandar|mande|manda|изпрати|envoie|envoyer|envoyez|sende|senden|absenden|abschicken|invia|inviare|invialo|inviala|mandalo|envialo|enviala)${IT}|schicke?${IT}(?: ab)?`, act("send")],
  [`(?:save|add|salvar|salve|salva|adicionar|запази|запиши|добави|enregistre|enregistrer|enregistrez|sauvegarde|sauvegarder|ajoute|ajouter|speichere|speichern|hinzufugen|salvare|salvalo|aggiungi|guarda|guardar|guardalo|anade|anadir|agrega|agregar)${IT}`, act("save")],
  [`(?:discard|throw away|descartar|descarte|descarta|изхвърли|abandonne|abandonner|jette|jeter|verwirf|verwerfen|scarta|scartare|scartalo|descartalo)${IT}`, act("discard")],
  ["undo|undo that|undo it|take that back|desfazer|desfaz|desfaca|отмени|отмени това|върни го|annule|annuler|annule ca|annulez|(?:mach(?:e)?(?: es| das)? )?ruckgangig(?: machen)?|annulla|annulla questo|deshacer|deshaz|deshazlo|deshaz eso", act("undo")],
  ["(?:new|add|create|make)(?: a| an)?(?: new)? (?:event|appointment|meeting)|(?:novo|nova|criar|adicionar|crie|adicione)(?: um| uma)?(?: novo| nova)? (?:evento|compromisso|reuniao)|(?:ново|нова|нов|добави|създаи)(?: ново| нова)? (?:събитие|среща)" +
    "|(?:nouvel|nouveau|nouvelle|cree|creer|ajoute|ajouter)(?: un| une)?(?: nouvel| nouveau| nouvelle)? (?:evenement|rendez vous|reunion)|(?:neuer|neuen|neues|neue|erstelle|lege?)(?: einen| ein| eine)?(?: neuen| neues| neue)? (?:termin|ereignis|besprechung|meeting)(?: an| erstellen| anlegen)?" +
    "|(?:nuovo|nuova|crea|aggiungi)(?: un| una)?(?: nuovo| nuova)? (?:evento|appuntamento|riunione)|(?:nuevo|nueva|crea|crear|anade|agrega)(?: un| una)?(?: nuevo| nueva)? (?:evento|cita|reunion)", step({ do: "write", draft: "event" })],
  ...([["day", "day", "dia", "ден", "jour|tag|giorno|tagesansicht"], ["week", "week", "semana", "седмица|седмицата", "semaine|woche|settimana|wochenansicht"], ["month", "month", "mes", "месец|месеца", "mois|monat|mese|monatsansicht"]] as const).map(([view, en, pt, bg, more]) =>
    [`(?:show(?: me)? )?(?:the )?(?:whole )?${en}(?: view)?|(?:mostrar |mostre |ver )?(?:o |a )?${pt}|(?:покажи )?(?:${bg})|(?:affiche(?:r)? |montre(?:r)? |vue |zeig(?:e)?(?: mir)? |mostra |mostrami |vista |muestra |muestrame )?(?:le |la |l |il |el |den |die |du |de la )?(?:${pt}|${more})`, step({ do: "calendar", view })] as const satisfies readonly [string, Spoken]),
  ["dictate|start dictating|take dictation|start dictation|ditar|comecar a ditar|диктувам|започни диктовка|диктовка|dicter|dictee|commence(?:r)? (?:a dicter|la dictee)|diktieren|diktat|diktat starten|dettare|dettatura|inizia (?:a dettare|la dettatura)|dictar|dictado|empieza a dictar", "dictate"],
  ["(?:end|stop|exit|close|leave|quit)(?: the)? voice(?: mode)?|(?:encerrar|sair d[ao]|fechar)(?: a| o)?(?: modo de)? voz|(?:спри|затвори|край на)(?: гласовия| гласов)? режим|(?:quitte|quitter|arrete|arreter|ferme|fermer|termine)(?: le)? mode vocal|(?:beende|beenden|verlasse|verlassen)(?: den)? sprachmodus|sprachmodus (?:beenden|verlassen)|(?:esci dalla|chiudi|termina|ferma)(?: la)? modalita vocale|(?:sal del|cierra|termina|deten)(?: el)? modo (?:de )?voz", "end"],
];
const FIXED = SENTENCES.map(([pattern, spoken]) => [heard(pattern), spoken] as const);

const firstOf = (patterns: readonly RegExp[], said: string) => { for (const pattern of patterns) { const found = pattern.exec(said); if (found) return found; } return undefined; };
const TODAY = /^(?:today|hoje|днес|aujourd hui|heute|oggi|hoy)$/, TOMORROW = /^(?:tomorrow|amanha|утре|demain|morgen|domani|manana)$/;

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
  // The same words can be read in more than one language, and what is left as the name differs then.
  const wanted = TO_PAGE.flatMap(pattern => pattern.exec(said)?.[1] ?? []), called = wanted.length ? wanted : [said];
  if (called.some(name => TODAY.test(name))) return onCalendar ? step({ do: "calendar", day: dayFrom(0) }) : wanted.length ? step({ do: "go", page: "today" }) : undefined;
  if (onCalendar && called.some(name => TOMORROW.test(name))) return step({ do: "calendar", day: dayFrom(1) });
  const mode = MODES[said] ?? called.map(name => MODES[name]).find(Boolean);
  if (mode) return step(mode);
  const nth = NTH.exec(said);
  if (nth?.[1]) return step({ do: "open", at: FIRSTS[nth[1]] ?? 1 });
  const fixed = FIXED.find(([pattern]) => pattern.test(said));
  if (fixed) return fixed[1];
  const own = Object.entries(names).find(([, label]) => called.includes(plain(label)))?.[0] as ScreenPage | undefined;
  const page = own ?? PAGE_NAMES.find(([word]) => called.includes(word))?.[1];
  if (page) return step({ do: "go", page });
  const looks = LOOK.map(pattern => pattern.exec(said)?.[1]);
  const theme = START_THEMES.find(look => looks.includes(plain(look)));
  if (theme && said !== "flat") return step({ do: "look", theme });
  const mail = firstOf(NEW_MAIL, said);
  if (mail) return { steps: [{ do: "write", draft: "mail", ...(mail[1] ? { to: mail[1] } : {}) }], ...(mail[1] ? { dictate: true } : {}) };
  const forward = firstOf(FORWARD, said);
  if (forward) return { steps: [{ do: "write", draft: "forward", ...(forward[1] ? { to: forward[1] } : {}) }] };
  const open = OPEN.exec(said);
  return open?.[1] && open[1].split(" ").length <= 8 ? step({ do: "open", what: open[1] }) : undefined;
}

/** Says that a button is meant. What follows is what it is called. */
const PRESS: readonly (readonly [string, boolean?])[] = [
  ["(?:press|click|tap|hit|push|select|choose|pick|toggle)(?: on)?|(?:apertar|aperte|aperta|clicar|clique|clica|tocar|toque|toca|escolher|escolha|escolhe|selecionar|selecione|seleciona)(?: em| no| na)?|(?:натисни|кликни|цъкни|избери)(?: на| върху)?" +
    "|(?:appuie|appuyer|appuyez|clique|cliquer|cliquez|touche|choisis|choisir|selectionne|selectionner)(?: sur)?|(?:drucke|drucken|klick|klicke|klicken|tippe|tippen|wahle|wahlen)(?: sie)?(?: auf)?" +
    "|(?:premi|premere|clicca|cliccare|fai clic|scegli)(?: su| sul| sulla| sullo| sull)?|(?:pulsa|pulsar|presiona|haz clic|elige|escoge|selecciona)(?: en)?"],
  ["(?:filter|show(?: me)?|see|view|list)(?: by| for| to)?(?: only| just| all)?|only(?: show)?(?: me)?|just(?: show)?(?: me)?|(?:filtrar|filtre|filtra|mostrar|mostre|mostra|ver)(?: por)?(?: so| somente| apenas)?|(?:so|somente|apenas)|(?:филтрираи|покажи(?: ми)?)(?: по)?(?: само)?|само" +
    "|(?:filtre|filtrer|affiche|montre|voir)(?: moi)?(?: par)?(?: seulement| uniquement)?|n affiche que|seulement|uniquement|(?:filtere|filtern|zeig|zeige)(?: mir)?(?: nach)?(?: nur)?|nur" +
    "|(?:filtra|mostra|mostrami|vedi)(?: per)?(?: solo| soltanto)?|soltanto|(?:filtra|muestra|muestrame|ver)(?: por)?(?: solo| solamente)?|solo", true],
  ["turn on|switch on|enable|check|tick|ligar|ligue|liga|ativar|ative|ativa|marcar|marque|включи|пусни|отметни|activer|activez|active (?:le|la|les|l)|coche|cocher|aktiviere|aktivieren|attiva|attivare|spunta|activa|activar|marca", true],
  ["turn off|switch off|disable|uncheck|untick|(?:stop|remove|clear)(?: filtering| showing)?(?: by| the)?|desligar|desligue|desliga|desativar|desative|desativa|desmarcar|desmarque|изключи|спри|махни|desactive|desactiver|decoche|decocher|enleve|deaktiviere|deaktivieren|entferne|disattiva|disattivare|togli|desactiva|desactivar|quita", false],
];
const PRESSES = [...PRESS.map(([pattern, on]) => [heard(`(?:${pattern}) (.+)`), on] as const),
  // German says it around the name: “schalte Ganztägig ein”, “Ganztägig ausschalten”.
  [heard("schalte?(?: sie)? (.+) (?:ein|an)"), true], [heard("schalte?(?: sie)? (.+) aus"), false], [heard("(.+) (?:einschalten|anschalten)"), true], [heard("(.+) ausschalten"), false]] as const;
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
  ["send|send it|send this|send (?:the |this )?(?:message|email|reply)|enviar|envie|enviar (?:a )?mensagem|enviar (?:o )?(?:email|e mail)|изпрати|изпрати го|изпрати (?:писмото|имеила|съобщението)" +
    "|envoie|envoyer|envoie le|envoie la|(?:envoie|envoyer) (?:le |la |l |ce )?(?:message|e mail|email|mail|courriel|reponse)|senden|absenden|abschicken|sende es|schick es ab|(?:nachricht|e mail|mail|antwort) (?:senden|abschicken)|sende die (?:nachricht|e mail|mail|antwort)" +
    "|invia|inviare|invialo|inviala|invia (?:il |l |la )?(?:messaggio|email|e mail|mail|risposta)|envia|envialo|envia(?:r)? (?:el |la )?(?:mensaje|correo|respuesta)", "send"],
  ["(?:stop|end|finish) (?:dictating|dictation)|thats all|that s all|that is all|parar de ditar|parar ditado|e so isso|isso e tudo|спри диктовката|край на диктовката|това е всичко|c est tout|(?:arrete|arreter|termine|terminer) (?:la dictee|de dicter)|fin de la dictee|das wars|das war s|das war es|das ist alles|diktat beenden|ende des diktats|e tutto|questo e tutto|(?:termina|ferma) (?:la )?dettatura|fine dettatura|eso es todo|es todo|(?:termina|terminar|para) (?:el |de )?(?:dictado|dictar)|fin del dictado", "stop"],
  ["scratch that|delete that|undo|undo that|take that back|apague isso|apaga isso|desfazer|desfaz|изтрии това|отмени|efface ca|efface cela|supprime ca|annule|annule ca|streich das|streiche das|losch das|losche das|ruckgangig|mach das ruckgangig|cancella questo|cancella|annulla|borra eso|borra esto|borralo|deshacer|deshaz|deshaz eso", "scratch"],
  ["new line|next line|nova linha|нов ред|на нов ред|a la ligne|nouvelle ligne|neue zeile|nachste zeile|a capo|nuova riga|nueva linea|linea nueva", "line"],
  ["new paragraph|next paragraph|novo paragrafo|нов абзац|nouveau paragraphe|neuer absatz|nuovo paragrafo|nuevo parrafo|parrafo nuevo|punto y aparte", "paragraph"],
] as const).map(([pattern, what]) => [heard(pattern), what]);
const SUBJECT = /^(?:the )?(?:subject|assunto|тема|objet|betreff|oggetto|asunto)(?: is|\s?:|,)?\s+(?!to\b)(.+)$/iu;

/** While someone dictates, only these few are not written down. */
export function dictated(text: string): Dictated {
  const said = plain(text), control = CONTROLS.find(([pattern]) => pattern.test(said));
  if (control) return { do: control[1] };
  const subject = SUBJECT.exec(text.trim())?.[1];
  return subject ? { do: "subject", words: subject.replace(/[.]+$/, "") } : { do: "write", words: text.trim() };
}
