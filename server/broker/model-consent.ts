// The runtime's Settings snapshot is not evidence of consent. Retain only individual
// choices signed by a paired browser, bound to the provider's current vault record.
import { isModelConsent, modelPermissionEdit, validModelProvider } from "../../shared/model-consent.ts";
import { isRecord } from "../../shared/record.ts";
import { MODEL_DISCLOSURE_CATEGORIES, type ModelDisclosureCategory } from "../../shared/types/settings.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";
import { randomUUID } from "node:crypto";

type Choice = ModelDisclosureCategory | "sensitive" | "images";
type Row = { provider: string; enrollment: string; choices: Choice[]; revision: string };
const key = "policy:model-consent:v1";
const conversation: readonly Choice[] = [...MODEL_DISCLOSURE_CATEGORIES, "sensitive"];
const choices: readonly Choice[] = [...conversation, "images"];

/** The sign-in a model choice belongs to. Claude Code keeps its own sign-in outside the vault, and signing in
 * or out there withdraws its choices, so it needs only a fixed name. */
export function modelIdentity(vault: EncryptedVaultStore, provider: string): string | null {
  return vault.credentialIdentity(provider) ?? (provider === "claude-code" && !vault.locked ? "claude-code" : null);
}

export class ModelConsent {
  constructor(private vault: EncryptedVaultStore) {}

  private rows(): Row[] {
    const rows = this.vault.readBlob<Row[]>(key);
    return Array.isArray(rows) ? rows.filter(row => row && typeof row.provider === "string" &&
      typeof row.enrollment === "string" && typeof row.revision === "string" &&
      Array.isArray(row.choices) && row.choices.every(choice => choices.includes(choice))) : [];
  }

  clear(provider?: string) {
    const rows = this.rows();
    const retained = provider ? rows.filter(row => row.provider !== provider) : [];
    if (retained.length !== rows.length) this.vault.commitPolicyBlobs({ [key]: retained }, { [key]: retained });
  }

  // The broker cannot independently separate memory, private file text and tool
  // outputs in a prompt. Partial choices must never authorize the whole envelope.
  complete(provider: string) {
    return this.covers(provider, conversation);
  }

  /** Text recognition sends one image and no chat content. It needs its own choice and grants no other. */
  images(provider: string) {
    return this.covers(provider, ["images"]);
  }

  private covers(provider: string, needed: readonly Choice[]) {
    const enrollment = modelIdentity(this.vault, provider);
    const row = enrollment && this.rows().find(r => r.provider === provider && r.enrollment === enrollment);
    return row && needed.every(choice => row.choices.includes(choice)) ? row.revision : undefined;
  }

  settings(provider: string, body: unknown, live: () => boolean) {
    if (!provider || !validModelProvider.test(provider)) return;
    const edit = modelPermissionEdit(body);
    if (!edit) return;
    return this.change(provider, edit.category === "reset" ? choices : [edit.category], edit.policy !== "ask", live);
  }

  card(body: unknown, live: () => boolean) {
    if (!isRecord(body) || body.decision !== "approve" || body.via !== "click" || body.always !== true ||
        !isModelConsent(body.modelConsent) || body.readAccess || body.openBudgetRead || body.webPermissionKind) return;
    const { provider, scope } = body.modelConsent;
    return this.change(provider, typeof scope === "string" ? [scope] : scope, true, live);
  }

  private change(provider: string, fields: readonly Choice[], allow: boolean, live: () => boolean) {
    const enrollment = modelIdentity(this.vault, provider);
    const prior = this.rows().find(row => row.provider === provider);
    return () => {
      const rows = this.rows();
      if (!live() || this.vault.locked || modelIdentity(this.vault, provider) !== enrollment ||
          rows.find(row => row.provider === provider)?.revision !== prior?.revision) throw new Error("Model permission changed.");
      if (!enrollment) return;
      const old = prior?.enrollment === enrollment ? prior.choices : [];
      const next = choices.filter(field => fields.includes(field) ? allow : old.includes(field));
      if (old.length === next.length && old.every(field => next.includes(field))) return;
      const retained = rows.filter(row => row.provider !== provider);
      if (next.length) retained.push({ provider, enrollment, choices: next, revision: randomUUID() });
      const patch = { [key]: retained };
      this.vault.commitPolicyBlobs(patch, allow ? {} : patch);
    };
  }
}
