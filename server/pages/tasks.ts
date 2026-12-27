// The Tasks page keeps the person's own tasks in one of their notes, so Notes, Obsidian and the assistant see the same list.
import { createHash } from "node:crypto";
import type { TaskItem, TaskStatus } from "@unswitch/cards/tiles";
import { isMessageId } from "../../shared/mail-link.ts";
import type { TaskChanged, TaskNote, TaskPlace, TasksPage } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import type { NotesWorkspace, NoteTreeNode } from "../../shared/types/notes.ts";
import { sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { scheduleNotesIndexSync } from "../notes/search.ts";
import { createNoteAsync, getNotesWorkspaceAsync, NoteChangedError, readNoteAsync, saveNoteAsync } from "../notes/store.ts";
import { emit, save, user } from "../store/db.ts";
import { readTile, saveTile } from "../tiles/store.ts";
import { pollTriggers } from "../triggers/evaluator.ts";
import { PageError } from "./page-error.ts";
import { tasksNoteNames, todoFile } from "./tasks-note.ts";
import { addTask, editTask, isStillThere, looseLines, markTask, type NewTask, noteTasks, type RemovedTask, removeTask, restoreTask, tasksVersion } from "./todo-note.ts";

const paths = (nodes: readonly NoteTreeNode[]): string[] => nodes.flatMap(node => node.kind === "folder" ? paths(node.children ?? []) : node.path);

/** Another folder can have a note of the same name. Its place on this computer stays here. */
const folderOf = ({ provider, rootPath }: NotesWorkspace) => createHash("sha256").update(JSON.stringify([provider, rootPath])).digest("hex").slice(0, 24);
const unreadable = ({ vaultIssue }: NotesWorkspace) => !!vaultIssue || !sandboxAllowsFiles();

export async function tasksPage(userId: string): Promise<TasksPage> {
  const workspace = await getNotesWorkspaceAsync(userId), { provider, tree } = workspace;
  if (unreadable(workspace)) return { provider, note: null, items: [], notes: [], unavailable: true };
  const notes = paths(tree);
  const path = tasksNoteNames(user(userId)).find(name => notes.includes(name));
  if (!path) return { provider, note: null, items: [], notes };
  const { name, content } = await readNoteAsync(userId, path);
  const items = noteTasks(content), loose = items.length ? 0 : looseLines(content);
  return { provider, note: { path, name, folder: folderOf(workspace), version: tasksVersion(content) }, items, notes, ...(loose ? { loose } : {}) };
}

function changed(userId: string, path: string) {
  emit(userId, { type: "notes.changed", path });
  scheduleNotesIndexSync(userId, path);
  void pollTriggers(userId);
}

/** Edits the note as it is now, and answers with the version it has then. Someone else's change in between is read again and kept. */
async function edit(userId: string, path: string, change: (content: string) => string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const note = await readNoteAsync(userId, path), next = change(note.content);
    try {
      await saveNoteAsync(userId, path, next, note.version);
      changed(userId, path);
      return tasksVersion(next);
    } catch (err) {
      if (!(err instanceof NoteChangedError) || attempt >= 2) throw err;
    }
  }
}

const closed = () => new PageError(409, "Your notes can't be changed here right now.");
const gone = () => new PageError(404, "That task is no longer in your note.");

/** Edits the note a page showed, also when the person chose another one since. */
async function editIn(userId: string, { path, folder }: TaskNote, change: (content: string) => string | undefined): Promise<TaskNote> {
  const workspace = await getNotesWorkspaceAsync(userId);
  if (unreadable(workspace)) throw closed();
  if (folderOf(workspace) !== folder || !paths(workspace.tree).includes(path)) throw gone();
  const version = await edit(userId, path, content => {
    const next = change(content);
    if (next === undefined) throw gone();
    return next;
  });
  return { path, folder, version };
}
/** Edits one task a page showed. Nothing happens once it is gone, or when another task could be meant by now. */
const editRow = (userId: string, { id, note }: TaskPlace, change: (content: string) => string | undefined) =>
  editIn(userId, note, content => isStillThere(content, id, note.version) ? change(content) : undefined);

export async function setTask(userId: string, task: TaskPlace, status: TaskStatus): Promise<TaskChanged> {
  const note = await editRow(userId, task, content => markTask(content, task.id, status));
  return { ...await tasksPage(userId), task: { id: task.id, note } };
}

