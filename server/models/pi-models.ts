// Shared Pi model registry factory & client identity used by both the runtime and the Vault Broker.
import { type ClientIdentity, createModels, type Models, type OAuthAuth } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { BRAND, brandCopy } from "../../shared/brand.ts";
import { vaultOnlyAuthContext } from "../store/credentials.ts";
import { APP_VERSION } from "../version.ts";
import { buildAzureProvider } from "./azure-models.ts";
import { buildOwnServerProviders } from "./own-servers.ts";
import { buildOpenRouterProvider } from "./openrouter-models.ts";
import { buildTrustedRouterProvider } from "./trustedrouter-models.ts";

export const APP_IDENTITY: ClientIdentity = {
  userAgent: { custom: `${BRAND.id}/${APP_VERSION}` },
  attribution: {
    name: brandCopy("en").name,
    url: BRAND.websiteUrl,
    categories: ["personal-agent", "general-chat"],
  },
};

/** Only the Vault Broker signs in, so only it brings `openRouterSignIn`. */
export function createPiModels(credentials: NonNullable<Parameters<typeof createModels>[0]>["credentials"], openRouterSignIn?: OAuthAuth["login"]): Models {
  const models = createModels({ authContext: vaultOnlyAuthContext, credentials, identity: APP_IDENTITY });
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  models.setProvider(googleProvider());
  models.setProvider(mistralProvider());
  models.setProvider(buildAzureProvider());
  models.setProvider(buildOpenRouterProvider(openRouterSignIn));
  models.setProvider(buildTrustedRouterProvider());
  for (const provider of buildOwnServerProviders()) models.setProvider(provider);
  return models;
}
