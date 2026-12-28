// A checklist in a Markdown note, read and changed one line at a time. Everything else in the note stays as it was written.
import { createHash } from "node:crypto";
import type { TaskStatus } from "@unswitch/cards/tiles";
import { linkedMail, mailLink } from "../../shared/mail-link.ts";
import type { PageTask } from "../../shared/pages.ts";
import { isRecord } from "../../shared/record.ts";
import { looksOf, rewrite, wordsBetween, wordsOf, type Written, writtenWords } from "./note-words.ts";

const ROW = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX/])(\]\s+)(\S.*?)(\s*)$/;
const DUE = /\s*(?:📅\s*|\bdue:?\s*)(\d{4}-\d{2}-\d{2})\b/iu;
/** The day a task was finished, as Obsidian writes it. */
const FINISHED = /\s*✅\s*\d{4}-\d{2}-\d{2}\b/u;
/** The email a task was made from, as a link that other apps can open. */
const MAIL = /\s*\[[^\]]*\]\(message:[^)\s]*\)/i;
const MARKS = { todo: " ", doing: "/", done: "x" } as const satisfies Record<TaskStatus, string>;
const MAX_TASKS = 300, MAX_TITLE = 300;

/** `shared`: another task has the same words. */
type Row = { line: number; id: string; shared: boolean; mark: string; text: string; group?: string };
type Found = Omit<Row, "id" | "shared">;

function rows(lines: readonly string[]): Row[] { return read(lines).found; }
function read(lines: readonly string[]): { found: Row[]; loose: number } {
  const found: Found[] = [];
  let loose = 0;
  let fence: string | undefined, group: string | undefined;
  for (const [line, raw] of lines.entries()) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && !raw.trim().slice(mark.length)) fence = undefined;
      continue;
    }
    if (mark) { fence = mark; continue; }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    // The first level is the note's own title.
    if (heading) { group = heading[1] === "#" ? undefined : heading[2]; continue; }
    const row = ROW.exec(raw);
    if (!row) {
      if (/^(?:[-*+]|\d{1,9}[.)])\s+\S/.test(raw)) loose++;
      continue;
    }
    const [, , state = " ", , text = ""] = row;
    found.push({ line, mark: state, text, ...(group ? { group } : {}) });
  }
  return { found: withIds(found), loose };
}

const digest = (words: string) => createHash("sha256").update(words).digest("hex").slice(0, 24);
const plain = (text: string) => text.replace(DUE, "").replace(FINISHED, "").trim();
/**
 * An ID comes from the words, so a task keeps it when lines move above it and when it gets another day. Tasks with the same
 * words are told apart by their day and order, so a page that is a moment old can never change the wrong one.
 */
function withIds(found: readonly Found[]): Row[] {
  const same = new Map<string, number>(), seen = new Map<string, number>();
  for (const { text } of found) same.set(plain(text), (same.get(plain(text)) ?? 0) + 1);
  return found.map(row => {
    const nth = (seen.get(row.text) ?? 0) + 1;
    seen.set(row.text, nth);
    const shared = (same.get(plain(row.text)) ?? 0) > 1;
    return { ...row, shared, id: digest(shared ? `${nth}\n${row.text}` : plain(row.text)) };
  });
}

/** The words and the order of the tasks in a note. What is around them, and how far each one is, doesn't count. */
export const tasksVersion = (content: string): string => digest(JSON.stringify(rows(content.split("\n")).map(({ text }) => text)));
/** A task by the ID it had in this version. The order says which of two with the same words is meant, but only as long as nothing in it changed. */
const rowIn = (found: readonly Row[], id: string | undefined, same: boolean) => found.find(row => row.id === id && (same || !row.shared));
/** Whether an ID from an earlier version of the note still means that task. */
export const isStillThere = (content: string, id: string, version: string): boolean => !!rowIn(rows(content.split("\n")), id, tasksVersion(content) === version);

/** Lines of a list that have no checkbox, so they are no tasks. What is indented belongs to the line above it. */
export const looseLines = (content: string): number => read(content.split("\n")).loose;

/** What the Tasks page makes of a note, for the assistant that wrote or read it. */
export function readAsTasks(content: string): string {
  const tasks = noteTasks(content), loose = looseLines(content), dated = tasks.filter(task => task.due).length;
  return `The Tasks page reads this note: ${tasks.length} task${tasks.length === 1 ? "" : "s"}, ${dated} with a due date${loose ? `, and ${loose} list line${loose === 1 ? "" : "s"} it leaves out for want of a checkbox` : ""}. The skill task-management has the format.`;
}

const statusOf = (mark: string): TaskStatus => mark === " " ? "todo" : mark === "/" ? "doing" : "done";

const dueOf = (text: string) => {
  const due = DUE.exec(text)?.[1];
  return due && !Number.isNaN(Date.parse(due)) ? due : undefined;
};
/** The words of a task as the page shows them: without its dates, its email and the marks of Markdown. */
function titleOf(text: string): Written[] {
  let runs = writtenWords(text);
  const cut = (found: RegExpExecArray | null) => { if (found) runs = [...wordsBetween(runs, 0, found.index), ...wordsBetween(runs, found.index + found[0].length, Infinity)]; };
  if (dueOf(text)) cut(DUE.exec(wordsOf(runs)));
  cut(FINISHED.exec(wordsOf(runs)));
  const all = wordsOf(runs), start = all.length - all.trimStart().length;
  return wordsBetween(runs, start, start + all.replace(/[\s,;–—-]+$/, "").slice(start, start + MAX_TITLE).trimEnd().length);
}

