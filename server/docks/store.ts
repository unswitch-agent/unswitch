// Canvas docks on disk. Each dock is its own encrypted file, because saving state.enc rewrites every chat
// and a slider moves often. state.enc holds only the list. A dock stores references and grants no access:
// notes and files are checked by their owners each time a panel opens.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkQuantity, parseCalculator } from "../../shared/cost-calculator.ts";
import { activatePanel, DOCK_SIDES, groupsOf, parseLayout, placePanel, removePanel, renamePanels, tabsLayout, type DockLayout, type DockSide } from "../../shared/dock-layout.ts";
import { MAX_DOCK_BYTES, MAX_DOCK_NAME, MAX_DOCK_PANELS, MAX_DOCKS, type Dock, type DockChange, type DockFailure, type DockPanel, type DockPanelContent, type DockSummary, type NewDockPanel } from "../../shared/docks.ts";
import { isRecord } from "../../shared/record.ts";
import { validNotePath } from "../../shared/today-source.ts";
import { DataTransferError } from "../store/data-transfer-limits.ts";
import type { Artifact, Chat } from "../../shared/types.ts";
import { DATA_DIR, emit, newId, save, user, type UserState } from "../store/db.ts";
import { brokerDirectory } from "../store/private.ts";
import { checkBlobDirectory, readBlob, writeBlob } from "../store/sealed-blobs.ts";
import { isEditing } from "./editing.ts";

const root = join(DATA_DIR, "docks");
const SCHEMA = 1;
const DOCK_ID = /^dock_[a-f0-9]{16}$/;
const PANEL_ID = /^panel_[a-f0-9]{16}$/;

/** `status` is for the assistant and picks the HTTP code. The message is safe to show. */
export class DockError extends Error {
  constructor(readonly status: DockFailure, message: string) { super(message); }
}
const invalid = (message: string) => new DockError("invalid", message);
const missing = (what: string) => new DockError("unavailable", `That ${what} no longer exists.`);

function readLayout(value: unknown, panels: readonly string[]): DockLayout {
  try {
    return parseLayout(value, panels);
  } catch {
    throw invalid("That layout is not valid.");
  }
}

interface DockRecord { schemaVersion: typeof SCHEMA; id: string; owner: string; revision: number; layoutRevision: number; layout: DockLayout; panels: DockPanel[] }

function dockFile(id: string): string {
  if (!DOCK_ID.test(id)) throw missing("dock");
  checkBlobDirectory(root);
  return join(root, id);
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const fileId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,80}$/.test(value);

/** Reads what a panel shows. The type comes from this fixed list, so a dock can never name code or a URL. */
function parseContent(value: Record<string, unknown>, saved: boolean): DockPanelContent {
  const { type, ...rest } = value;
  const fields = Object.keys(rest).join();
  const empty = (field: unknown) => saved && field === null;
  if (type === "chat" && !fields) return { type };
  if (type === "note" && fields === "path" && (empty(rest.path) || validNotePath(rest.path))) {
    return { type, path: typeof rest.path === "string" ? rest.path : null };
  }
  if (type === "file" && fields === "artifactId" && (empty(rest.artifactId) || fileId(rest.artifactId))) {
    return { type, artifactId: fileId(rest.artifactId) ? rest.artifactId : null };
  }
  if (type === "calculator" && fields === "calculator") {
    try {
      return { type, calculator: parseCalculator(rest.calculator) };
    } catch (err) {
      throw invalid(err instanceof Error ? err.message : "That calculator is not valid.");
    }
  }
  throw invalid("That panel is not one a dock can show.");
}

export function parseNewPanel(value: unknown): NewDockPanel {
  const content = isRecord(value) ? parseContent(value, false) : undefined;
  if (!content || content.type === "chat") throw invalid("Open a note, a file or a calculator.");
  return content;
}

