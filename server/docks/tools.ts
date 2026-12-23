// The assistant's five Canvas tools, and the panel option they add to the tools that make charts and documents.
// They work only in a conversation with a person present and only on the dock linked to it. Notes and uploaded files
// are never read here: these tools return references for the existing read tools.
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { formatMinor, optionCosts, selectedCost, type CostCalculator } from "../../shared/cost-calculator.ts";
import { DOCK_SIDES, groupsOf } from "../../shared/dock-layout.ts";
import type { Dock, DockChange, DockPanel, DockSummary } from "../../shared/docks.ts";
import { translator } from "../../shared/messages.ts";
import { isRecord } from "../../shared/record.ts";
import type { Artifact, ArtifactKind } from "../../shared/types.ts";
import { readRoom } from "../core/read-budget.ts";
import { registerToolProvider, type ToolContext, type ToolOutcome, type ToolSpec } from "../core/tools.ts";
import { copiedEvidence } from "../disclosure/model-transfer.ts";
import { SAVED_FILES, savedExcerpt, savedFileInScope } from "../files/saved-scope.ts";
import { readNoteAsync } from "../notes/store.ts";
import { wrapUntrusted } from "../security/untrusted-text.ts";
import { user } from "../store/db.ts";
import { isEditing } from "./editing.ts";
import { changeDock, checkChanges, copyDock, createDock, dockForChat, DockError, listDocks, parseChanges, parseNewPanel, readDock } from "./store.ts";

const CALCULATOR = obj({
  title: str(), currency: str({ description: "Three-letter code, such as EUR." }),
  quantity: obj({ label: str({ description: "What is counted, such as Guests." }), min: int(), max: int(), step: int(), value: int() }),
  budgetMinor: opt(int({ description: "Budget in the currency's smallest unit, such as cents." })),
  selected: str({ description: "ID of the chosen option." }),
  options: arr(obj({ id: str({ description: "Short ID, such as garden." }), label: str(),
    items: arr(obj({ label: str(), kind: oneOf(["fixed", "perUnit"]), amountMinor: int({ description: "In the smallest unit, such as cents. €26 is 2600." }) })) })),
}, { description: "Compares 1 to 6 options. Each costs its fixed items plus the quantity times its perUnit items. The app does the arithmetic." });

const PANEL = obj({
  type: oneOf(["note", "file", "calculator"]),
  path: opt(str({ description: "For a note: its path from notes_list, such as Trips/Lisbon.md. The note must exist." })),
  file_id: opt(str({ description: "For type file, which covers anything saved in Files: documents, spreadsheets, presentations, charts and other visuals, recordings, pictures and videos. Use the ID returned by the tool that made it." })),
  calculator: opt(CALCULATOR),
});

const CANVAS = "canvas";
const EARLIER_CHATS = "search_chats";

const failed = (status: string, message: string): ToolOutcome => ({ isError: true, summary: message, text: `Status: ${status}. ${message}` });
const nameOf = (panel: DockPanel) => panel.type === "calculator" ? panel.calculator.title : panel.type === "note" ? panel.path?.split("/").at(-1)?.replace(/\.md$/i, "") : undefined;

/** What the assistant can make again, and the tool that makes it. Other files can only be swapped for another file. */
const MAKERS = new Map<ArtifactKind, string>([["visual", "show_visual"], ["document", "create_document"], ["spreadsheet", "create_spreadsheet"], ["presentation", "create_presentation"]]);

/** Turns a refused change into a status the assistant can act on. Anything unexpected still fails the call. */
async function outcome(ctx: ToolContext, work: () => ToolOutcome | Promise<ToolOutcome>): Promise<ToolOutcome> {
  if (ctx.scheduled || ctx.liveDelegation || !user(ctx.userId).settings.canvas) return failed("unavailable", "Canvas works only in a conversation with the person present.");
  try {
    return await work();
  } catch (err) {
    if (err instanceof DockError) return failed(err.status, err.message);
    throw err;
  }
}

function currentDock(ctx: ToolContext): Dock {
  const entry = dockForChat(ctx.userId, ctx.chatId);
  if (!entry) throw new DockError("unavailable", "This conversation has no dock yet. Create one with dock_open.");
  return readDock(ctx.userId, entry.id);
}

