import { arr, obj, oneOf } from "@earendil-works/pi-schema";
import type { ToolSpec } from "../core/tools.ts";

// These hints affect discovery only. Unclassified tools stay visible, and the
// runtime still checks the original ToolSpec and live policy on every call.
const groups = [
  ["documents", /^create_(document|presentation|spreadsheet)$/, /document|report|word\b|docx|pdf|present|slides?|deck|ppt|planilha|spreadsheet|excel|xlsx|workbook|relatóri|apresenta|документ|презента|таблиц/iu],
  ["pdf_forms", /^(inspect|fill)_pdf_form$/, /\bforms?\b|formul|pdf|preench|blank|signature|формуляр|попъл/iu],
  ["notes", /^notes_/, /\bnotes?\b|obsidian|to[ -]?do\b|checklist|notas?\b|anota|tarefas?|бележ|задач/iu],
  ["schedules", /^schedules_/, /schedul|recurr|remind|every|daily|weekly|agend|lembr|diari|todo dia|напом|плани|всяк/iu],
  ["memory_map", /^(inspect_memory_map|update_memory_map|forget)$/, /memor|memór|forget|knowledge map|esque|mapa|памет|забрав/iu],
  ["media", /^(create_podcast|show_visual)$/, /podcast|visual|graph|chart|diagram|plot|gráfic|painel|dashboard|подкаст|диаграм|график/iu],
  ["code", /^(run_code|web_request)$/, /code|script|api\b|http|program|calcul|comput|python|código|код|изчисл/iu],
  ["mail", /^(imap|icloud|proton|yahoo)_mail_/, /mail|inbox|message|send|reply|draft|attach|mensag|envi|anexo|почт|писм|имейл/iu],
  ["calendar", /^(mac|icloud|caldav)_calendar_/, /calendar|calendá|meeting|event|schedule|agenda|\bbook\b|availability|reuni|compromisso|календар|срещ/iu],
] as const;

function groupFor(name: string) {
  return groups.find(([, pattern]) => pattern.test(name))?.[0];
}

export class ToolCatalog {
  private readonly loaded = new Set<string>();

  constructor(request: string) {
    for (const [group, , hint] of groups) if (hint.test(request)) this.loaded.add(group);
  }

  // Rebuild from the already filtered registry on refresh. Never retain a
  // provider's tool object across account, plugin or permission changes.
  install(specs: Map<string, ToolSpec>) {
    if (specs.has("load_tools")) throw new Error("Reserved tool name: load_tools");
    const available = new Map<string, string[]>();
    for (const name of specs.keys()) {
      const group = groupFor(name);
      if (!group || this.loaded.has(group)) continue;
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
    const group = groupFor(name);
    return !group || this.loaded.has(group);
  }
}