function parsePanel(value: unknown): DockPanel {
  if (!isRecord(value)) throw invalid("A panel could not be read.");
  const { id, revision, hidden, previous, ...content } = value;
  if (typeof id !== "string" || !PANEL_ID.test(id) || !count(revision) || (hidden !== undefined && hidden !== true) ||
    (previous !== undefined && !(content.type === "file" && fileId(previous)))) throw invalid("A panel could not be read.");
  return { ...parseContent(content, true), id, revision, ...(hidden ? { hidden } : {}), ...(previous === undefined ? {} : { previous }) };
}

function parseRecord(value: unknown, id: string, owner: string): { record: DockRecord; layoutLost: boolean } {
  if (!isRecord(value) || value.schemaVersion !== SCHEMA || value.id !== id || value.owner !== owner || !count(value.revision) ||
    !count(value.layoutRevision) || !Array.isArray(value.panels) || value.panels.length > MAX_DOCK_PANELS) throw invalid("This dock could not be read.");
  const { revision, layoutRevision } = value;
  const panels = value.panels.map(parsePanel);
  const ids = panels.map(panel => panel.id);
  if (new Set(ids).size !== ids.length || panels.filter(panel => panel.type === "chat").length !== 1) throw invalid("This dock could not be read.");
  const record = (layout: DockLayout): DockRecord => ({ schemaVersion: SCHEMA, id, owner, revision, layoutRevision, layout, panels });
  try {
    return { record: record(parseLayout(value.layout, ids)), layoutLost: false };
  } catch {
    // The file is left alone until the person changes something.
    return { record: record(tabsLayout(ids)), layoutLost: true };
  }
}

function readRecord(userId: string, id: string) {
  let value: unknown;
  try {
    value = JSON.parse(readBlob(dockFile(id), `docks/${id}`).toString("utf8"));
  } catch {
    throw new DockError("unavailable", "This dock could not be read.");
  }
  try {
    return parseRecord(value, id, userId);
  } catch {
    throw new DockError("unavailable", "This dock could not be read.");
  }
}

function writeRecord(record: DockRecord, exclusive = false): void {
  // The same checks as reading, so nothing is saved that could not be opened again.
  if (parseRecord(record, record.id, record.owner).layoutLost) throw invalid("That layout is not valid.");
  const data = Buffer.from(JSON.stringify(record));
  if (data.length > MAX_DOCK_BYTES) throw invalid(`A dock can hold up to ${MAX_DOCK_BYTES / 1024} KB.`);
  brokerDirectory(root);
  writeBlob(dockFile(record.id), `docks/${record.id}`, data, { exclusive });
}

const entries = (state: UserState) => state.docks ??= [];

function entryOf(state: UserState, id: string): DockSummary {
  const entry = entries(state).find(dock => dock.id === id);
  if (!entry) throw missing("dock");
  return entry;
}

/** A deleted conversation, or one in another project, no longer belongs to the dock. */
function linkedChat(state: UserState, entry: DockSummary): string | null {
  const chat = entry.chatId ? state.chats.find(item => item.id === entry.chatId) : undefined;
  return chat && chat.projectId === entry.projectId ? chat.id : null;
}

export function listDocks(userId: string): DockSummary[] {
  const state = user(userId);
  return entries(state).map(entry => ({ ...entry, chatId: linkedChat(state, entry) })).sort((a, b) => b.updatedAt - a.updatedAt);
}

export const dockForChat = (userId: string, chatId: string) => listDocks(userId).find(dock => dock.chatId === chatId);

function present(state: UserState, entry: DockSummary, { revision, layoutRevision, layout, panels }: DockRecord, layoutLost = false): Dock {
  return { ...entry, chatId: linkedChat(state, entry), revision, layoutRevision, layout, panels, ...(layoutLost ? { layoutLost } : {}) };
}

export function readDock(userId: string, id: string): Dock {
  const state = user(userId);
  const entry = entryOf(state, id);
  const { record, layoutLost } = readRecord(userId, id);
  return present(state, entry, record, layoutLost);
}

function cleanName(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > MAX_DOCK_NAME) throw invalid(`Give the dock a name of up to ${MAX_DOCK_NAME} characters.`);
  return name;
}

