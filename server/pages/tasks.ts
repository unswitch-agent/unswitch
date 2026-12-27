// The Tasks page keeps the person's own tasks in one of their notes, so Notes, Obsidian and the assistant see the same list.
import type { TaskItem, TaskStatus } from "@unswitch/cards/tiles";
import { isMessageId } from "../../shared/mail-link.ts";
import type { TasksPage } from "../../shared/pages.ts";
import type { NoteTreeNode } from "../../shared/types/notes.ts";
import { sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { scheduleNotesIndexSync } from "../notes/search.ts";
import { createNoteAsync, getNotesWorkspaceAsync, NoteChangedError, readNoteAsync, saveNoteAsync } from "../notes/store.ts";
import { emit, save, user } from "../store/db.ts";
import { readTile, saveTile } from "../tiles/store.ts";
import { pollTriggers } from "../triggers/evaluator.ts";
import { PageError } from "./page-error.ts";
import { tasksNoteNames, todoFile } from "./tasks-note.ts";
import { addTask, editTask, looseLines, markTask, type NewTask, noteTasks, type RemovedTask, removeTask, restoreTask } from "./todo-note.ts";

const paths = (nodes: readonly NoteTreeNode[]): string[] => nodes.flatMap(node => node.kind === "folder" ? paths(node.children ?? []) : node.path);

export async function tasksPage(userId: string): Promise<TasksPage> {
  const { provider, tree, vaultIssue } = await getNotesWorkspaceAsync(userId);
  if (vaultIssue || !sandboxAllowsFiles()) return { provider, note: null, items: [], notes: [], unavailable: true };
  const notes = paths(tree);
  const path = tasksNoteNames(user(userId)).find(name => notes.includes(name));
  if (!path) return { provider, note: null, items: [], notes };
  const { name, content } = await readNoteAsync(userId, path);
  const items = noteTasks(content), loose = items.length ? 0 : looseLines(content);
  return { provider, note: { path, name }, items, notes, ...(loose ? { loose } : {}) };
}

function changed(userId: string, path: string) {
  emit(userId, { type: "notes.changed", path });
  scheduleNotesIndexSync(userId, path);
  void pollTriggers(userId);
}

/** Edits the note as it is now. Someone else's change in between is read again and kept. */
async function edit(userId: string, path: string, change: (content: string) => string) {
  for (let attempt = 0; ; attempt++) {
    const note = await readNoteAsync(userId, path);
    try {
      await saveNoteAsync(userId, path, change(note.content), note.version);
      return changed(userId, path);
    } catch (err) {
      if (!(err instanceof NoteChangedError) || attempt >= 2) throw err;
    }
  }
}

async function noteFor(userId: string) {
  const page = await tasksPage(userId);
  if (page.unavailable) throw new PageError(409, "Your notes can't be changed here right now.");
  return page.note?.path;
}

async function editRow(userId: string, change: (content: string) => string | undefined): Promise<TasksPage> {
  const gone = () => new PageError(404, "That task is no longer in your note.");
  const path = await noteFor(userId);
  if (!path) throw gone();
  await edit(userId, path, content => {
    const next = change(content);
    if (next === undefined) throw gone();
    return next;
  });
  return tasksPage(userId);
}

export const setTask = (userId: string, id: string, status: TaskStatus) => editRow(userId, content => markTask(content, id, status));

/** The page, and what puts the task back. */
export async function deleteTask(userId: string, id: string): Promise<TasksPage & { removed?: RemovedTask }> {
  let removed: RemovedTask | undefined;
  const page = await editRow(userId, content => {
    const next = removeTask(content, id);
    removed = next?.removed;
    return next?.content;
  });
  return { ...page, ...(removed ? { removed } : {}) };
}
export const putTaskBack = (userId: string, task: RemovedTask) => editRow(userId, content => restoreTask(content, task));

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

/** The page, and the ID the task has now that its words changed. */
export async function changeTask(userId: string, id: string, change: TaskEdit): Promise<TasksPage & { changed: string }> {
  let changed = id;
  const page = await editRow(userId, content => {
    const next = editTask(content, id, change);
    changed = next?.id ?? id;
    return next?.content;
  });
  return { ...page, changed };
}

/** Adds to the note, and starts one when there is none. */
async function addToNote(userId: string, add: (content: string) => string) {
  const path = await noteFor(userId);
  if (path) return edit(userId, path, add);
  const file = todoFile(user(userId).settings.locale);
  await createNoteAsync(userId, file, add(`# ${file.replace(/\.md$/, "")}\n`));
  changed(userId, file);
}

/** The page, and the ID of the new task. */
export async function newTask(userId: string, task: NewTask): Promise<TasksPage & { added?: string }> {
  let added: string | undefined;
  await addToNote(userId, content => {
    const next = addTask(content, task);
    // A new one goes above the others.
    added = noteTasks(next)[0]?.id;
    return next;
  });
  return { ...await tasksPage(userId), ...(added ? { added } : {}) };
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
