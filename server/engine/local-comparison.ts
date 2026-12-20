import { weeklySections } from "../../shared/weekly-draft.ts";
import { completeOnce, getModelProvider } from "../core/providers.ts";
import { user } from "../store/db.ts";
import { recordRouteTrialOutcome } from "./routing.ts";
import { validateDraftSections } from "./validators.ts";

const comparing = new Set<string>();
const fixtures = [
  ["Decide date", "Built prototype", "Run tests"],
  ["Choose color", "Finished design", "Review layout"],
  ["Choose venue", "Confirmed speakers", "Print badges"],
];

// Pair the same synthetic tasks on two installed models. Never include user messages or invoke tools.
export async function compareLocalDrafts(userId: string, signal: AbortSignal) {
  const state = user(userId);
  const adapter = getModelProvider("local");
  if (!adapter?.localOnly || comparing.has(userId)) return;
  comparing.add(userId);
  try {
    const locale = state.settings.locale;
    const allowed = () => user(userId) === state && state.settings.locale === locale &&
      getModelProvider("local") === adapter && adapter.localOnly === true && !signal.aborted;
    const info = await adapter.listInfo();
    if (!allowed() || !info.localOnly || info.status !== "ready") return;
    const pair = info.models.filter(m => m.provider === "local").slice(0,2);
    if (pair.length !== 2 || pair[0]?.id === pair[1]?.id) return;
    const results = [];
    for (const model of pair) {
      const times: number[] = [];
      const scores: boolean[] = [];
      for (const fixture of fixtures) {
        const start = performance.now();
        const output = await completeOnce(model, "Write a weekly project update. Output only three Markdown sections with ## headings. Copy each provided value exactly under its heading.",
          JSON.stringify(Object.fromEntries(weeklySections.map((key,i) => [key,fixture[i]]))),
          { purpose:"local-comparison", userId, maxTokens:220, stillAllowed:allowed, signal });
        times.push(Math.round(performance.now() - start));
        const sections = output.trim().split(/^##[ \t]+/m);
        scores.push(validateDraftSections(output, weeklySections).ok && sections.length === 4 &&
          fixture.every((value,i) => sections[i+1]?.trim() === weeklySections[i] + "\n" + value));
      }
      results.push({model, scores, medianMs:times.sort((a,b)=>a-b)[1]!});
    }
    if (!allowed()) return;
    return results.map(({model,scores,medianMs}) => {
      for (const score of scores) recordRouteTrialOutcome("writing-draft",locale,model,score,medianMs);
      return {name:model.name, passed:scores.filter(Boolean).length, trials:scores.length, medianMs};
    });
  } finally {
    comparing.delete(userId);
  }
}