/** Files stay inside the dock's own project, or Personal. Notes have no project. */
function checkReference(state: UserState, projectId: string | null, panel: DockPanelContent): void {
  if (panel.type !== "file" || !panel.artifactId) return;
  const file = state.artifacts.find(item => item.id === panel.artifactId);
  if (!file) throw missing("file");
  if ((file.projectId ?? null) !== projectId) throw new DockError("denied", "That file belongs to another project.");
}

function linkChat(state: UserState, entry: DockSummary, chatId: string): void {
  const chat = state.chats.find(item => item.id === chatId);
  if (!chat) throw missing("conversation");
  if (chat.projectId !== entry.projectId) throw new DockError("denied", "That conversation belongs to another project.");
  if (chat.scheduledTaskId || chat.todayRunId || chat.externalOrigin) throw new DockError("denied", "That conversation cannot be used in a dock.");
  const other = entries(state).find(dock => dock.id !== entry.id && linkedChat(state, dock) === chatId);
  if (other) throw new DockError("denied", `That conversation is already in the dock “${other.name}”.`);
  entry.chatId = chatId;
}

const changed = (userId: string, id: string, revision: number, layoutRevision: number) =>
  emit(userId, { type: "dock.changed", dockId: id, revision, layoutRevision });

function add(userId: string, entry: DockSummary, record: DockRecord): Dock {
  const state = user(userId);
  if (entries(state).length >= MAX_DOCKS) throw invalid(`You can keep up to ${MAX_DOCKS} docks. Delete one first.`);
  // File first: a crash in between leaves an unlisted file, which the next start removes.
  writeRecord(record, true);
  entries(state).push(entry);
  try {
    save();
  } catch (err) {
    state.docks = entries(state).filter(dock => dock.id !== entry.id);
    rmSync(dockFile(entry.id), { force: true });
    throw err;
  }
  changed(userId, entry.id, record.revision, record.layoutRevision);
  return present(state, entry, record);
}

export function createDock(userId: string, input: { name: string; projectId: string | null; chatId?: string; panels?: NewDockPanel[] }): Dock {
  const state = user(userId);
  if (input.projectId !== null && !state.projects.some(project => project.id === input.projectId)) throw missing("project");
  const now = Date.now();
  const entry: DockSummary = { id: newId("dock"), name: cleanName(input.name), projectId: input.projectId, chatId: null, createdAt: now, updatedAt: now };
  if (input.chatId) linkChat(state, entry, input.chatId);
  const extra = input.panels ?? [];
  if (extra.length >= MAX_DOCK_PANELS) throw invalid(`A dock can hold up to ${MAX_DOCK_PANELS} panels.`);
  for (const panel of extra) checkReference(state, entry.projectId, panel);
  const chat: DockPanel = { type: "chat", id: newId("panel"), revision: 1 };
  const others = extra.map((panel): DockPanel => ({ ...panel, id: newId("panel"), revision: 1 }));
  // The conversation on the left, the first two panels stacked on the right and any others as tabs with the last.
  let layout: DockLayout = tabsLayout([chat.id]);
  others.forEach((panel, index) => {
    layout = placePanel(layout, panel.id, index === 0 ? "right" : index === 1 ? "below" : "tabs", others[Math.min(index - 1, 1)]?.id ?? chat.id);
  });
  return add(userId, entry, { schemaVersion: SCHEMA, id: entry.id, owner: userId, revision: 1, layoutRevision: 1, layout, panels: [chat, ...others] });
}

