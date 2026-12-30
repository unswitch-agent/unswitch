// The skills a person made. Whatever brings one into use takes a click: a spoken yes can't approve what they have not read.
import { type Context, Hono } from "hono";
import { MAX_SAVED_SKILLS } from "../../shared/saved-skills.ts";
import { message, type RuntimeMessageKey } from "../../shared/messages.ts";
import { draftSkill, SkillDraftError } from "../saved-skills/draft.ts";
import { deleteSkill, importSkill, listSkills, saveSkill, shownSkills, type SkillResult, switchSkill } from "../saved-skills/store.ts";
import { exportSkill } from "../saved-skills/transfer.ts";
import { onRunCompleted } from "../engine/run.ts";
import { emit, LOCAL_USER, user } from "../store/db.ts";
import { parseJsonObject } from "./validation.ts";

const uid = LOCAL_USER;
// Writing the draft needs the whole answer, so the review of a skill that was asked for in words waits for its end.
onRunCompleted(({ userId, chatId, status }) => {
  const parts = status === "done" ? user(userId).messages[chatId]?.at(-1)?.parts : undefined;
  if (parts?.some(part => part.type === "activity" && part.skillReview)) emit(userId, { type: "skill.review", chatId });
});
export const savedSkillRoutes = new Hono();

const REASONS = { gone: "skill.gone", changed: "skill.edited", full: "skill.full" } as const satisfies Record<string, RuntimeMessageKey>;
const say = (key: RuntimeMessageKey, vars?: Record<string, string | number>) => message(user(uid).settings.locale, key, vars);
function answer(c: Context, result: SkillResult, status: 200 | 201 = 200) {
  if (result.ok) return c.json({ skill: shownSkills(uid).find(({ id }) => id === result.skill.id) }, status);
  return c.json({ error: result.reason ? say(REASONS[result.reason], { count: MAX_SAVED_SKILLS }) : say("skill.refused"), ...(result.problem ? { problem: result.problem } : {}) }, result.status);
}

savedSkillRoutes.post("/chats/:id/skill-draft", async c => {
  try {
    return c.json(await draftSkill(uid, c.req.param("id"), c.req.raw.signal));
  } catch (error) {
    if (error instanceof SkillDraftError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

savedSkillRoutes.post("/saved-skills", async c => {
  const body = await parseJsonObject(c);
  if (typeof body?.name !== "string" || typeof body.text !== "string") return c.json({ error: "Expected a name and a text." }, 400);
  if (body.via !== "click") return c.json({ error: say("skill.onScreen") }, 403);
  if (body.id !== undefined && (typeof body.id !== "string" || !Number.isSafeInteger(body.version))) return c.json({ error: "Open the skill again before saving it." }, 400);
  return answer(c, saveSkill(uid, {
    name: body.name, text: body.text,
    ...(typeof body.id === "string" ? { id: body.id, version: Number(body.version) } : {}),
    ...(typeof body.chatId === "string" ? { chatId: body.chatId } : {}),
  }), body.id === undefined ? 201 : 200);
});

savedSkillRoutes.post("/saved-skills/import", async c => {
  const body = await parseJsonObject(c), result = body && importSkill(uid, body.file);
  return result ? answer(c, result, 201) : c.json({ error: say("skill.noFile") }, 400);
});

savedSkillRoutes.post("/saved-skills/:id/switch", async c => {
  const body = await parseJsonObject(c);
  if (typeof body?.on !== "boolean") return c.json({ error: "Say whether it is on." }, 400);
  if (body.on && body.via !== "click") return c.json({ error: say("skill.onScreen") }, 403);
  return answer(c, switchSkill(uid, c.req.param("id"), body.on));
});

savedSkillRoutes.get("/saved-skills/:id/earlier", c => {
  const skill = listSkills(uid).find(({ id }) => id === c.req.param("id"));
  return skill ? c.json({ earlier: skill.earlier ?? [] }) : c.json({ error: say("skill.gone") }, 404);
});

savedSkillRoutes.get("/saved-skills/:id/export", c => {
  const skill = listSkills(uid).find(({ id }) => id === c.req.param("id"));
  return skill ? c.json(exportSkill(skill)) : c.json({ error: say("skill.gone") }, 404);
});

savedSkillRoutes.delete("/saved-skills/:id", c => deleteSkill(uid, c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: say("skill.gone") }, 404));