function visiblePanel(dock: Dock, id: unknown): DockPanel {
  const panel = dock.panels.find(item => item.id === id && !item.hidden);
  if (!panel) throw new DockError("unavailable", "That panel is not in this dock, or it is hidden from you.");
  return panel;
}

const costs = (calculator: CostCalculator, locale: string) => optionCosts(calculator).map(({ id, totalMinor, leftMinor }) => ({
  id, total: formatMinor(totalMinor, calculator.currency, locale),
  ...(leftMinor === undefined ? {} : { budgetLeft: formatMinor(leftMinor, calculator.currency, locale) }),
}));

/** The same rules as search_saved_files, and a conversation's own files are always its own. */
const readable = (ctx: ToolContext, file: Artifact) =>
  savedFileInScope(user(ctx.userId), ctx, file) && (file.chatId === ctx.chatId || ctx.memoryAllowed);

/** Whether the conversation already counts as holding something from this source, which decides what may be sent to a model. */
const recorded = (ctx: ToolContext, source: string) =>
  user(ctx.userId).chats.find(chat => chat.id === ctx.chatId)?.privateSources?.includes(source) === true;

/** The file in a panel, or why the assistant can't be told what it is. */
function fileIn(ctx: ToolContext, panel: DockPanel): { file?: Artifact; withheld?: string } {
  const file = panel.type === "file" ? user(ctx.userId).artifacts.find(item => item.id === panel.artifactId) : undefined;
  if (!file) return {};
  if (!readable(ctx, file)) {
    return { withheld: "This file belongs to a conversation that can't be read from here, so its name and contents are left out. Tell the person if the request needs it." };
  }
  // Sources are recorded before a call starts, so a file that arrived during this one waits for the next.
  if (file.chatId !== ctx.chatId && !recorded(ctx, SAVED_FILES)) return { withheld: "This file was just added. Read the dock again to see it." };
  return { file };
}

const fileIds = (items: unknown): unknown[] => (Array.isArray(items) ? items : []).flatMap((item: unknown) =>
  isRecord(item) ? [item.file_id, ...(isRecord(item.panel) ? [item.panel.file_id] : [])] : []);

/** What a call that describes this dock can return, including files the call is about to put there. */
function sourcesHere(ctx: ToolContext, adding?: unknown): string[] {
  const entry = dockForChat(ctx.userId, ctx.chatId);
  const shown = entry ? readDock(ctx.userId, entry.id).panels.flatMap(panel => panel.type === "file" && !panel.hidden ? [panel.artifactId] : []) : [];
  const ids = new Set<unknown>([...shown, ...fileIds(adding)]);
  const elsewhere = user(ctx.userId).artifacts.some(file => ids.has(file.id) && file.chatId !== ctx.chatId && readable(ctx, file));
  return elsewhere ? [SAVED_FILES, CANVAS] : [CANVAS];
}

/**
 * This conversation's own dock, and the project's others where earlier chats can be searched too. A dock is
 * often named after its chat, so the name stays away when the chat's title would.
 */
function docksInReach(ctx: ToolContext): DockSummary[] {
  const state = user(ctx.userId);
  const projectId = state.chats.find(chat => chat.id === ctx.chatId)?.projectId ?? null;
  const madeFrom = new Map(state.docks?.map(({ id, chatId }) => [id, state.chats.find(chat => chat.id === chatId)]));
  return listDocks(ctx.userId).filter(({ id, chatId, projectId: home }) => {
    if (home !== projectId) return false;
    const chat = madeFrom.get(id);
    return chatId === ctx.chatId || (ctx.memoryAllowed && (!chat || (!chat.memoryPaused && chat.projectId === projectId)));
  });
}

/** What something the assistant made was made from, so a change starts from exactly what is on screen. */
function sourceOf({ kind, title, visual, markdown, columns, rows, slides, presentation }: Artifact) {
  if (kind === "visual") return visual;
  if (kind === "document") return { title, markdown };
  if (kind === "presentation") {
    const { customTheme, showSlideNumbers, ...rest } = presentation ?? {};
    const { headingFont, bodyFont, ...colors } = customTheme ?? {};
    // Named as create_presentation takes them.
    return { title, ...rest, show_slide_numbers: showSlideNumbers, ...(customTheme ? { custom_theme: { ...colors, heading_font: headingFont, body_font: bodyFont } } : {}), slides };
  }
  return { title, columns, rows, note: "Cells that start with = are formulas. Leave those cells blank in rows and pass them in formulas. Number formats are not listed here, so set them again." };
}

