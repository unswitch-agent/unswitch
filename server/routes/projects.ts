// Project CRUD routes (scoped chats, artifacts, instructions, personality, and memories).

import { Hono } from "hono";
import type { Project } from "../../shared/types.ts";
import { finishRemoval, removeArtifact } from "../store/artifacts.ts";
import { purgeProjectLearning } from "../learning/store.ts";
import { forgetTodayProject } from "../today/store.ts";
import { deleteProjectDocks } from "../docks/store.ts";
import { stopRun } from "../engine/run.ts";
import { forgetProjectMemories, removeProjectMemorySuggestions } from "../memory/store.ts";
import { emit, LOCAL_USER, newId, pauseWithoutProject, save, touchChat, user } from "../store/db.ts";
import { parseJsonObject, personalityFields } from "./validation.ts";

const uid = LOCAL_USER;
const TINTS: Project["tint"][] = ["indigo", "clay", "sage", "sand", "plum"];

export const projectRoutes = new Hono();

projectRoutes.post("/projects", async (c) => {
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  if (typeof body.name !== "string" || !body.name.trim()) return c.json({ error: "Give the project a name." }, 400);
  const state = user(uid);
  const now = Date.now();
  const project: Project = {
    id: newId("prj"),
    name: body.name.trim().slice(0, 60),
    description: (typeof body.description === "string" ? body.description : "").trim().slice(0, 200),
    instructions: "",
    tint: TINTS[state.projects.length % TINTS.length],
    createdAt: now,
    updatedAt: now,
    personality: null,
  };
  state.projects.unshift(project);
  emit(uid, { type: "projects", projects: state.projects });
  save();
  return c.json(project);
});

projectRoutes.patch("/projects/:id", async (c) => {
  const state = user(uid);
  const project = state.projects.find((p) => p.id === c.req.param("id"));
  if (!project) return c.json({ error: "That project no longer exists." }, 404);
  const input = await parseJsonObject(c);
  if (!input) return c.json({ error: "Expected a JSON object body." }, 400);
  const body = input;
  if (typeof body.name === "string" && body.name.trim()) project.name = body.name.trim().slice(0, 60);
  if (typeof body.description === "string") project.description = body.description.slice(0, 200);
  if (typeof body.instructions === "string") project.instructions = body.instructions.slice(0, 4000);
  if ("personality" in body) {
    const fields = body.personality === null ? null : personalityFields(body.personality);
    project.personality = fields && Object.keys(fields).length ? fields : null;
  }
  project.updatedAt = Date.now();
  emit(uid, { type: "projects", projects: state.projects });
  save();
  return c.json(project);
});

projectRoutes.delete("/projects/:id", (c) => {
  const state = user(uid);
  const id = c.req.param("id");
  const chats = state.chats.filter(chat => chat.projectId === id);
  for (const chat of chats) stopRun(chat.id);
  // Each of these saves by itself, so they come first, while the project and all that is in it are still there.
  deleteProjectDocks(uid, id);
  forgetTodayProject(uid, id);
  purgeProjectLearning(uid, id);
  try {
    for (const artifact of state.artifacts.filter(a => a.projectId === id)) removeArtifact(uid, artifact);
    // Nothing from here on may save. The profile must never hold a part of this, such as chats of a project that is gone.
    state.projects = state.projects.filter((p) => p.id !== id);
    for (const chat of chats) touchChat(uid, chat, { projectId: null, pinned: false }, { deferSave: true });
    forgetProjectMemories(uid, id);
    removeProjectMemorySuggestions(uid, id);
    for (const task of state.schedules) if (task.projectId === id) pauseWithoutProject(task);
    // Saves all of it at once, and only then deletes the files.
    if (finishRemoval().length) throw new Error("A file is still there.");
  } catch {
    // The window still shows the project, and deleting it again finishes this.
    return c.json({ error: "Could not remove all project files. Try again." }, 500);
  }
  emit(uid, { type: "projects", projects: state.projects });
  emit(uid, { type: "schedules", schedules: state.schedules });
  return c.json({ ok: true });
});
