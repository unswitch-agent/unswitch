// Declarative skills (skills/) and code-backed plugins (plugins/) types.

import type { ConnectionRequirement } from "../connection-requirements.ts";

export type ExtensionKind = "skill" | "plugin";
export type ExtensionSource = "built-in" | "user";
export type PluginState = "available" | "ready" | "needs-attention";

export interface SkillReferenceDoc {
  name: string;
  content: string;
}

/**
 * Either a declarative skill (loaded from `skills/<id>/SKILL.md` or `<DATA_DIR>/skills/`)
 * or a code-backed plugin (loaded from `plugins/<id>/`).
 */
export interface Plugin {
  /** A revocable approval for sending filters with verified reads. */
  lookupDisclosureTrusted?: boolean;
  id: string;
  name: string;
  description: string;
  kind: ExtensionKind;
  source: ExtensionSource;
  /** Localized display category label (e.g. "Documents & Design"). */
  category: string;
  /** Stable canonical category slug (e.g. "documents", "finance", or "custom:<slug>"). */
  categoryId?: string;
  /** Optional keywords that improve local catalog & UI search. */
  tags?: string[];
  version: string;
  publisher: string;
  /** SPDX license identifier when adapted from permissive third-party sources (e.g. "Apache-2.0", "MIT"). */
  license?: string;
  /** Short plain-language attribution shown in the details modal. */
  attribution?: string;
  requires: ConnectionRequirement[];
  state: PluginState;
  /** Longer explanation in plain words. */
  about?: string;
  /** What it does, one step per line. */
  does?: string[];
  /** Things the person can ask once it is enabled. */
  examples?: string[];
  /** Exact instructions given to the assistant while this skill/plugin is active (may be lazy-loaded via GET /api/plugins/:id). */
  instructions?: string;
  /** Safe reference filenames bundled under `<skillDir>/references/`. */
  referenceNames?: string[];
  /** Full text of bundled reference guides (populated by GET /api/plugins/:id for inspection). */
  references?: SkillReferenceDoc[];
  /** What additional ability a plugin adds beyond written instructions. */
  adds?: string;
  /** True when this plugin registers a custom settings panel in the UI. */
  hasSettings?: boolean;
  /** An idea being tried out. It is listed under Settings → Experimental and only while that is on. */
  experimental?: boolean;
  /** True when this enabled plugin still needs user configuration (for example an API key). */
  needsSetup?: boolean;
}