/** The page, and what puts the task back. */
export async function deleteTask(userId: string, task: TaskPlace): Promise<TasksPage & { removed?: RemovedTask & { note: TaskNote } }> {
  let removed: RemovedTask | undefined;
  const note = await editRow(userId, task, content => {
    const next = removeTask(content, task.id);
    removed = next?.removed;
    return next?.content;
  });
  return { ...await tasksPage(userId), ...(removed ? { removed: { ...removed, note } } : {}) };
}
export async function putTaskBack(userId: string, note: TaskNote, task: RemovedTask): Promise<TasksPage> {
  await editIn(userId, note, content => restoreTask(content, task, note.version));
  return tasksPage(userId);
}

export function readTaskNote(value: unknown): TaskNote | undefined {
  if (!isRecord(value)) return;
  const { path, folder, version } = value, isDigest = (item: unknown): item is string => typeof item === "string" && /^[0-9a-f]{24}$/.test(item);
  return typeof path === "string" && path && isDigest(folder) && isDigest(version) ? { path, folder, version } : undefined;
}

const isTitle = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 300;
const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value));
export function readNewTask(value: Record<string, unknown> | null): NewTask | undefined {
  const { title, due, mail } = value ?? {};
  if (!isTitle(title) || due !== undefined && !isDay(due) || mail !== undefined && !isMessageId(mail)) return;
  return { title, ...(due ? { due } : {}), ...(mail ? { mail } : {}) };
}

export interface TaskEdit { title?: string; due?: string | null }
export function readTaskEdit(value: Record<string, unknown> | null): TaskEdit | undefined {
  const { title, due } = value ?? {};
  if (title !== undefined && !isTitle(title) || due !== undefined && due !== null && !isDay(due)) return;
  return title === undefined && due === undefined ? undefined : { ...(title === undefined ? {} : { title }), ...(due === undefined ? {} : { due }) };
}

/** A task gets another ID when its words change. */
export async function changeTask(userId: string, task: TaskPlace, change: TaskEdit): Promise<TaskChanged> {
  let { id } = task;
  const note = await editRow(userId, task, content => {
    const next = editTask(content, task.id, change);
    id = next?.id ?? id;
    return next?.content;
  });
  return { ...await tasksPage(userId), task: { id, note } };
}

/** Adds to the note the person chose, and starts one when there is none. */
async function addToNote(userId: string, add: (content: string) => string): Promise<Pick<TaskNote, "path" | "version">> {
  const { note, unavailable } = await tasksPage(userId);
  if (unavailable) throw closed();
  if (note) return { path: note.path, version: await edit(userId, note.path, add) };
  const path = todoFile(user(userId).settings.locale), content = add(`# ${path.replace(/\.md$/, "")}\n`);
  await createNoteAsync(userId, path, content);
  changed(userId, path);
  return { path, version: tasksVersion(content) };
}

export async function newTask(userId: string, task: NewTask): Promise<TasksPage & Partial<TaskChanged>> {
  let id: string | undefined;
  const { path, version } = await addToNote(userId, content => {
    const next = addTask(content, task);
    // A new one goes above the others.
    id = noteTasks(next)[0]?.id;
    return next;
  });
  const page = await tasksPage(userId);
  return { ...page, ...(id && page.note?.path === path ? { task: { id, note: { path, folder: page.note.folder, version } } } : {}) };
}

const words = (title: string) => title.trim().toLowerCase();
/** One task as a line above the others, with everything the page knew about it. */
function keepTask(content: string, { title, status, due, who, group }: TaskItem): string {
  const more = [who, group].filter(Boolean).join(", "), day = due?.slice(0, 10);
  const next = addTask(content, { title: more ? `${title} (${more})` : title, ...(isDay(day) ? { due: day } : {}) });
  const id = noteTasks(next)[0]?.id;
  return id && status !== "todo" ? markTask(next, id, status) ?? next : next;
}

/** Moves the tasks that wait on the page itself into the note, in the same order. One the note already has is only taken off. */
export async function moveTasksToNote(userId: string): Promise<TasksPage> {
  const waiting = () => { const { content } = readTile(user(userId), "tile_tasks"); return content.type === "tasks" ? content.items : []; };
  const items = waiting(), moved = new Set(items.map(item => item.id));
  if (items.length) await addToNote(userId, content => {
    const known = new Set(noteTasks(content).map(item => words(item.title)));
    return items.toReversed().filter(item => !known.has(words(item.title))).reduce(keepTask, content);
  });
  if (items.length) saveTile(userId, "tile_tasks", { by: "person", content: { type: "tasks", items: waiting().filter(item => !moved.has(item.id)) } });
  return tasksPage(userId);
}

export async function chooseTasksNote(userId: string, path: string): Promise<TasksPage> {
  const { notes } = await tasksPage(userId);
  if (!notes.includes(path)) throw new PageError(404, "That note no longer exists.");
  const state = user(userId);
  state.pages = { ...state.pages, tasksNote: path };
  save();
  return tasksPage(userId);
}
