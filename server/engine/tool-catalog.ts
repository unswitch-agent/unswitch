import { arr, obj, oneOf } from "@earendil-works/pi-schema";
import type { ToolSpec } from "../core/tools.ts";

// These hints affect discovery only. Unclassified tools stay visible, and the
// runtime still checks the original ToolSpec and live policy on every call.
type ToolGroup = readonly [name: string, pattern: RegExp, hint: RegExp];

const BASE_GROUPS: readonly ToolGroup[] = [
  ["documents", /^create_(document|presentation|spreadsheet)$/, /document|report|word\b|docx|pdf|present|slides?|deck|ppt|planilha|spreadsheet|excel|xlsx|workbook|relatóri|apresenta|документ|презента|таблиц/iu],
  ["pdf_forms", /^(inspect|fill)_pdf_form$/, /\bforms?\b|formul|pdf|preench|blank|signature|формуляр|попъл/iu],
  ["notes", /^notes_/, /\bnotes?\b|obsidian|to[ -]?do\b|checklist|notas?\b|anota|tarefas?|бележ|задач/iu],
  ["tiles", /^tile_/, /\btiles?\b|tile_|\b(?:start|home) ?(?:page|screen)\b|\btabs?\b|dashboard|\bpin\b|to[ -]?dos?\b|\btasks?\b|\binbox\b|\bcalendar\b|kanban|keep .{0,40}(?:in view|up to date)|\bbloco|mosaico|\binício\b|página inicial|\babas?\b|tarefas?|caixa de entrada|calend[áa]rio|плочк|начал\p{L}+ (?:страниц|екран)|раздел|задач|календар|входящ/iu],
  ["schedules", /^schedules_/, /schedul|recurr|remind|every|daily|weekly|agend|lembr|diari|todo dia|напом|плани|всяк/iu],
  ["memory_map", /^(inspect_memory_map|update_memory_map|forget|remember|suggest_memory)$/, /memor|memór|forget|remember|preference|prefer|knowledge map|esque|mapa|lembr|памет|забрав|запомн/iu],
  ["today", /^today_(list|create_goal|update_goal)$/, /\btoday\b|brief(?:ing)?|\bgoals?\b|follow[- ]?up|hoje|meta|днес|цел/iu],
  ["files_archive", /^search_(chats|saved_files|tool_output)$/, /earlier|previous|last time|history|past chat|saved file|anterior|passad|предиш|архив/iu],
  ["media", /^(create_podcast|show_visual)$/, /podcast|visual|graph|chart|diagram|plot|gráfic|painel|dashboard|подкаст|диаграм|график/iu],
  ["skill_review", /^skill_save$/, /\bskills?\b|habilidade|умени/iu],
  ["code", /^(run_code|web_request)$/, /code|script|api\b|http|program|calcul|comput|python|código|код|изчисл/iu],
  ["hosted_browser", /^browser_(?!open$)/, /\bbrowser|click|log ?in|sign ?in|navega|clic|acess[ae] |entrar|entra |браузър|кликни|влез|вход/iu],
  ["mail", /^(imap|icloud|proton|yahoo)_mail_/, /mail|inbox|message|send|reply|draft|attach|mensag|envi|anexo|почт|писм|имейл/iu],
  ["calendar", /^(mac|icloud|caldav)_calendar_/, /calendar|calendá|meeting|event|schedule|agenda|\bbook\b|availability|reuni|compromisso|календар|срещ/iu],
];

