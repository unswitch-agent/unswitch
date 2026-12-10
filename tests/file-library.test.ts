import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Artifact, Chat, Project } from "../shared/types.ts";
import { artifactRoutes } from "../server/routes/artifacts.ts";
import { chatRoutes } from "../server/routes/chats.ts";
import { projectRoutes } from "../server/routes/projects.ts";
import { audioFile, writeAudioFile } from "../server/store/audio.ts";
import { readChatFile } from "../server/store/chat-files.ts";
import { LOCAL_USER, newId, resetUser, subscribe } from "../server/store/db.ts";

const json = (method: string, body: object) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const del = { method: "DELETE" };
const createProject = async (name: string): Promise<Project> => (await projectRoutes.request("/projects", json("POST", { name }))).json();
const createChat = async (projectId: string | null = null): Promise<Chat> => (await chatRoutes.request("/chats", json("POST", { projectId }))).json();
const upload = async (chat: Chat, name: string): Promise<Artifact> => {
  const res = await artifactRoutes.request(`/chats/${chat.id}/files?name=${name}`, { method: "POST", body: "original bytes" });
  assert.equal(res.status, 200);
  return res.json();
};

test("files follow a moved chat, survive chat deletion and are removed only with their owning project or by an explicit deletion", async () => {
  const state = resetUser(LOCAL_USER);
  const p = await createProject("Work");
  const other = await createProject("Other project");
  const projectChat = await createChat(p.id);
  const generalChat = await createChat();
  const otherChat = await createChat(other.id);
  const general = await upload(generalChat, "general.txt");
  const attached = await upload(projectChat, "attachment.txt");
  const unaffected = await upload(otherChat, "other.txt");
  const recording: Artifact = { kind: "audio", title: "Recording", id: newId("art"), chatId: projectChat.id, projectId: p.id, createdAt: 10 };
  const visual: Artifact = { ...recording, id: newId("art"), kind: "visual", title: "Chart" };
  const recordingPath = writeAudioFile(recording.id, "mp3", Buffer.from("recording bytes"));
  state.artifacts.push(visual, recording);

  await chatRoutes.request("/chats/" + generalChat.id, del);
  assert.equal(state.artifacts.find(a => a.id === general.id)?.projectId, null);
  assert.equal(readChatFile(general.id).toString(), "original bytes");
  await chatRoutes.request("/chats/" + projectChat.id, json("PATCH", { projectId: other.id }));
  assert.ok(state.artifacts.filter(a => a.chatId === projectChat.id).every(a => a.projectId === other.id));
  await chatRoutes.request("/chats/" + projectChat.id, json("PATCH", { projectId: p.id }));
  await chatRoutes.request("/chats/" + projectChat.id, del);
  assert.ok(existsSync(recordingPath));
  assert.equal(readChatFile(attached.id).toString(), "original bytes");
  assert.ok(state.artifacts.some(a => a.id === visual.id));
  assert.equal((await projectRoutes.request("/projects/" + p.id, del)).status, 200);
  assert.equal(existsSync(audioFile(recording.id, "mp3")), false);
  assert.throws(() => readChatFile(attached.id));
  assert.deepEqual(state.artifacts.map(a => a.id).sort(), [general.id, unaffected.id].sort());
  await artifactRoutes.request("/artifacts/" + general.id, del);
  assert.throws(() => readChatFile(general.id));
  assert.equal(readChatFile(unaffected.id).toString(), "original bytes");
});

test("deleting a saved file removes its attachment and artifact cards from a surviving chat and is safe to retry", async () => {
  const state = resetUser(LOCAL_USER);
  const project = await createProject("Reports");
  const chat = await createChat(project.id);
  const file = await upload(chat, "quarter.txt");
  const msg = state.messages[chat.id] = [{
    id: "m", chatId: chat.id, role: "user", createdAt: 1, status: "done", text: "Please keep this conversation.",
    attachments: [{ id: file.id, name: file.title, size: 14, mime: "text/plain" }],
    parts: [{ type: "artifact", id: "part", artifactId: file.id, title: file.title, subtitle: "", kind: "file" }],
  }];
  await projectRoutes.request("/projects/" + project.id, del);
  assert.equal(state.chats.find(c => c.id === chat.id)?.projectId, null);
  assert.deepEqual(msg[0].attachments, []);
  assert.deepEqual(msg[0].parts, []);
  assert.equal(msg[0].text, "Please keep this conversation.");
  assert.equal((await artifactRoutes.request("/artifacts/" + file.id, del)).status, 200);
  assert.equal((await artifactRoutes.request("/artifacts/" + file.id + "/download", { method: "POST" })).status, 404);
});

test("an upload that began in a deleted project cannot finish in General", async () => {
  const state = resetUser(LOCAL_USER);
  const project = await createProject("Temporary");
  const chat = await createChat(project.id);
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { body = controller; started(); } }, { highWaterMark: 0 });
  const pending = artifactRoutes.request(`/chats/${chat.id}/files?name=late.txt`, { method: "POST", body: stream, duplex: "half" } as RequestInit);
  await reading;
  await projectRoutes.request("/projects/" + project.id, del);
  body.enqueue(Buffer.from("late"));
  body.close();
  assert.equal((await pending).status, 409);
  assert.deepEqual(state.artifacts, []);
});

test("moving a chat to a project bumps the destination project's updatedAt, clears cross-scope pins, and emits projects/chat/artifact events", async (t) => {
  const state = resetUser(LOCAL_USER);
  const first = await createProject("First");
  const second = await createProject("Second");
  const storedSecond = state.projects.find((p) => p.id === second.id)!;
  storedSecond.updatedAt = 1000;
  const chat = await createChat(first.id);
  await upload(chat, "moving.txt");
  const pinRes = await chatRoutes.request("/chats/" + chat.id, json("PATCH", { pinned: true }));
  assert.equal(pinRes.status, 200);
  assert.equal((await pinRes.json()).pinned, true);

  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const unsubscribe = subscribe(LOCAL_USER, (ev) => events.push(ev as { type: string; [key: string]: unknown }));
  t.after(() => unsubscribe());

  const moveRes = await chatRoutes.request("/chats/" + chat.id, json("PATCH", { projectId: second.id }));
  assert.equal(moveRes.status, 200);
  const moved = await moveRes.json();
  assert.equal(moved.projectId, second.id);
  assert.equal(moved.pinned, false);
  assert.ok(storedSecond.updatedAt > 1000);
  assert.ok(events.some((e) => e.type === "artifact"));
  assert.ok(events.some((e) => e.type === "chat.upsert"));
  const projectsEvent = events.find((e) => e.type === "projects") as { type: "projects"; projects: Project[] } | undefined;
  assert.ok(projectsEvent);
  assert.ok(projectsEvent.projects.find((p) => p.id === second.id)!.updatedAt === storedSecond.updatedAt);
});
