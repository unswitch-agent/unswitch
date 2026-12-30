// What the Calendar, Inbox and Tasks pages ask the app for beyond looking. Each change is signed on its own, and the vault
// lets exactly that one through.
import type { EventChange, MailAnswer, MailChange, OutgoingMail } from "@shared/page-changes";
import type { CalendarPage, EventDetails, FolderPage, KeepAmount, MailFolder, MailFound, MailKept, MailUnread, OpenMessage, PageAccount, TaskChanged, TaskPlace, TasksPage } from "@shared/pages";
import { ApiError, apiFetch, apiRequest } from "@/lib/api";
import type { PageT } from "./usePageT";

const message = (id: string) => `/pages/inbox/messages/${encodeURIComponent(id)}`;

export const pageApi = {
  openMessage: (id: string) => apiRequest<OpenMessage>("GET", message(id)),
  file: async (id: string, part: string): Promise<Blob> => {
    const answer = await apiFetch(`/api${message(id)}/files/${encodeURIComponent(part)}`);
    if (!answer.ok) throw new ApiError("The file could not be read.", answer.status);
    return answer.blob();
  },
  /** `kept`: as it was last time, which is there at once. Without that, or when nothing is known yet, the account is asked. */
  folders: (account: PageAccount, kept: boolean) => apiRequest<{ folders: MailFolder[]; kept?: true }>("POST", "/pages/inbox/folders", { account, kept }),
  /** `due`: read again only when it is time for it. */
  folder: (account: PageAccount, folder: string, when: { kept?: true; due?: true } = {}) => apiRequest<FolderPage>("POST", "/pages/inbox/folder", { account, folder, ...when }),
  /** In every account, or in one folder. */
  search: (query: string, place?: { account: PageAccount; folder: string }) => apiRequest<{ found: MailFound[] }>("POST", "/pages/inbox/search", { query, ...place }),
  /** The same, only in the mail that is kept on this computer. */
  searchKept: (query: string, place?: { account: PageAccount; folder: string }) => apiRequest<{ found: MailFound[] }>("POST", "/pages/inbox/search", { query, kept: true, ...place }),
  /** Unread mail that is kept on this computer beyond the list, with up to `limit` rows of each account. */
  unread: (query: string, limit: number, place?: { account: PageAccount; folder: string }) => apiRequest<{ found: MailUnread[] }>("POST", "/pages/inbox/unread", { query, limit, ...place }),
  kept: () => apiRequest<{ kept: MailKept[] }>("GET", "/pages/inbox/kept"),
  keep: (account: PageAccount, amount: KeepAmount) => apiRequest<{ kept: MailKept[] }>("PUT", "/pages/inbox/kept", { account, amount }),
  /** The email behind a task or an event. */
  linked: (messageId: string) => apiRequest<{ found: MailFound[] }>("POST", "/pages/inbox/linked", { messageId }),
  changeMail: (change: MailChange) => apiRequest<{ ok: true; undo?: MailChange[]; revision: number }>("POST", "/pages/inbox/changes", change),
  /** A file waits in the app until the message that names it is sent. */
  sendFile: async (file: Blob): Promise<void> => {
    const answer = await apiFetch("/api/pages/inbox/files", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
    if (!answer.ok) throw new ApiError("The file could not be sent.", answer.status);
  },
  sendMail: (mail: OutgoingMail) => apiRequest<MailAnswer>("POST", "/pages/inbox/send", mail),
  keepDraft: (mail: OutgoingMail) => apiRequest<{ ok: true }>("POST", "/pages/inbox/drafts", mail),
  pictures: (urls: string[]) => apiRequest<{ pictures: Record<string, string> }>("POST", "/pages/inbox/pictures", { urls }),
  /** The rest of an event, read from its account now. */
  eventDetails: (account: PageAccount, id: string) => apiRequest<EventDetails>("POST", "/pages/calendar/details", { account, id }),
  changeEvent: (change: EventChange) => apiRequest<CalendarPage>("POST", "/pages/calendar/changes", change),
  addTask: (task: { title: string; due?: string; mail?: string }) => apiRequest<TasksPage & Partial<TaskChanged>>("POST", "/pages/tasks", task),
  editTask: ({ id, note }: TaskPlace, change: { title?: string; due?: string | null }) => apiRequest<TaskChanged>("PATCH", `/pages/tasks/${encodeURIComponent(id)}`, { note, ...change }),
  deleteTask: ({ id, note }: TaskPlace) => apiRequest<TasksPage & { removed?: object }>("DELETE", `/pages/tasks/${encodeURIComponent(id)}`, { note }),
  moveTasks: () => apiRequest<TasksPage>("POST", "/pages/tasks/move"),
  putTaskBack: (task: object) => apiRequest<TasksPage>("POST", "/pages/tasks/restore", task),
};

/** What went wrong with a change, in the person's language. */
export function changeProblem(err: unknown, t: PageT): string {
  const status = err instanceof ApiError ? err.status : undefined;
  if (status === 0 && err instanceof Error) return err.message;
  return t(status === 403 ? "change.notAllowed" : status === 404 ? "change.gone" : status === 409 ? "change.unsure" : "change.failed");
}
