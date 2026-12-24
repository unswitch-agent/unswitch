// The Tasks page keeps the person's own tasks in one of their notes, so Notes, Obsidian and the assistant see the same list.
import type { TaskStatus } from "@unswitch/cards/tiles";
import { SUPPORTED_LOCALES } from "../../shared/brand.ts";
import { translator } from "../../shared/messages.ts";
import type { TasksPage } from "../../shared/pages.ts";
import type { NoteTreeNode } from "../../shared/types/notes.ts";
import { sandboxAllowsFiles } from "../files/sandbox/index.ts";
import { scheduleNotesIndexSync } from "../notes/search.ts";
import { createNoteAsync, getNotesWorkspaceAsync, NoteChangedError, readNoteAsync, saveNoteAsync } from "../notes/store.ts";
import { emit, save, user } from "../store/db.ts";
import { pollTriggers } from "../triggers/evaluator.ts";
import { PageError } from "./page-error.ts";
import { addTask, editTask, markTask, noteTasks, removeTask } from "./todo-note.ts";

const paths = (nodes: readonly NoteTreeNode[]): string[] => nodes.flatMap(node => node.kind === "folder" ? paths(node.children ?? []) : node.path);
const todoFile = (locale?: string) => translator(locale)("notes.todoFile");

/** The note the person chose, else the to-do note the app made, under the name it has in any language. */
function chosen(userId: string, notes: readonly string[]): string | undefined {
  const { pages, settings } = user(userId);
  const names = [pages?.tasksNote, todoFile(settings.locale), ...SUPPORTED_LOCALES.map(({ code }) => todoFile(code))];
  return names.find(name => name !== undefined && notes.includes(name));
}

export async function tasksPage(userId: string): Promise<TasksPage> {
  const { provider, tree, vaultIssue } = await getNotesWorkspaceAsync(userId);
  if (provider === "notion") return { provider, note: null, items: [], notes: [] };
  if (vaultIssue || !sandboxAllowsFiles()) return { provider, note: null, items: [], notes: [], unavailable: true };
  const notes = paths(tree);
  const path = chosen(userId, notes);
  if (!path) return { provider, note: null, items: [], notes };
  const { name, content } = await readNoteAsync(userId, path);
  return { provider, note: { path, name }, items: noteTasks(content), notes };
}

function changed(userId: string, path: string) {
  emit(userId, { type: "notes.changed", path });
  scheduleNotesIndexSync(userId);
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
  if (page.provider === "notion" || page.unavailable) throw new PageError(409, "Your notes can't be changed here right now.");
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
export const deleteTask = (userId: string, id: string) => editRow(userId, content => removeTask(content, id));

export interface TaskEdit { title?: string; due?: string | null }
export function readTaskEdit(value: Record<string, unknown> | null): TaskEdit | undefined {
  const { title, due } = value ?? {};
  if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 300)) return;
  if (due !== undefined && due !== null && (typeof due !== "string" || !/^\d{4}-\d\d-\d\d$/.test(due) || Number.isNaN(Date.parse(due)))) return;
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

export async function newTask(userId: string, title: string): Promise<TasksPage> {
  if (!title.trim() || title.length > 300) throw new PageError(400, "Write a task of up to 300 characters.");
  const path = await noteFor(userId);
  if (path) await edit(userId, path, content => addTask(content, title));
  else {
    const { locale } = user(userId).settings;
    const file = todoFile(locale);
    await createNoteAsync(userId, file, addTask(`# ${file.replace(/\.md$/, "")}\n`, title));
    changed(userId, file);
  }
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
