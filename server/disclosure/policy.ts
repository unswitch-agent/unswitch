import { translator } from "../../shared/messages.ts";
import { jsonDetails } from "../../shared/review-json.ts";
import type { DisclosureInput, Exposure } from "../../shared/disclosure.ts";
import { getBrokerClient } from "../broker/client.ts";
import type { ApprovalRequest, OutboundDisclosure, ReadDisclosureRequest, Review } from "../core/tools.ts";
import { disclosureBeforeClassifier, matchingPrivateTokens } from "./precheck.ts";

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

function buildDisclosedRequest(
  request: ApprovalRequest | ReadDisclosureRequest,
  fields: ApprovalRequest["fields"],
  detailsPatch: Partial<Pick<ApprovalRequest, "details" | "detailsFormat" | "partial">>,
  forbidAlways: boolean,
  stripWebPermission: boolean,
  keepsAction: boolean,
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
      ...(stripIncompatible ? { chatGrantTarget: undefined, healthReadTarget: undefined, pluginReadTarget: undefined, folderScope: undefined, folderPermission: undefined } : {}),
      fields,
      ...detailsPatch,
    };
  }
  return {
    ...request,
    noAlways: forbidAlways ? true : request.noAlways,
    ...oneTimePatch,
    ...webPermPatch,
    ...(stripIncompatible ? { chatGrantTarget: undefined, healthReadTarget: undefined, pluginReadTarget: undefined, folderScope: undefined, folderPermission: undefined, ...(keepsAction ? {} : { actionScopes: undefined }) } : {}),
    fields,
    ...detailsPatch,
  };
}

export interface StagedWebReview {
  automatic: boolean;
  verifiedRead?: boolean;
  destinationOnly?: "domain" | "searches";
  privateOrigin?: boolean;
}

export function applyDisclosureReview(base: Review, effect: OutboundDisclosure, risk: Exposure, locale: string,
  staged?: StagedWebReview, privateTokens: readonly string[] = []): Review {
  if (base.outcome === "refuse" || risk === "low") return base;
  // Ordinary field contents can include private chat context. Confirmed sensitive data still needs review.
  if (base.outcome === "allow" && risk !== "high" &&
      (base.browserTypingGranted || base.browserSessionGranted || base.browserSiteRootGranted || base.browserSiteActionsGranted || base.browserUploadsGranted)) return base;
  const request = base.outcome === "ask" ? base.request : effect.card;
  // A first visit starts with an access card. On an already approved site
  // only the disclosure card exists. Both must offer the same explicit
  // private-link choice at high risk, never an upgrade to ordinary access.
  const link = effect.card.browserSite;
  if (link?.permission === "links" && link.origin === effect.destination && !effect.card.noAlways &&
      request.app === "browser" && request.kind === "send" && !request.noAlways &&
      request.browserSite?.origin === link.origin && !base.transfers && !matchingPrivateTokens(link.origin, privateTokens).length &&
      (base.outcome === "allow" || (risk === "high" && request.browserSite.permission === "access"))) {
    if (base.outcome === "allow" && base.browserLinksGranted === link.origin) return base;
    const t = translator(locale);
    return { outcome: "ask", request: {
      ...request, browserSite: link, browserSession: risk === "high" ? undefined : request.browserSession,
      fields: [...request.fields, { label: t("disclosure.check"), value: t("disclosure.browserLink") }],
    } };
  }
  if (staged?.destinationOnly && request.app === "web" && !request.noAlways) {
    const destination = request.webPermissionAlternatives?.find(p => p.kind === staged.destinationOnly);
    if (destination) {
      const t = translator(locale);
      return { outcome: "ask", request: { ...request, webPermission: destination,
        webPermissionAlternatives: [], exactWebTargetLabel: undefined,
        fields: [...request.fields, { label: t("disclosure.check"), value: t("disclosure.destinationOnly") }] } };
    }
  }
  // Keep both page and origin choices. The broker derives both from the
  // signed request and checks the live permission again at dispatch.
  if (staged?.verifiedRead && request.app === "web" && request.webPermission?.kind === "page" && !request.noAlways) {
    if (staged.automatic && base.outcome === "allow") return base;
    const t = translator(locale);
    return { outcome: "ask", request: { ...request, webPermission: request.webPermission,
      fields: [...request.fields, { label: t("disclosure.check"), value: t("disclosure.webRead") }] } };
  }
  // When no secret or cross-source leak was detected (`uncertain`, e.g. optional offline Qwen model
  // not downloaded or >8 KiB batch), preserve verified action standing/sensitive grants so users are
  // never dead-ended on Ask-first cards; `disclosurePolicy` itself stays "ask" until explicitly trusted.
  const preserveActionGrant =
    base.outcome === "ask" &&
    risk === "uncertain" &&
    !request.noAlways &&
    Boolean(base.grant || base.sensitiveGrants?.length);
  // Remembering the right to read never authorizes sending these filters again.
  // Recheck the outgoing arguments on each call, even when reads are automatic.
  const preserveRead = base.outcome === "ask" && !request.noAlways && !request.disclosureTrustTarget &&
    Boolean((request.kind === "read" && request.pluginReadTarget) || request.healthReadTarget);
  // An unverified or sensitive destination cannot itself be stored.
  const stripWebPermission = (risk === "high" || staged?.privateOrigin === true) && Boolean(request.webPermission || request.webPermissionAlternatives?.length);
  const allowWebPerm = Boolean(request.webPermission) && !stripWebPermission;
  const allowSite = Boolean(request.browserSite) && risk !== "high";
  const forbidAlways = !allowSite && !allowWebPerm && !request.disclosureTrustTarget && !preserveActionGrant && !preserveRead;
  const t = translator(locale);
  const explanation = t(preserveRead ? "disclosure.readOnly" :
    risk === "high" && forbidAlways ? "disclosure.highNoAlways" : `disclosure.${risk}`);
  const nextFields = [
    ...request.fields,
    { label: t("disclosure.check"), value: explanation },
  ];
  const detailsPatch = request.details === undefined ? jsonDetails(effect.outgoing) : {};
  return {
    outcome: "ask",
    ...(base.transfers ? { transfers: base.transfers } : {}),
    ...(preserveRead && base.chatGrant ? { chatGrant: base.chatGrant } : {}),
    ...(preserveActionGrant && base.grant ? { grant: base.grant } : {}),
    ...(preserveActionGrant && base.sensitiveGrants?.length ? { sensitiveGrants: base.sensitiveGrants } : {}),
    request: buildDisclosedRequest(risk === "high" && (request.browserSession || request.browserSite)
      ? { ...request, browserSession: undefined, browserSite: undefined } : request, nextFields, detailsPatch, forbidAlways, stripWebPermission, preserveActionGrant),
  };
}