/** One panel in full. */
function readPanel(ctx: ToolContext, dock: Dock, panel: DockPanel): ToolOutcome {
  const state = user(ctx.userId);
  const body = describe(ctx, dock, panel);
  const { file } = fileIn(ctx, panel);
  const summary = `Read ${nameOf(panel) ?? file?.title ?? "a panel"}`;
  const reply = (value: object) => wrapUntrusted("canvas", JSON.stringify(value, null, 1), "the person's Canvas dock");
  if (!file || !MAKERS.has(file.kind)) return { text: reply(body), summary };
  const text = reply({ ...body, source: sourceOf(file) });
  if (text.length > readRoom(ctx)) return { text: `${reply(body)}\n\nIts source is too long to return at once. Read it with search_saved_files and its file_id.`, summary };
  return { text, summary, paged: true, copiedEvidence: copiedEvidence([savedExcerpt(state, file.chatId, text)]) };
}

/** What a panel shows, as references. Note text is left to the tools that check access to it. */
function describe(ctx: ToolContext, dock: Dock, panel: DockPanel) {
  const { locale } = user(ctx.userId).settings;
  const base = { panel_id: panel.id, type: panel.type, revision: panel.revision, ...(isEditing(dock.id, panel.id) ? { being_edited: true } : {}) };
  if (panel.type === "note") return { ...base, path: panel.path, change_with: "notes_write" };
  if (panel.type === "file") {
    const { file, withheld } = fileIn(ctx, panel);
    if (withheld) return { ...base, note: withheld };
    const maker = file && MAKERS.get(file.kind);
    return { ...base, file_id: file?.id ?? null, ...(file ? { title: file.title, shows: file.kind } : {}), ...(maker ? { change_with: `${maker} with this panel_id` } : {}) };
  }
  return panel.type === "calculator" ? { ...base, calculator: panel.calculator, results: costs(panel.calculator, locale), change_with: "dock_update set for its quantity or option, dock_calculator for the rest" } : base;
}

function overview(ctx: ToolContext, dock: Dock): string {
  const hidden = dock.panels.filter(panel => panel.hidden).length;
  const shown = new Set(dock.panels.filter(panel => !panel.hidden).map(panel => panel.id));
  const body = {
    dock_id: dock.id, name: dock.name, layout_revision: dock.layoutRevision,
    in_front: groupsOf(dock.layout).map(group => group.active).filter(id => shown.has(id)),
    panels: dock.panels.filter(panel => shown.has(panel.id)).map(panel => describe(ctx, dock, panel)),
    ...(hidden ? { hidden_panels: hidden } : {}),
  };
  return wrapUntrusted("canvas", JSON.stringify(body, null, 1), "the person's Canvas dock") +
    (hidden ? `\n\nThe person has hidden ${hidden} panel${hidden === 1 ? "" : "s"} from you. Say so if the request needs one, and don't look for its contents another way.` : "");
}

function panelInput(value: unknown) {
  if (!isRecord(value)) return parseNewPanel(value);
  const { type, path, file_id: artifactId, calculator } = value;
  return parseNewPanel(type === "note" ? { type, path } : type === "file" ? { type, artifactId } : { type, calculator });
}

const changesIn = ({ changes }: { changes?: unknown }) => parseChanges(Array.isArray(changes) ? changes.map((change: unknown) => {
  if (!isRecord(change)) return change;
  const { panel_id: panelId, panel, file_id: artifactId, ...rest } = change;
  return { ...rest, panelId, ...(rest.op === "show" ? { op: "point", artifactId } : {}), ...(panel === undefined ? {} : { panel: panelInput(panel) }) };
}) : undefined);

/**
 * Closing or rewriting a calculator loses it, because no other copy exists. Notes and files outlive their panels.
 * Everything is checked here first, so no card appears for a change that would be refused.
 */
