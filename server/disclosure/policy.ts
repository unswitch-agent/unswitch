import { brandCopy } from "../../shared/brand.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { DisclosureInput, Exposure } from "../../shared/disclosure.ts";
import { getBrokerClient } from "../broker/client.ts";
import type { ApprovalRequest, OutboundDisclosure, ReadDisclosureRequest, Review } from "../core/tools.ts";
import { disclosureBeforeClassifier } from "./precheck.ts";

export type { OutboundDisclosure };

export async function assessDisclosure(
  input: DisclosureInput,
  opaque: boolean,
  signal?: AbortSignal,
  extraPrivateTokens: readonly string[] = [],
  skipClassifier = false,
  includeInjectionFloor = true,
  trusted = false,
): Promise<Exposure> {
  const json = JSON.stringify(input);
  const early = disclosureBeforeClassifier(input, Buffer.byteLength(json), {
    opaque,
    trusted,
    skipClassifier,
    extraPrivateTokens,
    trustIntent: false,
    includeInjectionFloor,
  });
  if (early) return early;
  try {
    const risk = await getBrokerClient().call<Exposure>(
      "disclosure.assess",
      { input: json, ...(extraPrivateTokens.length ? { privateTokens: extraPrivateTokens.slice(0, 128) } : {}) },
      { signal },
    );
    return risk === "low" || risk === "medium" || risk === "high" ? risk : "uncertain";
  } catch { return "uncertain"; }
}

const explanations = {
  en: {
    medium: "Personal context — this includes personal details or context beyond your latest message.",
    high: "Sensitive data — this may include sensitive information. Review before sending, or set this destination to Always trust.",
    highNoAlways: "Sensitive data — this may include sensitive information. Review carefully before sending.",
    uncertain: `Unverified — ${brandCopy("en").name} couldn’t automatically confirm this is safe to share, so it’s asking you first.`,
  },
  pt: {
    medium: "Contexto pessoal — inclui dados pessoais ou contexto além da sua última mensagem.",
    high: "Dados sensíveis — pode incluir informações sensíveis. Revise antes de enviar ou defina este destino como Sempre confiar.",
    highNoAlways: "Dados sensíveis — pode incluir informações sensíveis. Revise com atenção antes de enviar.",
    uncertain: `Não verificado — o ${brandCopy("pt-BR").name} não conseguiu confirmar automaticamente se é seguro compartilhar, por isso está perguntando.`,
  },
};

function buildDisclosedRequest(
  request: ApprovalRequest | ReadDisclosureRequest,
  fields: ApprovalRequest["fields"],
  detailsPatch: Partial<Pick<ApprovalRequest, "details" | "detailsFormat" | "partial">>,
  forbidAlways: boolean,
  stripWebPermission: boolean,
): ApprovalRequest | ReadDisclosureRequest {
  const stripIncompatible = forbidAlways || Boolean(request.disclosureTrustTarget);
  const oneTimePatch = forbidAlways ? { oneTimeReason: request.oneTimeReason ?? ("high-risk-disclosure" as const) } : {};
  const webPermPatch = stripWebPermission ? { webPermission: undefined, webPermissionAlternatives: undefined } : {};
  if (request.kind === "read") {
    return {
      ...request,
      noAlways: forbidAlways ? true : request.noAlways,
      ...oneTimePatch,
      ...webPermPatch,
      ...(stripIncompatible ? { chatGrantTarget: undefined, healthReadTarget: undefined, folderScope: undefined, folderPermission: undefined } : {}),
      fields,
      ...detailsPatch,
    };
  }
  return {
    ...request,
    noAlways: forbidAlways ? true : request.noAlways,
    ...oneTimePatch,
    ...webPermPatch,
    ...(stripIncompatible ? { chatGrantTarget: undefined, healthReadTarget: undefined, folderScope: undefined, folderPermission: undefined, actionScopes: undefined } : {}),
    fields,
    ...detailsPatch,
  };
}

export function applyDisclosureReview(base: Review, effect: OutboundDisclosure, risk: Exposure, pt: boolean): Review {
  if (base.outcome === "refuse" || risk === "low") return base;
  // Ordinary field contents can include private chat context. Confirmed sensitive data still needs review.
  if (base.outcome === "allow" && (base.browserTypingGranted || base.browserSessionGranted) && risk !== "high") return base;
  const request = base.outcome === "ask" ? base.request : effect.card;
  // When no secret or cross-source leak was detected (`uncertain`, e.g. optional offline Qwen model
  // not downloaded or >8 KiB batch), preserve verified action standing/sensitive grants so users are
  // never dead-ended on Ask-first cards; `disclosurePolicy` itself stays "ask" until explicitly trusted.
  const preserveActionGrant =
    base.outcome === "ask" &&
    risk === "uncertain" &&
    !request.noAlways &&
    !request.disclosureTrustTarget &&
    Boolean(base.grant || base.sensitiveGrants?.length);
  // High-risk disclosures (confirmed secret, control token, or private token leak) must NEVER
  // offer permanent web-scope grants (domain/page/search) for an unapproved destination.
  const stripWebPermission = risk === "high" && Boolean(request.webPermission || request.webPermissionAlternatives?.length);
  const allowWebPerm = Boolean(request.webPermission) && !stripWebPermission;
  const allowSite = Boolean(request.browserSite) && risk !== "high";
  const forbidAlways = !allowSite && !allowWebPerm && !request.disclosureTrustTarget && !preserveActionGrant;
  const copy = explanations[pt ? "pt" : "en"];
  const explanation = risk === "high" && forbidAlways ? copy.highNoAlways : copy[risk];
  const nextFields = [
    ...request.fields,
    { label: pt ? "Verificação de privacidade" : "Privacy check", value: explanation },
  ];
  const detailsPatch = request.details === undefined ? jsonDetails(effect.outgoing) : {};
  return {
    outcome: "ask",
    ...(preserveActionGrant && base.grant ? { grant: base.grant } : {}),
    ...(preserveActionGrant && base.sensitiveGrants?.length ? { sensitiveGrants: base.sensitiveGrants } : {}),
    request: buildDisclosedRequest(risk === "high" && request.browserSession ? { ...request, browserSession: undefined } : request, nextFields, detailsPatch, forbidAlways, stripWebPermission),
  };
}