const LOCAL_GROUPS: readonly ToolGroup[] = [
  ["documents", /^create_(document|presentation|spreadsheet)$/, /document|report|word\b|docx|pdf|present|slides?|deck|ppt|planilha|spreadsheet|excel|xlsx|workbook|relatóri|apresenta|документ|презента|таблиц/iu],
  ["pdf_forms", /^(inspect|fill)_pdf_form$/, /\bforms?\b|formul|pdf|preench|blank|signature|формуляр|попъл/iu],
  ["notes", /^notes_/, /\bnotes?\b|obsidian|to[ -]?do\b|checklist|notas?\b|anota|tarefas?|бележ|задач/iu],
  ["tiles", /^tile_/, /\btiles?\b|tile_|\b(?:start|home) ?(?:page|screen)\b|\btabs?\b|dashboard|\bpin\b|to[ -]?dos?\b|\btasks?\b|\binbox\b|\bcalendar\b|kanban|keep .{0,40}(?:in view|up to date)|\bbloco|mosaico|\binício\b|página inicial|\babas?\b|tarefas?|caixa de entrada|calend[áa]rio|плочк|начал\p{L}+ (?:страниц|екран)|раздел|задач|календар|входящ/iu],
  ["schedules", /^schedules_/, /schedul|recurr|remind|every|daily|weekly|agend|lembr|diari|todo dia|напом|плани|всяк/iu],
  ["memory_map", /^(inspect_memory_map|update_memory_map|forget|remember|suggest_memory)$/, /memor|memór|forget|remember|preference|prefer|knowledge map|esque|mapa|lembr|памет|забрав|запомн/iu],
  ["media", /^(create_podcast|show_visual)$/, /podcast|visual|graph|chart|diagram|plot|gráfic|painel|dashboard|подкаст|диаграм|график/iu],
  ["skill_review", /^skill_save$/, /\bskills?\b|habilidade|умени/iu],
  ["code", /^(run_code|web_request)$/, /code|script|api\b|http|program|calcul|comput|python|código|код|изчисл/iu],
  ["hosted_browser", /^browser_(?!open$)/, /\bbrowser|click|log ?in|sign ?in|navega|clic|acess[ae] |entrar|entra |браузър|кликни|влез|вход/iu],
  ["mail", /^(imap|icloud|proton|yahoo)_mail_(search|read|list_folders)$/, /mail|inbox|message|email|unread|mensag|почт|писм|имейл/iu],
  ["mail_actions", /^(imap|icloud|proton|yahoo)_mail_(send|draft|update_message|delete_message|read_attachments|download_attachment)$/, /send|reply|draft|delete|trash|archive|move|star|mark|attach|envi|respond|rascunh|apag|exclu|anexo|изпрат|отговор|чернов|изтри|прикач/iu],
  ["calendar", /^(mac|icloud|caldav)_calendar_/, /calendar|calendá|meeting|event|schedule|agenda|\bbook\b|availability|reuni|compromisso|календар|срещ/iu],
];

/** The same hints in French, German, Italian and Spanish. A group shown for nothing costs little, and a missing one costs a step. */
const MORE_HINTS: Readonly<Record<string, RegExp>> = {
  documents: /rapport|pr[ée]sentation|diapo|tableur|feuille de calcul|classeur|dokument|bericht|pr[äa]sentation|folien|tabelle|relazione|presentazione|foglio|documento|informe|presentaci[óo]n|diapositiva|hoja de c[áa]lculo/iu,
  pdf_forms: /formulaire|remplir|ausf[üu]llen|modul[oi]\b|compila|rellen/iu,
  notes: /notiz|[àa] faire|t[âa]ches?\b|aufgabe|appunt|attivit[àa]|cose da fare|tarea|pendiente/iu,
  tiles: /\btuiles?\b|accueil|onglet|t[âa]ches?\b|bo[îi]te de r[ée]ception|calendrier|agenda|kachel|startseite|aufgabe|posteingang|kalender|riquadr|pagina iniziale|\binizio\b|scheda|attivit[àa]|posta in arrivo|calendario|mosaico|\binicio\b|pesta[ñn]a|tarea|bandeja de entrada/iu,
  schedules: /planifi|programm|rappel|chaque|tous les|toutes les|quotidien|hebdo|jeden|jede |t[äa]glich|w[öo]chentlich|geplant|erinner|pianific|promemoria|ricord|ogni|settiman|programa|recu[ée]rda|recordatorio|cada|todos los|todas las|semanal/iu,
  memory_map: /m[ée]moire|oubli|souvien|retien|rappelle-toi|pr[ée]f[èée]r|vergiss|vergess|merk|ged[äa]chtnis|bevorzug|dimentic|ricord|preferi|olvid|recu[ée]rd|prefier/iu,
  today: /aujourd|objectif|suivi|heute|\bziele?\b|\boggi\b|obiettiv|\bhoy\b|objetivo/iu,
  files_archive: /pr[ée]c[ée]dent|derni[èe]re fois|historique|vorherig|letztes mal|fr[üu]her|verlauf|precedent|ultima volta|cronologia|[úu]ltima vez|historial/iu,
  media: /graphique|sch[ée]ma|diagramm|schaubild|grafik|grafic|gr[áa]fic|p[óo]dcast/iu,
  skill_review: /comp[ée]tence|f[äa]higkeit|abilit[àa]|habilidad/iu,
  code: /programme|berechn|rechne|programmier|programma|codice|c[óo]digo|programa/iu,
  hosted_browser: /navigat(?:eur|ore)|navegador|connecte|klick|anmeld|einlogg|accedi|inicia[r]? sesi[óo]n/iu,
  mail: /courriel|courrier|bo[îi]te de r[ée]ception|envo[iy]|r[ée]pon|brouillon|pi[èe]ces? jointe|nachricht|posteingang|\bpost\b|send|antwort|entwurf|anhang|posta\b|messaggi|invi[ao]|rispon|bozza|allegat|correo|mensaje|bandeja|env[íi]|respon|borrador|adjunt/iu,
  mail_actions: /envo[iy]|r[ée]pon|brouillon|supprim|corbeille|archiv|d[ée]plac|pi[èe]ces? jointe|send|antwort|entwurf|l[öo]sch|papierkorb|verschieb|anhang|invi[ao]|rispon|bozza|elimin|cancell|cestino|spost|allegat|env[íi]|respon|borr|papelera|mueve|adjunt/iu,
  calendar: /calendrier|rendez-vous|r[ée]union|[ée]v[ée]nement|disponib|kalender|termin|besprechung|treffen|verf[üu]gbar|calendario|appuntament|riunione|\bevent[oi]\b|\bcitas?\b|reuni[óo]n/iu,
};

