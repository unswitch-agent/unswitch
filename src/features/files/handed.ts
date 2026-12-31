// What was sent here from elsewhere on this computer: files and folders, selected text, links, or a part of the screen. This
// window fetches copies of the files under an ID that works once. A folder is never copied: the computer asks whether the
// assistant may read it, unless it is shared already. What the share menu of a phone gave comes from the phone itself.
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { type Handed, type HandedFolder, type LeftOut, webLinks } from "@shared/handed-files";
import type { ShownSkill } from "@shared/saved-skills";
import type { Attachment } from "@shared/types";
import { startChat } from "@/features/chat/startChat";
import { api, ApiError } from "@/lib/api";
import { toAttachment } from "@/lib/attachments";
import { isShared } from "@/lib/browserSession";
import { t } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import { NEW } from "./handedOver";
import { typeByName } from "./media-file";
import { forgetShared, sharedFile, takeShared } from "./shared";

export interface Left { name: string; why: LeftOut | "declined" | "failed" | "online" | "long" }
export type Step =
  | { kind: "files"; done: number; of: number; slow?: { name: string; leave: () => void } }
  | { kind: "folder"; folder: HandedFolder }
  | { kind: "left"; left: Left[]; more: number; some: boolean; skill?: ShownSkill };
interface Arrived { attachments: Attachment[]; folders: string[]; links: string[]; left: Left[]; more: number; skill?: ShownSkill; choose: boolean }

/** From then on the window says why a file may take long, and offers to go on without it. */
const SLOW_MS = 4_000;

/** Strict mode asks twice, and the ID works once. */
const asked = new Map<string, Promise<Handed>>();
function take(id: string): Promise<Handed> {
  const answer = asked.get(id) ?? (isShared(id) ? takeShared(id) : api.takeHanded(id));
  asked.set(id, answer);
  return answer;
}

async function receive(id: string, show: (step: Step) => void, signal: AbortSignal): Promise<Arrived> {
  const handed = await take(id), left: Left[] = [...handed.left, ...(handed.cut ? [{ name: t("files.handed.selection"), why: "long" as const }] : [])], attachments: Attachment[] = [], folders: string[] = [];
  for (const [at, sent] of handed.files.entries()) {
    const file = { ...sent, name: sent.from === "selection" ? `${t("files.handed.selection")}.txt` : sent.from === "screen" ? `${t("files.handed.screen")}.png` : sent.name };
    signal.throwIfAborted();
    const step = { kind: "files", done: at, of: handed.files.length } as const, leaving = new AbortController();
    show(step);
    const slow = setTimeout(() => show({ ...step, slow: { name: file.name, leave: () => leaving.abort() } }), SLOW_MS);
    try {
      const bytes = await (isShared(id) ? sharedFile(id, file.index) : api.handedFile(id, file.index, AbortSignal.any([signal, leaving.signal])));
      if (bytes.size !== file.bytes) throw new Error("Incomplete file.");
      attachments.push(await toAttachment(new File([bytes], file.name, { type: typeByName(file.name) || bytes.type })));
    } catch (error) {
      if (signal.aborted) throw error;
      left.push({ name: file.name, why: leaving.signal.aborted ? "online" : "failed" });
    } finally {
      clearTimeout(slow);
    }
  }
  for (const folder of handed.folders) {
    signal.throwIfAborted();
    if (!folder.shared) {
      show({ kind: "folder", folder });
      try {
        const shared = await api.addFolder(folder.path, "read");
        useApp.getState().set({ folders: shared });
      } catch {
        left.push({ name: folder.name, why: "declined" });
        continue;
      }
    }
    folders.push(folder.path);
  }
  signal.throwIfAborted();
  const skill = handed.skill ? useApp.getState().savedSkills.find(item => item.id === handed.skill && item.state === "on") : undefined;
  if (handed.skill && !skill) useApp.getState().toast(t("files.handed.noSkill"), "bad");
  return { attachments, folders, links: webLinks(handed.links ?? []), left, more: handed.more ?? 0, skill, choose: !!handed.choose || !!handed.skill && !skill };
}

/** Fetches what was sent, then starts the skill that was chosen, or puts everything in a new message and sends nothing. */
export function useHanded(id: string) {
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>();
  const [arrived, setArrived] = useState<Arrived>();
  const close = useCallback(() => {
    if (useApp.getState().handedId === id) useApp.getState().set({ handedId: null });
    // Whoever closes this has all of it in the message, or does not want it.
    if (isShared(id)) void forgetShared(id);
  }, [id]);

  const go = useCallback(async ({ attachments, folders, links, skill, choose }: Arrived) => {
    close();
    const app = useApp.getState(), named = [...folders.map(path => t("files.handed.folder", { path })), ...links].join("\n");
    if (skill) {
      const chat = await startChat(NEW, named, { attachments, skill: { id: skill.id, version: skill.version } });
      if (chat) return void navigate(chat);
    }
    // Nothing was sent, so all of it waits in the message.
    if (named) app.setDraft(NEW, [app.drafts[NEW]?.trim(), named].filter(Boolean).join("\n"));
    app.set({ handedOver: { id, attachments, choose } });
    navigate("/", { state: { handed: id } });
  }, [close, id, navigate]);

  useEffect(() => {
    const stopping = new AbortController();
    receive(id, setStep, stopping.signal).then(all => {
      if (stopping.signal.aborted) return;
      if (!all.left.length && !all.more) return go(all);
      setArrived(all);
      setStep({ kind: "left", left: all.left, more: all.more, some: all.attachments.length + all.folders.length + all.links.length > 0, skill: all.skill });
    }).catch((error: unknown) => {
      if (stopping.signal.aborted) return;
      useApp.getState().toast(error instanceof ApiError || isShared(id) && error instanceof Error ? error.message : t("common.actionFailed"), "bad");
      close();
    });
    return () => stopping.abort();
  }, [id, go, close]);

  return { step, close, goOn: () => { if (arrived) void go(arrived); } };
}