/** A copy has its own values and an empty conversation. Links to notes and files stay only on request. */
export function copyDock(userId: string, id: string, input: { name: string; projectId?: string | null; keepLinks?: boolean }): Dock {
  const state = user(userId);
  const from = readDock(userId, id);
  const projectId = input.projectId === undefined ? from.projectId : input.projectId;
  if (projectId !== null && !state.projects.some(project => project.id === projectId)) throw missing("project");
  const keep = input.keepLinks === true && projectId === from.projectId;
  const ids = new Map(from.panels.map(panel => [panel.id, newId("panel")]));
  const panels = from.panels.map((panel): DockPanel => {
    const fresh = { id: ids.get(panel.id) ?? newId("panel"), revision: 1, ...(panel.hidden ? { hidden: true as const } : {}) };
    if (panel.type === "note") return { type: "note", path: keep ? panel.path : null, ...fresh };
    if (panel.type === "file") return { type: "file", artifactId: keep ? panel.artifactId : null, ...fresh };
    return panel.type === "calculator" ? { type: "calculator", calculator: panel.calculator, ...fresh } : { type: "chat", ...fresh };
  });
  const now = Date.now();
  const entry: DockSummary = { id: newId("dock"), name: cleanName(input.name), projectId, chatId: null, createdAt: now, updatedAt: now };
  return add(userId, entry, { schemaVersion: SCHEMA, id: entry.id, owner: userId, revision: 1, layoutRevision: 1, layout: renamePanels(from.layout, ids), panels });
}

export interface DockChangeInput { changes: readonly DockChange[]; layoutRevision?: number }
const LAYOUT_OPS = new Set<DockChange["op"]>(["arrange", "open", "move", "focus", "close"]);
const PERSON_OPS = new Set<DockChange["op"]>(["arrange", "hide", "link"]);

type ChangedBy = "person" | "assistant";

function panelIn(panels: readonly DockPanel[], panelId: string, by: ChangedBy): DockPanel {
  const panel = panels.find(item => item.id === panelId);
  // The assistant learns that some panels are hidden, never which ones.
  if (!panel || (by === "assistant" && panel.hidden)) throw missing("panel");
  return panel;
}

/** Throws unless these changes may be made now: revisions, hidden panels and unfinished edits, for the whole batch. */
export function checkChanges(userId: string, id: string, input: DockChangeInput, by: ChangedBy, { panels, layoutRevision } = readRecord(userId, id).record): void {
  const typing = by === "assistant" && panels.some(panel => isEditing(id, panel.id));
  if (!input.changes.length || input.changes.length > 20) throw invalid("Send 1 to 20 changes at a time.");
  if (input.changes.some(({ op }) => LAYOUT_OPS.has(op)) && input.layoutRevision !== layoutRevision) {
    throw new DockError("stale", "The layout changed. Read the dock again.");
  }
  for (const change of input.changes) {
    if (by === "assistant" && PERSON_OPS.has(change.op)) throw new DockError("denied", "Only the person can make that change.");
    if (change.op === "set" && panelIn(panels, change.panelId, by).revision !== change.revision) {
      throw new DockError("stale", "That calculator changed. Read it again.");
    }
    // Moving things under someone's hands could put an approval where they are about to click.
    if (typing && LAYOUT_OPS.has(change.op)) throw new DockError("busy", "The person is typing or dragging in this dock, so it can't be rearranged. Try again when they finish.");
    if (by === "assistant" && (change.op === "set" || change.op === "point") && isEditing(id, panelIn(panels, change.panelId, by).id)) {
      throw new DockError("busy", "The person is still editing that panel. Try again when they finish.");
    }
  }
}