function calculatorChange(args: Record<string, unknown>, ctx: ToolContext) {
  const dock = currentDock(ctx);
  const panel = visiblePanel(dock, args.panel_id);
  if (panel.type !== "calculator") throw new DockError("invalid", `That panel shows a ${panel.type}, not a calculator.`);
  if (panel.revision !== args.revision) throw new DockError("stale", "That calculator changed. Read it again.");
  const [change] = parseChanges([args.action === "close" ? { op: "close", panelId: panel.id }
    : { op: "set", panelId: panel.id, revision: panel.revision, calculator: args.calculator ?? null }]);
  if (!change) throw new DockError("invalid", "Say whether to replace or close the calculator.");
  const input = { changes: [change], layoutRevision: dock.layoutRevision };
  checkChanges(ctx.userId, dock.id, input, "assistant");
  return { dock, input, now: panel.calculator, next: change.op === "set" ? change.calculator : undefined };
}

const losesCalculator = (dock: Dock, change: DockChange) => change.op === "set" ? change.calculator !== undefined
  : change.op === "close" && dock.panels.some(panel => panel.id === change.panelId && panel.type === "calculator" && !panel.hidden);

/** An assistant can only open a note that exists, so a wrong path is caught here and not shown as an empty panel. */
async function checkNotes(userId: string, panels: ReturnType<typeof panelInput>[]) {
  for (const panel of panels) {
    if (panel.type !== "note" || !panel.path) continue;
    try {
      await readNoteAsync(userId, panel.path);
    } catch {
      throw new DockError("unavailable", `There is no note at ${panel.path}. Create it with notes_write first, or check notes_list.`);
    }
  }
}

const PANEL_ID = str({ description: "Only to change what a dock panel already shows: its panel_id. Read that panel with dock_read first and send the complete new version. " +
  "It replaces the old one in the panel, not in the chat, and the person can go back. Leave out for something new." });

/** Adds `panel_id` to a tool that makes a file. The file itself is new each time, so nothing already approved or sent can change. */
function intoPanel(spec: ToolSpec, kind: ArtifactKind): ToolSpec {
  const { parameters } = spec;
  if (!("properties" in parameters) || !isRecord(parameters.properties)) return spec;
  return {
    ...spec,
    parameters: { ...parameters, properties: { ...parameters.properties, panel_id: PANEL_ID } },
    run: (input, ctx, signal) => {
      const { panel_id: id, ...args } = isRecord(input) ? input : {};
      if (!id) return spec.run(args, ctx, signal);
      return outcome(ctx, async () => {
        const dock = currentDock(ctx);
        const panel = visiblePanel(dock, id);
        const { file, withheld } = fileIn(ctx, panel);
        if (withheld) throw new DockError("unavailable", withheld);
        if (panel.type !== "file" || (file && file.kind !== kind)) {
          throw new DockError("invalid", `That panel shows a ${file?.kind ?? panel.type}. Read the dock again and use the tool in its change_with.`);
        }
        const made = await spec.run(kind === "document" && !args.format && file ? { ...args, format: /\.pdf$/i.test(file.title) ? "pdf" : "docx" } : args, ctx, signal);
        const { artifactId } = made;
        if (made.isError || !artifactId) return made;
        try {
          const now = visiblePanel(currentDock(ctx), id);
          if (now.type !== "file" || now.artifactId !== panel.artifactId) throw new DockError("stale", "The person put something else in that panel.");
          changeDock(ctx.userId, dock.id, { changes: [{ op: "point", panelId: panel.id, artifactId }] }, "assistant");
        } catch (err) {
          if (!(err instanceof DockError)) throw err;
          return { ...made, text: `Status: ${err.status}. ${err.message} The panel was left alone and the new version is in the chat instead. Say so.\n\n${made.text}` };
        }
        return { ...made, panel: { dockId: dock.id, panelId: panel.id },
          text: `Status: ok. Panel ${panel.id} now shows this version in place of the one before. The chat only has a line about it, so say briefly what changed.\n\n${made.text}` };
      });
    },
  };
}

/** In a conversation with a dock, the tools that make files can also change what a panel shows. */
export function withPanels(userId: string, chatId: string | undefined, specs: ToolSpec[]): ToolSpec[] {
  if (!chatId || !user(userId).settings.canvas || !dockForChat(userId, chatId)) return specs;
  const kinds = new Map([...MAKERS].map(([kind, tool]) => [tool, kind]));
  return specs.map(spec => {
    const kind = kinds.get(spec.name);
    return kind ? intoPanel(spec, kind) : spec;
  });
}

const BUTTON = "The person can open it with the Open dock button in this reply.";

