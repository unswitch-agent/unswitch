// A checklist in a Markdown note, read and changed one line at a time. Everything else in the note stays as it was written.
import { createHash } from "node:crypto";
import type { TaskItem, TaskStatus } from "@unswitch/cards/tiles";

const ROW = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+\[)([ xX/])(\]\s+)(\S.*?)(\s*)$/;
const DUE = /\s*(?:📅\s*|\bdue:\s*)(\d{4}-\d{2}-\d{2})\b/iu;
const MARKS = { todo: " ", doing: "/", done: "x" } as const satisfies Record<TaskStatus, string>;
const MAX_TASKS = 300;

type Row = { line: number; id: string; mark: string; text: string; group?: string };

/** An ID comes from the words, so a task keeps it when lines move above it. Equal words are told apart by their order. */
function rows(lines: readonly string[]): Row[] {
  const found: Row[] = [];
  const seen = new Map<string, number>();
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
    if (!row) continue;
    const [, , state = " ", , text = ""] = row;
    const nth = (seen.get(text) ?? 0) + 1;
    seen.set(text, nth);
    found.push({ line, id: createHash("sha256").update(`${nth}\n${text}`).digest("hex").slice(0, 24), mark: state, text, ...(group ? { group } : {}) });
  }
  return found;
}

const statusOf = (mark: string): TaskStatus => mark === " " ? "todo" : mark === "/" ? "doing" : "done";

export function noteTasks(content: string): TaskItem[] {
  return rows(content.split("\n")).slice(0, MAX_TASKS).map(({ id, mark, text, group }) => {
    const due = DUE.exec(text)?.[1];
    const real = due && !Number.isNaN(Date.parse(due)) ? due : undefined;
    // Markdown marks are for the note. The page shows plain words.
    const title = (real ? text.replace(DUE, "") : text).replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/(\*\*|__|`|~~)(.+?)\1/g, "$2").trim().slice(0, 300);
    return { id, title: title || text.slice(0, 300), status: statusOf(mark), ...(real ? { due: real } : {}), ...(group ? { group: group.slice(0, 120) } : {}) };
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

/** Adds a task above the others, or at the end of a note that has none. */
export function addTask(content: string, title: string): string {
  const task = "- [ ] " + title.replace(/\s+/g, " ").trim();
  const lines = content.split("\n");
  const first = rows(lines)[0];
  if (!first) return (content.trim() ? content.replace(/\s*$/, "\n\n") : "") + task + "\n";
  const ends = lines[first.line]?.endsWith("\r") ? "\r" : "";
  lines.splice(first.line, 0, task + ends);
  return lines.join("\n");
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** Changes the words or the date of one task. Its ID comes from its words, so the new one is returned with the note. */
export function editTask(content: string, id: string, { title, due }: { title?: string; due?: string | null }): { content: string; id: string } | undefined {
  const lines = content.split("\n");
  const row = rows(lines).find(item => item.id === id);
  if (!row) return;
  const written = DUE.exec(row.text);
  const words = title === undefined ? oneLine(row.text.replace(DUE, "")) : oneLine(title), day = due === undefined ? written?.[1] : due;
  // The date keeps the form the note already uses.
  const next = words + (day ? ` ${/due:/i.test(written?.[0] ?? "") ? "due: " : "📅 "}${day}` : "");
  lines[row.line] = (lines[row.line] ?? "").replace(ROW, (_all, before: string, mark: string, after: string, _text: string, end: string) => before + mark + after + next + end);
  const changed = rows(lines).find(item => item.line === row.line);
  return changed && { content: lines.join("\n"), id: changed.id };
}

export function removeTask(content: string, id: string): string | undefined {
  const lines = content.split("\n");
  const row = rows(lines).find(item => item.id === id);
  if (!row) return;
  lines.splice(row.line, 1);
  return lines.join("\n");
}
