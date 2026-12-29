// What someone types to connect Azure AI Foundry. The browser checks it for a quick answer and the broker checks it again.
import { isRecord } from "./record.ts";

/** Every Foundry resource answers under its own name on these Microsoft hosts. Nothing else is ever contacted. */
const HOSTS = [".openai.azure.com", ".services.ai.azure.com", ".cognitiveservices.azure.com"];
const RESOURCE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$/;
const DEPLOYMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The resource name from a name or from any address the Foundry portal shows, or undefined. */
export function azureResource(text: string): string | undefined {
  const typed = text.trim().toLowerCase();
  if (RESOURCE.test(typed)) return typed;
  const address = typed.includes("://") ? typed : `https://${typed}`;
  if (!URL.canParse(address)) return undefined;
  const { protocol, hostname, port, username, password } = new URL(address);
  if (protocol !== "https:" || port || username || password) return undefined;
  const host = HOSTS.find(end => hostname.endsWith(end));
  const name = host && hostname.slice(0, -host.length);
  return name && RESOURCE.test(name) ? name : undefined;
}

export const isAzureDeployment = (text: string) => DEPLOYMENT.test(text);

/** Sent with a connection test. The resource comes with a new key, the deployment with a model that is not set up yet. */
export interface AzureSetup {
  resource?: string;
  deployment?: string;
}

/** Undefined when any part is not usable, so a typing mistake never falls back to an older address. */
export function readAzureSetup(value: unknown): AzureSetup | undefined {
  if (!isRecord(value)) return undefined;
  const { resource, deployment } = value;
  if (resource !== undefined && (typeof resource !== "string" || azureResource(resource) !== resource)) return undefined;
  if (deployment !== undefined && (typeof deployment !== "string" || !isAzureDeployment(deployment))) return undefined;
  return { ...(resource ? { resource } : {}), ...(deployment ? { deployment } : {}) };
}

/** What is saved beside the key. The names are the ones chosen in Azure, by model. */
export interface AzureAccount {
  resource: string;
  deployments: Record<string, string>;
}
