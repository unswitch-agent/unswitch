// Single source of truth for personality presets (used by Setup and Settings → Personality).

import type { Personality, PersonalityPreset } from "@shared/types";
import type { MessageKey } from "./i18n";

export type PersonalityDials = Pick<Personality, "tone" | "verbosity" | "formatting" | "initiative">;
export type PresetId = Exclude<PersonalityPreset, "custom">;

export interface PersonalityPresetDef {
  id: PresetId;
  nameKey: MessageKey;
  blurbKey: MessageKey;
  sampleKey: MessageKey;
  dials: PersonalityDials;
}

export const PERSONALITY_PRESETS: readonly PersonalityPresetDef[] = [
  {
    id: "balanced",
    nameKey: "personality.preset.balanced.name",
    blurbKey: "personality.preset.balanced.blurb",
    sampleKey: "personality.preset.balanced.sample",
    dials: { tone: "warm", verbosity: "balanced", formatting: "balanced", initiative: "balanced" },
  },
  {
    id: "concise",
    nameKey: "personality.preset.concise.name",
    blurbKey: "personality.preset.concise.blurb",
    sampleKey: "personality.preset.concise.sample",
    dials: { tone: "direct", verbosity: "brief", formatting: "minimal", initiative: "balanced" },
  },
  {
    id: "warm",
    nameKey: "personality.preset.warm.name",
    blurbKey: "personality.preset.warm.blurb",
    sampleKey: "personality.preset.warm.sample",
    dials: { tone: "warm", verbosity: "detailed", formatting: "balanced", initiative: "proactive" },
  },
  {
    id: "formal",
    nameKey: "personality.preset.formal.name",
    blurbKey: "personality.preset.formal.blurb",
    sampleKey: "personality.preset.formal.sample",
    dials: { tone: "neutral", verbosity: "balanced", formatting: "structured", initiative: "ask-first" },
  },
];

export function matchPersonalityPreset(d: PersonalityDials): PersonalityPreset {
  const hit = PERSONALITY_PRESETS.find(
    (p) =>
      p.dials.tone === d.tone &&
      p.dials.verbosity === d.verbosity &&
      p.dials.formatting === d.formatting &&
      p.dials.initiative === d.initiative,
  );
  return hit ? hit.id : "custom";
}