// A dock's name, its files' titles and a copied calculator can all hold other people's words, so every tool here is marked as reading them.
const TOOLS: ToolSpec[] = [
  {
    name: "dock_open",
    label: "Open a dock",
    app: "canvas",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: (args, ctx) => args?.action === "create" ? sourcesHere(ctx, args.panels) : docksInReach(ctx).some(dock => dock.chatId !== ctx.chatId) ? [EARLIER_CHATS, CANVAS] : [CANVAS],
    description: "Canvas docks are workspaces that show this conversation beside notes, files, charts, recordings and cost calculators. List docks, open one, create one or copy one. " +
      "Creating one from a conversation without a dock links the two, and then dock_read, dock_update, dock_calculator and dock_insert work here. Create a dock only when the person asks for one.",
    parameters: obj({
      action: oneOf(["list", "open", "create", "copy"]),
      dock_id: opt(str({ description: "For open and copy." })),
      name: opt(str({ description: "For create and copy, such as Lisbon trip." })),
      panels: opt(arr(PANEL, { description: "For create: up to seven panels to show beside the conversation." })),
      keep_links: opt(bool({ description: "For copy: point at the same notes and files, so edits reach the originals. Off unless the person asks." })),
    }),
    running: args => args?.action === "list" ? "Checking your docks" : args?.action === "create" ? "Setting up a dock" : args?.action === "copy" ? "Copying a dock" : "Opening a dock",
    run: (args, ctx) => outcome(ctx, async () => {
      const docks = docksInReach(ctx).filter(dock => dock.chatId === ctx.chatId || recorded(ctx, EARLIER_CHATS));
      if (args.action === "list") {
        const mine = docks.map(({ id, name, chatId }) => ({ dock_id: id, name, ...(chatId === ctx.chatId ? { this_conversation: true } : {}) }));
        return { text: (mine.length ? wrapUntrusted("canvas", JSON.stringify(mine), "the person's Canvas docks") : "There are no docks to list here.") +
          (ctx.memoryAllowed ? "" : "\n\nMemory is off or paused for this conversation, so docks from other conversations are not listed."), summary: `Found ${mine.length} dock${mine.length === 1 ? "" : "s"}` };
      }
      if (args.action === "create") {
        const panels = Array.isArray(args.panels) ? args.panels.map(panelInput) : [];
        await checkNotes(ctx.userId, panels);
        const linked = !dockForChat(ctx.userId, ctx.chatId);
        const projectId = user(ctx.userId).chats.find(chat => chat.id === ctx.chatId)?.projectId ?? null;
        const dock = createDock(ctx.userId, { name: String(args.name ?? ""), projectId, panels, ...(linked ? { chatId: ctx.chatId } : {}) });
        return { dockId: dock.id, summary: `Created ${dock.name}`,
          text: linked ? `Status: ok. This conversation is now in the dock. ${BUTTON}\n\n${overview(ctx, dock)}`
            : `Status: ok. Created “${dock.name}” with its own empty conversation, because this one already has a dock. ${BUTTON}` };
      }
      const from = docks.find(dock => dock.id === args.dock_id);
      if (!from) throw new DockError("unavailable", "That dock can't be reached from this conversation. Use action list to see the ones that can.");
      if (args.action === "copy") {
        const dock = copyDock(ctx.userId, from.id, { name: String(args.name ?? ""), keepLinks: args.keep_links === true });
        return { dockId: dock.id, summary: `Copied to ${dock.name}`,
          text: `Status: ok. Copied to “${dock.name}” with its own values and an empty conversation. ` +
            (args.keep_links === true ? "Its panels show the same notes and files, so edits reach the originals. " : "Its note and file panels are empty until the person chooses some. ") +
            BUTTON };
      }
      return { dockId: from.id, summary: `Found ${from.name}`,
        text: from.chatId === ctx.chatId ? `Status: ok. This conversation is in that dock. ${BUTTON}` : `Status: ok. “${from.name}” has its own conversation. ${BUTTON}` };
    }),
  },
  {
    name: "dock_read",
    label: "Read a dock",
    app: "canvas",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: (_args, ctx) => sourcesHere(ctx),
    description: "Read the dock linked to this conversation: its panels, revisions and current calculator values and totals. The person can move a slider at any time, so read again before using a value. " +
      "Each panel's change_with names the tool that changes it. With panel_id it also returns the full source of a chart, document, spreadsheet or presentation. " +
      "For notes and other files it returns the path or ID to use with notes_read, read_chat_file or search_saved_files, which also reads recordings.",
    parameters: obj({ panel_id: opt(str({ description: "Read only this panel, in full. Do this before changing what it shows." })) }),
    running: () => "Looking at the dock",
    run: (args, ctx) => outcome(ctx, () => {
      const dock = currentDock(ctx);
      if (!args.panel_id) return { text: overview(ctx, dock), summary: "Read the dock" };
      return readPanel(ctx, dock, visiblePanel(dock, args.panel_id));
    }),
  },
  {
    name: "dock_update",
    label: "Change a dock",
    app: "canvas",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: (args, ctx) => sourcesHere(ctx, args?.changes),
    description: "Change the dock linked to this conversation. All changes apply together or none do. Pass the revisions from your last dock_read: a stale status means the person changed something, so read again. " +
      "It arranges panels, sets a calculator's quantity and option, and chooses which note or file a panel shows. To edit a note, chart or document itself, use the tool in that panel's change_with. " +
      "Something new you just made already shows in the chat with an Add to dock button, so open it as a panel only when the person asks for it in the dock. Never close or rearrange panels unless asked.",
    parameters: obj({
      layout_revision: opt(int({ description: "Needed to open, move, focus or close panels." })),
      changes: arr(obj({
        op: oneOf(["rename", "open", "move", "focus", "close", "set", "show"], { description: "set changes a calculator's quantity or option. show puts another note or file in a panel that is already open, in the same place." }),
        panel_id: opt(str({ description: "For move, focus, close, set and show." })),
        path: opt(str({ description: "For show, in a note panel: the note's path." })),
        file_id: opt(str({ description: "For show, in a file panel: the file's ID." })),
        name: opt(str({ description: "For rename." })),
        panel: opt(PANEL),
        side: opt(oneOf(DOCK_SIDES, { description: "For open and move: where to put it, or tabs to share a space." })),
        beside: opt(str({ description: "For open and move: the panel it goes next to." })),
        revision: opt(int({ description: "For set: the calculator's revision." })),
        quantity: opt(int({ description: "For set: the new quantity." })),
        selected: opt(str({ description: "For set: ID of the option to choose." })),
      })),
    }),
    running: () => "Updating the dock",
    run: (args, ctx) => outcome(ctx, async () => {
      const dock = currentDock(ctx);
      const changes = changesIn(args);
      if (changes.some(change => losesCalculator(dock, change))) throw new DockError("denied", "Closing or rewriting a calculator needs the person's approval. Use dock_calculator for that.");
      await checkNotes(ctx.userId, changes.flatMap(change => change.op === "open" ? [change.panel] : change.op === "point" && change.path ? [{ type: "note" as const, path: change.path }] : []));
      const { dock: next } = changeDock(ctx.userId, dock.id, { changes, layoutRevision: args.layout_revision }, "assistant");
      return { text: `Status: ok.\n\n${overview(ctx, next)}`, summary: `Updated ${next.name}` };
    }),
  },
  {
    name: "dock_calculator",
    label: "Replace or close a calculator",
    app: "canvas",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    sources: (_args, ctx) => sourcesHere(ctx),
    description: "Replace or close a cost calculator in the dock linked to this conversation. No other copy is kept, so the person is always asked first. To change only its quantity or chosen option, use dock_update set.",
    parameters: obj({
      panel_id: str(),
      revision: int({ description: "The calculator's revision from your last dock_read." }),
      action: oneOf(["replace", "close"]),
      calculator: opt(CALCULATOR),
    }),
    running: args => args?.action === "close" ? "Closing a calculator" : "Changing a calculator",
    review: (args, ctx) => {
      try {
        const { now, next } = calculatorChange(args, ctx);
        const { locale } = user(ctx.userId).settings;
        const t = translator(locale);
        const totals = (calculator: CostCalculator) => optionCosts(calculator).map(({ label, totalMinor }) => `${label} ${formatMinor(totalMinor, calculator.currency, locale)}`).join(", ");
        const fields = [{ label: t("dock.calculatorNow"), value: totals(now), source: "server" as const }];
        return next
          ? { outcome: "ask", request: { kind: "write", app: CANVAS, noAlways: true, oneTimeReason: "ungrantable-action", title: t("dock.replaceCalculator", { title: now.title }),
            fields: [...fields, { label: t("dock.calculatorNew"), value: `${next.title}: ${totals(next)}`, source: "argument" }] } }
          : { outcome: "ask", request: { kind: "delete", app: CANVAS, noAlways: true, oneTimeReason: "destructive-delete", title: t("dock.deleteCalculator", { title: now.title }), fields } };
      } catch (err) {
        if (err instanceof DockError) return { outcome: "refuse", reason: `Status: ${err.status}. ${err.message}`, retryable: true };
        throw err;
      }
    },
    run: (args, ctx) => outcome(ctx, () => {
      const { dock, input, next } = calculatorChange(args, ctx);
      const { dock: after } = changeDock(ctx.userId, dock.id, input, "assistant");
      return { text: `Status: ok.\n\n${overview(ctx, after)}`, summary: next ? `Changed ${next.title}` : "Closed a calculator" };
    }),
  },
  {
    name: "dock_insert",
    label: "Add a result to a note",
    app: "canvas",
    live: true,
    readsPrivateData: true,
    readsUntrustedExternal: true,
    description: "Append one calculator result to a note in the same dock. The app writes the amount from the saved value, so never retype it with notes_write. " +
      "The person reviews the exact text first. If the calculator or note changes while they decide, nothing is written.",
    parameters: obj({
      calculator_panel_id: str(),
      revision: int({ description: "The calculator's revision from your last dock_read." }),
      result: oneOf(["total", "budget_left"]),
      note_panel_id: str(),
    }),
    running: () => "Preparing the text for your note",
    run: (args, ctx, signal) => outcome(ctx, async () => {
      const dock = currentDock(ctx);
      const from = visiblePanel(dock, args.calculator_panel_id);
      const to = visiblePanel(dock, args.note_panel_id);
      if (from.type !== "calculator" || to.type !== "note") throw new DockError("invalid", "Choose a calculator and a note in this dock.");
      if (!to.path) throw new DockError("unavailable", "That note panel is empty. Ask the person to choose a note.");
      if (from.revision !== args.revision) throw new DockError("stale", "The calculator changed. Read it again before adding its result.");
      if (isEditing(dock.id, from.id)) throw new DockError("busy", "The person is still changing the calculator. Try again when they finish.");
      if (isEditing(dock.id, to.id)) throw new DockError("busy", "The note has edits that are not saved yet. Try again in a moment.");
      if (!ctx.appendToNote) throw new DockError("unavailable", "Notes cannot be changed from this conversation.");
      const { locale } = user(ctx.userId).settings;
      const t = translator(locale);
      const { calculator } = from;
      const cost = selectedCost(calculator);
      const amountMinor = args.result === "budget_left" ? cost.leftMinor : cost.totalMinor;
      if (amountMinor === undefined) throw new DockError("invalid", "This calculator has no budget.");
      const amount = formatMinor(amountMinor, calculator.currency, locale);
      const content = t(args.result === "budget_left" ? "dock.noteLeft" : "dock.noteTotal", {
        title: calculator.title, option: cost.label, quantity: `${calculator.quantity.label}: ${calculator.quantity.value}`, amount,
      });
      // Both panels are looked up again after approval, so hiding, closing or changing either one stops the write.
      const source = () => {
        try {
          const now = currentDock(ctx);
          return JSON.stringify([now.id, visiblePanel(now, from.id).revision, visiblePanel(now, to.id).revision, isEditing(now.id, from.id), isEditing(now.id, to.id)]);
        } catch {
          return "gone";
        }
      };
      const before = source();
      const result = await ctx.appendToNote({ path: to.path, content, source }, signal);
      if (!result.isError) return { text: `Status: ok. Added to ${to.path}: ${content}`, summary: `Added ${amount} to ${nameOf(to)}`, notePaths: [to.path], confirmedAction: true };
      if (source() !== before) {
        return { isError: true, summary: t("dock.valueChanged"), text: "Status: stale. The calculator or note changed while the person was deciding, so nothing was added. Read the dock again and offer the updated text." };
      }
      return failed("denied", result.text);
    }),
  },
];

export const buildDockTools = () => TOOLS;

registerToolProvider({
  id: "canvas",
  tools: ({ userId, scheduled }) => scheduled || !user(userId).settings.canvas ? [] : TOOLS,
});