export function noteTasks(content: string): PageTask[] {
  return rows(content.split("\n")).slice(0, MAX_TASKS).map(({ id, mark, text, group }) => {
    const due = dueOf(text), words = titleOf(text), title = wordsOf(words), runs = looksOf(words);
    const mail = linkedMail(MAIL.exec(text)?.[0]);
    return { id, title: title || text.slice(0, MAX_TITLE), ...(runs ? { runs } : {}), status: statusOf(mark), ...(due ? { due } : {}), ...(mail ? { mail } : {}), ...(group ? { group: group.slice(0, 120) } : {}) };
  });
}

/** Changes one box, or nothing when that task is no longer in the note. */
export function markTask(content: string, id: string, status: TaskStatus): string | undefined {
  const lines = content.split("\n");
  const row = rows(lines).find(item => item.id === id);
  if (!row) return;
  lines[row.line] = (lines[row.line] ?? "").replace(ROW, (_all, before: string, _mark: string, after: string, text: string, end: string) => before + MARKS[status] + after + text + end);
  return lines.join("\n");
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

export interface NewTask { title: string; due?: string; mail?: string }
/** Adds a task above the others, or at the end of a note that has none. */
export function addTask(content: string, { title, due, mail }: NewTask): string {
  const task = `- [ ] ${oneLine(title)}${mail ? ` [✉](${mailLink(mail)})` : ""}${due ? ` 📅 ${due}` : ""}`;
  const lines = content.split("\n");
  const first = rows(lines)[0];
  if (!first) return (content.trim() ? content.replace(/\s*$/, "\n\n") : "") + task + "\n";
  const ends = lines[first.line]?.endsWith("\r") ? "\r" : "";
  lines.splice(first.line, 0, task + ends);
  return lines.join("\n");
}

/** The words of a task with another title, without its day. What it looks like, its links and its email stay when the page would show just these words. */
function retitle(text: string, title: string): string {
  const next = rewrite(text, titleOf(text), title);
  return next !== undefined && wordsOf(titleOf(next)) === title ? next.replace(DUE, "") : title + (MAIL.exec(text)?.[0] ?? "");
}

/** Changes the words or the date of one task. New words give it a new ID, which is returned with the note. */
export function editTask(content: string, id: string, { title, due }: { title?: string; due?: string | null }): { content: string; id: string } | undefined {
  const lines = content.split("\n");
  const row = rows(lines).find(item => item.id === id);
  if (!row) return;
  const written = DUE.exec(row.text);
  const words = oneLine(title === undefined ? row.text.replace(DUE, "") : retitle(row.text, oneLine(title))), day = due === undefined ? written?.[1] : due;
  // The date keeps the form the note already uses.
  const next = words + (day ? ` ${written?.[0].trim().slice(0, -10) ?? "📅 "}${day}` : "");
  lines[row.line] = (lines[row.line] ?? "").replace(ROW, (_all, before: string, mark: string, after: string, _text: string, end: string) => before + mark + after + next + end);
  const changed = rows(lines).find(item => item.line === row.line);
  return changed && { content: lines.join("\n"), id: changed.id };
}

/** A deleted line as it was written, how far it was below the task above it, and the task that was under it. */
export interface RemovedTask { line: string; below: number; last?: string; next?: string }

export function removeTask(content: string, id: string): { content: string; removed: RemovedTask } | undefined {
  const lines = content.split("\n");
  const row = rows(lines).find(item => item.id === id);
  if (!row) return;
  const [line = ""] = lines.splice(row.line, 1);
  const left = rows(lines), last = left.findLast(item => item.line < row.line), next = left.find(item => item.line >= row.line);
  return { content: lines.join("\n"), removed: { line, below: row.line - (last?.line ?? 0), ...(last ? { last: last.id } : {}), ...(next ? { next: next.id } : {}) } };
}

export function readRemovedTask(value: unknown): RemovedTask | undefined {
  if (!isRecord(value)) return;
  const { line, below, last, next } = value;
  const id = (item: unknown): item is string | undefined => item === undefined || typeof item === "string" && /^[0-9a-f]{24}$/.test(item);
  return typeof line === "string" && line.length <= 5_000 && !line.includes("\n") && ROW.test(line) && Number.isSafeInteger(below) && Number(below) >= 0 && id(last) && id(next)
    ? { line, below: Number(below), ...(last ? { last } : {}), ...(next ? { next } : {}) } : undefined;
}

/** Puts a deleted task back where it was. What was written since `version` stays, so the place is found by the tasks around it. */
export function restoreTask(content: string, { line, below, last, next }: RemovedTask, version: string): string {
  const lines = content.split("\n"), known = rows(lines), same = tasksVersion(content) === version;
  const above = last === undefined ? { line: 0 } : rowIn(known, last, same);
  const under = above ? known.find(item => item.line > above.line || last === undefined) : rowIn(known, next, same);
  const end = lines.at(-1) ? lines.length : lines.length - 1;
  const at = above ? Math.min(above.line + below, under?.line ?? end) : under?.line;
  if (at === undefined) return (content.trim() ? content.replace(/\s*$/, "\n") : "") + line + "\n";
  lines.splice(at, 0, line);
  return lines.join("\n");
}
