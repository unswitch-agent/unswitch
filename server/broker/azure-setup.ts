// An Azure address is typed by the person, so only a request their paired browser signed may introduce one.
// The runtime names a model and passes the key along. It never says where that key goes.
import { type AzureAccount, type AzureSetup, readAzureSetup } from "../../shared/azure.ts";
import { isRecord } from "../../shared/record.ts";
import { azureAccount, azureSettings } from "../models/azure-models.ts";
import { sameSecret } from "../security/same-secret.ts";
import type { EncryptedVaultStore } from "../store/credentials.ts";

const LIFETIME_MS = 60_000;
const sameKey = (a: string | undefined, b: string | undefined) => a && b ? sameSecret(a, b) : !a && !b;

export class AzureSetups {
  private approved?: { modelId: string; key?: string; setup: AzureSetup; valid: () => boolean };

  constructor(private readonly vault: Pick<EncryptedVaultStore, "read" | "modify" | "writeSecret">) {}

  /** Called with the verified body of a connection test. What it returns replaces any earlier approval, also when this body is not usable. */
  review(body: unknown, live: () => boolean): () => void {
    const setup = isRecord(body) ? body.azure === undefined ? {} : readAzureSetup(body.azure) : undefined;
    const modelId = isRecord(body) && typeof body.modelId === "string" ? body.modelId : "";
    const key = isRecord(body) && typeof body.key === "string" ? body.key.trim() : undefined;
    return () => {
      const expires = Date.now() + LIFETIME_MS;
      const approved = setup && modelId ? { modelId, key, setup, valid: () => Date.now() < expires && live() } : undefined;
      this.approved = approved;
      // A test that never starts must not leave the typed key in memory.
      setTimeout(() => { if (this.approved === approved) this.approved = undefined; }, LIFETIME_MS).unref();
    };
  }

  /** The account a connection test may use: what is saved, with the approved change applied. Each approval works once. */
  async take(modelId: string, key: string | undefined): Promise<AzureAccount | undefined> {
    const approved = this.approved;
    this.approved = undefined;
    const saved = await this.vault.read("azure");
    const current = saved?.type === "api_key" ? azureAccount(saved.env) : undefined;
    if (approved?.modelId !== modelId || !sameKey(approved.key, key) || !approved.valid()) {
      // A new key needs an address signed with it. Testing a saved model again changes nothing.
      return key ? undefined : current;
    }
    const { resource = key ? undefined : current?.resource, deployment } = approved.setup;
    // The saved key belongs to the saved resource. Another resource needs its own key.
    if (!resource || (!key && resource !== current?.resource)) return undefined;
    const kept = current?.resource === resource ? current.deployments : {};
    return { resource, deployments: deployment ? { ...kept, [modelId]: deployment } : kept };
  }

  /** Called after the model answered. Without a key, only the name of its deployment is added to the saved account. */
  async save(account: AzureAccount, modelId: string, key: string | undefined): Promise<void> {
    if (key) return this.vault.writeSecret("azure", key, azureSettings(account));
    const deployment = account.deployments[modelId];
    if (!deployment) return;
    await this.vault.modify("azure", async saved => {
      const current = saved?.type === "api_key" ? azureAccount(saved.env) : undefined;
      // The account was removed or replaced while the test ran, or it already has this deployment.
      if (!saved || current?.resource !== account.resource || current.deployments[modelId] === deployment) return undefined;
      return { ...saved, env: azureSettings({ ...current, deployments: { ...current.deployments, [modelId]: deployment } }) };
    });
  }
}
