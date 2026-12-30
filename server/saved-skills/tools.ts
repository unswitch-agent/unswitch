// Someone can also ask for a skill in words. The assistant then opens the review and hands nothing over: the draft is written
// from the chat itself, and only a press on the screen saves it.
import { obj } from "@earendil-works/pi-schema";
import { registerToolProvider, type ToolSpec } from "../core/tools.ts";

export const SKILL_SAVE = "skill_save";

export const skillSave: ToolSpec = {
  name: SKILL_SAVE,
  scheduledConnector: "skills",
  label: "Open the skill review",
  readsPrivateData: false,
  readsUntrustedExternal: false,
  description: "Open the review where the person saves this chat as a skill to start again later. Use it when they ask to make or save a skill. Unswitch writes the skill from the chat, and nothing is saved until they approve it on the screen.",
  parameters: obj({}),
  running: () => "Opening the skill review",
  run: () => ({
    text: "Status: ok. The review opens when this answer ends. Say in one short sentence that they can look it over and approve it on the screen. Do not write the skill out, and do not say that it is saved.",
    summary: "Opened the skill review",
    skillReview: true,
  }),
};

registerToolProvider({ id: "saved-skills", tools: ({ scheduled }) => scheduled ? [] : [skillSave] });