/** Applies changes in order, all or none. Everything here is synchronous, so no other request can come between. */
export function changeDock(userId: string, id: string, input: DockChangeInput, by: ChangedBy): { dock: Dock; opened: string[] } {
  const state = user(userId);
  const entry = entryOf(state, id);
  const { record } = readRecord(userId, id);
  checkChanges(userId, id, input, by, record);
  const panelOf = (panelId: string, among: readonly DockPanel[]) => panelIn(among, panelId, by);
  let { layout, panels } = record;
  let name = entry.name;
  let link: string | undefined;
  let arranged = false;
  const opened: string[] = [];
  const update = (panel: DockPanel) => { panels = panels.map(item => item.id === panel.id ? { ...panel, revision: item.revision + 1 } : item); };
  const beside = (panelId: string | undefined) => {
    if (panelId) return panelOf(panelId, panels).id;
    // Without a neighbor, join whatever was opened last, and never cover the conversation.
    return panels.findLast(item => item.type !== "chat" && !(by === "assistant" && item.hidden))?.id;
  };
  for (const change of input.changes) {
    if (LAYOUT_OPS.has(change.op)) arranged = true;
    switch (change.op) {
      case "rename": name = cleanName(change.name); break;
      case "link": link = change.chatId; break;
      case "arrange": layout = readLayout(change.layout, panels.map(item => item.id)); break;
      case "focus": layout = activatePanel(layout, panelOf(change.panelId, panels).id); break;
      case "move": layout = placePanel(layout, panelOf(change.panelId, panels).id, change.side, panelOf(change.beside, panels).id); break;
      case "open": {
        const wanted = change.panel;
        checkReference(state, entry.projectId, wanted);
        const same = panels.find(item => !(by === "assistant" && item.hidden) && ((item.type === "note" && wanted.type === "note" && item.path === wanted.path) ||
          (item.type === "file" && wanted.type === "file" && item.artifactId === wanted.artifactId)));
        if (same) {
          layout = activatePanel(layout, same.id);
          opened.push(same.id);
          break;
        }
        if (panels.length >= MAX_DOCK_PANELS) throw invalid(`A dock can hold up to ${MAX_DOCK_PANELS} panels. Close one first.`);
        const panel: DockPanel = { ...wanted, id: newId("panel"), revision: 1 };
        const target = beside(change.beside);
        const chat = panels.find(item => item.type === "chat");
        layout = placePanel(layout, panel.id, target ? change.side ?? "tabs" : change.side && change.side !== "tabs" ? change.side : "right", target ?? chat?.id ?? "");
        panels = [...panels, panel];
        opened.push(panel.id);
        break;
      }
      case "close": {
        const panel = panelOf(change.panelId, panels);
        if (panel.type === "chat") throw new DockError("denied", "The conversation stays in its dock. It can be collapsed instead.");
        layout = removePanel(layout, panel.id);
        panels = panels.filter(item => item.id !== panel.id);
        break;
      }
      case "set": {
        const panel = panelOf(change.panelId, panels);
        if (panel.type !== "calculator") throw invalid("Only a calculator has values to set.");
        try {
          const base = change.calculator ?? panel.calculator;
          const quantity = change.quantity === undefined ? base.quantity : { ...base.quantity, value: checkQuantity(base.quantity, change.quantity) };
          update({ ...panel, calculator: parseCalculator({ ...base, quantity, selected: change.selected ?? base.selected }) });
        } catch (err) {
          throw err instanceof DockError ? err : invalid(err instanceof Error ? err.message : "That value is not valid.");
        }
        break;
      }
      case "point": {
        const panel = panelOf(change.panelId, panels);
        if (panel.type !== "note" && panel.type !== "file") throw invalid("Only a note or file panel can show something else.");
        if ((panel.type === "note" ? change.path : change.artifactId) === undefined) throw invalid(`That panel shows a ${panel.type}, so choose another ${panel.type}.`);
        const next = parseNewPanel(panel.type === "note" ? { type: "note", path: change.path } : { type: "file", artifactId: change.artifactId });
        checkReference(state, entry.projectId, next);
        const before = panel.type !== "file" ? undefined : panel.artifactId !== change.artifactId && panel.artifactId ? panel.artifactId : panel.previous;
        update({ ...next, id: panel.id, revision: panel.revision, ...(panel.hidden ? { hidden: true } : {}), ...(before ? { previous: before } : {}) });
        // The person asked for this, so bring it into view, unless they are typing in the panel that covers it.
        const front = by === "assistant" ? groupsOf(layout).find(group => group.panels.includes(panel.id))?.active : undefined;
        if (front && front !== panel.id && !isEditing(id, front)) {
          layout = activatePanel(layout, panel.id);
          arranged = true;
        }
        break;
      }
      case "hide": {
        const { hidden: _, ...panel } = panelOf(change.panelId, panels);
        if (panel.type === "chat") throw new DockError("denied", "The conversation cannot be hidden from the assistant.");
        update({ ...panel, ...(change.hidden ? { hidden: true } : {}) });
        break;
      }
    }
  }
  const next: DockRecord = { ...record, layout, panels, revision: record.revision + 1, layoutRevision: record.layoutRevision + (arranged ? 1 : 0) };
  const listed = { ...entry };
  if (link) linkChat(state, listed, link);
  writeRecord(next);
  Object.assign(entry, { name, chatId: listed.chatId });
  entry.updatedAt = Date.now();
  // The list only records the time of a panel change when it is next saved for another reason.
  if (link || input.changes.some(({ op }) => op === "rename")) save();
  changed(userId, id, next.revision, next.layoutRevision);
  return { dock: present(state, entry, next), opened };
}