export class ToolCatalog {
  private readonly loaded = new Set<string>();
  private readonly revealed = new Set<string>();
  private readonly groups: readonly ToolGroup[];

  constructor(request: string, opts?: { localModel?: boolean }) {
    this.groups = opts?.localModel ? LOCAL_GROUPS : BASE_GROUPS;
    for (const [group, , hint] of this.groups) if (hint.test(request) || MORE_HINTS[group]?.test(request)) this.loaded.add(group);
  }

  groupForTool(name: string): string | undefined {
    return this.groups.find(([, pattern]) => pattern.test(name))?.[0];
  }

  /** An open page needs the whole browser. Called for each tool that ran in this chat. */
  used(name: string) {
    if (name.startsWith("browser_")) this.loaded.add("hosted_browser");
  }

  /** Shows one tool without the rest of its group. True when it was hidden until now. */
  reveal(name: string): boolean {
    if (this.visible(name)) return false;
    this.revealed.add(name);
    return true;
  }

  // Rebuild from the already filtered registry on refresh. Never retain a
  // provider's tool object across account, plugin or permission changes.
  install(specs: Map<string, ToolSpec>) {
    if (specs.has("load_tools")) throw new Error("Reserved tool name: load_tools");
    const available = new Map<string, string[]>();
    for (const name of specs.keys()) {
      const group = this.groupForTool(name);
      if (!group || this.visible(name)) continue;
      const names = available.get(group) ?? [];
      names.push(name);
      available.set(group, names);
    }
    if (!available.size) return;
    const index = [...available].map(([group, names]) => group + ": " + names.join(", ")).join("; ");
    specs.set("load_tools", {
      name: "load_tools", scheduledConnector: "skills", label: "Load tools",
      description: "Before calling a missing tool, load its group. No action is executed. " + index,
      parameters: obj({ groups: arr(oneOf([...available.keys()])) }),
      readsPrivateData: false, readsUntrustedExternal: false,
      running: () => "Loading tools",
      run: ({ groups: selected }) => {
        if (!Array.isArray(selected) || !selected.length || selected.some(key => !available.has(key))) {
          return { isError: true, summary: "Unknown tool group", text: "Choose one or more listed groups." };
        }
        for (const key of selected) this.loaded.add(key);
        return { summary: "Loaded tools", text: "Tools loaded. Use their definitions to continue." };
      },
    });
  }

  visible(name: string) {
    const group = this.groupForTool(name);
    return !group || this.loaded.has(group) || this.revealed.has(name);
  }

  stats(allNames: Iterable<string>) {
    let totalSpecs = 0;
    let visibleSpecs = 0;
    const deferredGroups = new Set<string>();
    for (const name of allNames) {
      totalSpecs++;
      if (this.visible(name)) {
        visibleSpecs++;
      } else {
        const g = this.groupForTool(name);
        if (g) deferredGroups.add(g);
      }
    }
    return {
      totalSpecs,
      visibleSpecs,
      deferredSpecs: totalSpecs - visibleSpecs,
      deferredGroups: [...deferredGroups],
      loadedGroups: [...this.loaded],
    };
  }
}
