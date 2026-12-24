// What the Calendar, Inbox and Tasks pages ask the app for beyond looking. Each change is signed on its own, and the vault
// lets exactly that one through.
import type { EventChange, MailChange, OutgoingMail } from "@shared/page-changes";
import type { CalendarPage, FolderPage, MailFolder, OpenMessage, PageAccount, TasksPage } from "@shared/pages";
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
  folders: (account: PageAccount) => apiRequest<{ folders: MailFolder[] }>("POST", "/pages/inbox/folders", { account }),
  folder: (account: PageAccount, folder: string) => apiRequest<FolderPage>("POST", "/pages/inbox/folder", { account, folder }),
  changeMail: (change: MailChange) => apiRequest<{ ok: true }>("POST", "/pages/inbox/changes", change),
  sendMail: (mail: OutgoingMail) => apiRequest<{ ok: true; missed?: string[] }>("POST", "/pages/inbox/send", mail),
  pictures: (urls: string[]) => apiRequest<{ pictures: Record<string, string> }>("POST", "/pages/inbox/pictures", { urls }),
  changeEvent: (change: EventChange) => apiRequest<CalendarPage>("POST", "/pages/calendar/changes", change),
  editTask: (id: string, change: { title?: string; due?: string | null }) => apiRequest<TasksPage & { changed: string }>("PATCH", `/pages/tasks/${encodeURIComponent(id)}`, change),
  deleteTask: (id: string) => apiRequest<TasksPage>("DELETE", `/pages/tasks/${encodeURIComponent(id)}`),
};

/** What went wrong with a change, in the person's language. */
export function changeProblem(err: unknown, t: PageT): string {
  const status = err instanceof ApiError ? err.status : undefined;
  if (status === 0 && err instanceof Error) return err.message;
  return t(status === 403 ? "change.notAllowed" : status === 404 ? "change.gone" : status === 409 ? "change.unsure" : "change.failed");
}