export function deleteDock(userId: string, id: string): void {
  const state = user(userId);
  entryOf(state, id);
  // List first, so a listed dock always has its file.
  state.docks = entries(state).filter(dock => dock.id !== id);
  save();
  rmSync(dockFile(id), { force: true });
  changed(userId, id, 0, 0);
}

export function deleteProjectDocks(userId: string, projectId: string): void {
  for (const { id } of entries(user(userId)).filter(dock => dock.projectId === projectId)) deleteDock(userId, id);
}

export function removeAllDocks(): void {
  rmSync(root, { recursive: true, force: true });
}

/** Every dock as an export holds it. One that cannot be read stops the export, so it never looks complete when it isn't. */
export const exportDocks = (userId: string) => listDocks(userId).map(({ id, name }) => {
  try {
    const { revision: _revision, layoutRevision: _layoutRevision, layoutLost: _layoutLost, ...dock } = readDock(userId, id);
    return dock;
  } catch {
    throw new DataTransferError(`The dock “${name}” could not be read. Delete it before exporting.`, 422);
  }
});

export interface DockImport { entry: DockSummary; path: string; write: () => void }
type ImportedTo = (id: unknown) => string | undefined;

/** Checks docks from an archive. Nothing is written here: the caller writes each file, then saves the list with everything else. */
export function planDockImport(userId: string, raw: readonly unknown[], to: { project: ImportedTo; chat: (id: unknown) => Chat | undefined; file: (id: unknown) => Artifact | undefined }): { added: DockImport[]; skipped: number } {
  const state = user(userId), listed = entries(state);
  const linked = new Set(listed.map(dock => dock.chatId));
  const ids = new Set(listed.map(dock => dock.id));
  const added: DockImport[] = [];
  let skipped = 0;
  for (const value of raw) {
    if (!isRecord(value) || typeof value.id !== "string" || !DOCK_ID.test(value.id)) throw new DataTransferError("The archive contains a dock that can't be read.", 422);
    if (ids.has(value.id)) { skipped++; continue; }
    if (listed.length + added.length >= MAX_DOCKS) throw new DataTransferError(`Restoring these docks would exceed the limit of ${MAX_DOCKS}.`, 413);
    try {
      const projectId = value.projectId === null ? null : to.project(value.projectId);
      if (projectId === undefined) throw missing("project");
      const { record } = parseRecord({ schemaVersion: SCHEMA, id: value.id, owner: userId, revision: 1, layoutRevision: 1, layout: value.layout, panels: value.panels }, value.id, userId);
      const file = (id: string | null | undefined) => { const found = to.file(id); return found && (found.projectId ?? null) === projectId ? found.id : undefined; };
      const panels = record.panels.map((panel): DockPanel => {
        if (panel.type !== "file") return panel;
        const { previous, ...rest } = panel, before = file(previous);
        return { ...rest, artifactId: file(panel.artifactId) ?? null, ...(before ? { previous: before } : {}) };
      });
      const chat = to.chat(value.chatId);
      const usable = chat && chat.projectId === projectId && !chat.scheduledTaskId && !chat.todayRunId && !chat.externalOrigin && !linked.has(chat.id);
      // A file without an entry in the list belongs to nobody, but it is not this import's to replace.
      const id = existsSync(dockFile(value.id)) ? newId("dock") : value.id;
      const time = (at: unknown) => count(at) ? at : Date.now();
      const entry: DockSummary = { id, name: cleanName(value.name), projectId, chatId: usable ? chat.id : null, createdAt: time(value.createdAt), updatedAt: time(value.updatedAt) };
      if (entry.chatId) linked.add(entry.chatId);
      ids.add(value.id);
      added.push({ entry, path: dockFile(id), write: () => writeRecord({ ...record, id, panels }, true) });
    } catch (err) {
      throw err instanceof DockError ? new DataTransferError("The archive contains a dock that can't be read.", 422) : err;
    }
  }
  return { added, skipped };
}

