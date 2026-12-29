// Azure AI Foundry: GPT, DeepSeek and Claude on a resource of the person's own, with one of its API keys.
// GPT and DeepSeek: https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle
// Claude: https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry
import { AsyncLocalStorage } from "node:async_hooks";
import type { Api, Model, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { azureProvider } from "@earendil-works/pi-ai/providers/azure";
import { type AzureAccount, azureResource, isAzureDeployment } from "../../shared/azure.ts";
import { isRecord } from "../../shared/record.ts";

const RESOURCE = "AZURE_RESOURCE";
const DEPLOYMENTS = "AZURE_DEPLOYMENTS";

/** The account travels in the credential's own settings, so removing the key removes it too. */
export function azureSettings({ resource, deployments }: AzureAccount): Record<string, string> {
  return { [RESOURCE]: resource, [DEPLOYMENTS]: JSON.stringify(deployments) };
}

/** Reads those settings again and drops whatever does not pass the same checks as a new setup. */
export function azureAccount(settings: Record<string, string> | undefined): AzureAccount | undefined {
  const resource = azureResource(settings?.[RESOURCE] ?? "");
  if (!resource || resource !== settings?.[RESOURCE]) return undefined;
  let saved: unknown;
  try { saved = JSON.parse(settings[DEPLOYMENTS] ?? "{}"); } catch { return undefined; }
  if (!isRecord(saved)) return undefined;
  return {
    resource,
    deployments: Object.fromEntries(Object.entries(saved).filter((row): row is [string, string] =>
      typeof row[1] === "string" && isAzureDeployment(row[1]))),
  };
}

const requestOrigin = new AsyncLocalStorage<string>();
/** The one Azure address the model request in progress may reach. Undefined outside such a request. */
export const azureRequestOrigin = () => requestOrigin.getStore();

/** Anthropic's own server can answer with another model when one refuses. Foundry rejects requests that ask for it. */
function onFoundry(model: Model<"anthropic-messages">): Model<Api> {
  const { allowedFallbackModels: _unsupported, ...compat } = model.compat ?? {};
  return { ...model, provider: "azure", baseUrl: "", compat };
}

function deploymentPayload(deployment: string, options: SimpleStreamOptions | undefined): SimpleStreamOptions["onPayload"] {
  return async (payload, model) => {
    if (!isRecord(payload)) throw new Error("Unexpected Azure request format.");
    const sent = { ...payload, model: deployment };
    return (await options?.onPayload?.(sent, model)) ?? sent;
  };
}

export function buildAzureProvider(): Provider<Api> {
  const base = azureProvider();
  const claude = anthropicMessagesApi();
  const claudeModels = anthropicProvider().getModels().filter(m => !/-\d{8}$/.test(m.id)).map(onFoundry);
  const models: readonly Model<Api>[] = [...base.getModels(), ...claudeModels];
  const streamSimple: Provider<Api>["streamSimple"] = (model, context, options) => {
    const account = azureAccount(options?.env);
    const deployment = account && Object.hasOwn(account.deployments, model.id) ? account.deployments[model.id] : undefined;
    if (!account || !deployment) {
      return lazyStream(model, async () => { throw new Error(`Azure deployment not found for ${model.id}. Set this model up in Settings first.`); });
    }
    const isClaude = model.api === "anthropic-messages";
    const origin = `https://${account.resource}${isClaude ? ".services.ai.azure.com" : ".openai.azure.com"}`;
    const baseUrl = origin + (isClaude ? "/anthropic" : "/openai/v1");
    // Every setting is given here. Otherwise the library reads variables of the same name from this computer.
    const env = { AZURE_OPENAI_BASE_URL: baseUrl, AZURE_OPENAI_API_VERSION: "v1", AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${model.id}=${deployment}` };
    return requestOrigin.run(origin, () => isClaude
      ? claude.streamSimple({ ...model, baseUrl }, context, { ...options, env, onPayload: deploymentPayload(deployment, options) })
      : base.streamSimple(model as Model<"azure-openai-responses" | "openai-completions">, context, { ...options, env }));
  };
  return {
    ...base,
    name: "Azure AI Foundry",
    getModels: () => models,
    getAllModels: () => models,
    streamSimple,
    stream: (model) => lazyStream(model, async () => { throw new Error("Unsupported Azure request."); }),
  };
}