export const announceDocks = (userId: string, docks: readonly DockImport[]) => { for (const { entry } of docks) changed(userId, entry.id, 1, 1); };

/** Removes files left by a save that never reached the list. An empty list may be a state file that was lost, so nothing is removed then. */
export function sweepDocks(userId: string): void {
  const listed = new Set(entries(user(userId)).map(dock => dock.id));
  if (!listed.size) return;
  checkBlobDirectory(root);
  for (const name of readdirSync(root)) if (DOCK_ID.test(name) && !listed.has(name)) rmSync(join(root, name), { force: true });
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 400;
const side = (value: unknown): value is DockSide => DOCK_SIDES.some(item => item === value);

/** Reads changes sent by the page or the assistant. Each field is checked again when the change is applied. */
export function parseChanges(value: unknown): DockChange[] {
  if (!Array.isArray(value)) throw invalid("Send a list of changes.");
  return value.map((raw): DockChange => {
    if (!isRecord(raw)) throw invalid("Each change is an object.");
    const { op, panelId } = raw;
    if (op === "rename" && text(raw.name)) return { op, name: raw.name };
    if (op === "link" && text(raw.chatId)) return { op, chatId: raw.chatId };
    if (op === "arrange" && isRecord(raw.layout)) return { op, layout: readLayout(raw.layout, panelIds(raw.layout)) };
    if (op === "open") {
      if ((raw.side !== undefined && !side(raw.side)) || (raw.beside !== undefined && !text(raw.beside))) throw invalid("Choose left, right, above, below or tabs.");
      return { op, panel: parseNewPanel(raw.panel), side: raw.side, beside: raw.beside };
    }
    if (!text(panelId)) throw invalid("Say which panel to change.");
    if (op === "move" && side(raw.side) && text(raw.beside)) return { op, panelId, side: raw.side, beside: raw.beside };
    if (op === "focus" || op === "close") return { op, panelId };
    if (op === "hide" && typeof raw.hidden === "boolean") return { op, panelId, hidden: raw.hidden };
    if (op === "point" && (text(raw.path) || text(raw.artifactId))) {
      return { op, panelId, ...(text(raw.path) ? { path: raw.path } : {}), ...(text(raw.artifactId) ? { artifactId: raw.artifactId } : {}) };
    }
    if (op === "set" && count(raw.revision)) {
      const { quantity, selected, calculator } = raw;
      if ((quantity !== undefined && typeof quantity !== "number") || (selected !== undefined && !text(selected))) throw invalid("That value is not valid.");
      if (quantity === undefined && selected === undefined && calculator === undefined) throw invalid("Say which value to set.");
      const full = calculator === undefined ? undefined : parseNewPanel({ type: "calculator", calculator });
      return { op, panelId, revision: raw.revision, quantity, selected, ...(full?.type === "calculator" ? { calculator: full.calculator } : {}) };
    }
    throw invalid("That change is not one a dock can make.");
  });
}

/** Panel IDs named in an unchecked layout. The dock's own panels are compared when it is applied. */
function panelIds(layout: Record<string, unknown>, depth = 0): string[] {
  if (depth > 10) return [];
  if (Array.isArray(layout.panels)) return layout.panels.filter(text);
  return Array.isArray(layout.children) ? layout.children.flatMap(child => isRecord(child) ? panelIds(child, depth + 1) : []) : [];
}
