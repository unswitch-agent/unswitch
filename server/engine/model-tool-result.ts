import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ModelDisclosureCategory } from "../../shared/types.ts";
import { credentialFinding } from "../disclosure/precheck.ts";
import { chatModelSources } from "../disclosure/model-transfer.ts";
import { modelCategoriesForSource, modelDisclosureRules } from "../store/model-context.ts";
import { modelResultContent, toolReadsPrivateData, type RunSession, type ToolResultInfo } from "./session.ts";

type Result = Pick<ToolResultMessage, "content" | "isError">;
export interface ModelToolReviewMeta {
  categories?: readonly ModelDisclosureCategory[];
  unknownCategory: boolean;
}

/**
 * Resolves the canonical disclosure source recorded when archiving a large tool output.
 * Never returns an unmapped raw tool name that would later poison `chat.privateSources`
 * with an uncategorized one-time approval loop.
 */
export function resolveArchiveToolSource(session: RunSession, toolName: string, args?: unknown): string {
  if (toolName === "run_code") return "local-files";
  const spec = session.specs.get(toolName);
  if (spec?.readsPrivateData === false) return "";
  if (spec?.sources) {
    try {
      const fromSpec = spec.sources(args ?? {}, session.ctx).find((s) => Boolean(s && modelCategoriesForSource(s)));
      if (fromSpec) return fromSpec;
    } catch {
      // Fall through to spec.app or canonical tool name lookup.
    }
  }
  if (spec?.app && modelCategoriesForSource(spec.app)) return spec.app;
  return modelCategoriesForSource(toolName) ? toolName : "search_tool_output";
}

/** A diagnostic supplied by a connected service has the same destination and privacy rules as its records. */
export async function modelToolResult(session: RunSession, name: string, result: ToolResultInfo, signal: AbortSignal,
  reviewContext?: (result: Result, meta: ModelToolReviewMeta) => Promise<string | null>): Promise<Result> {
  const spec = session.specs.get(name);
  const outgoing = { content: modelResultContent(result), isError: result.isError };
  if (result.localRefusal && !credentialFinding(outgoing)) return outgoing;
  const privateTool = toolReadsPrivateData(spec, name);
  if (!credentialFinding(outgoing) && !(result.didReadPrivate || result.images?.length || (privateTool && session.privateDataRead) ||
      (result.isError && spec?.live && privateTool)) &&
      ((!session.liveDelegation && modelDisclosureRules(session.state, session.info.provider).sensitive === "trust") || !session.modelIdentifierMatch({ tool: name, ...outgoing }))) return outgoing;
  if (result.isError && spec?.live && privateTool && !session.privateDataRead)
    return { isError: true, content: [{ type: "text", text: "The tool could not complete this request." }] };
  const specSource = spec?.sources
    ? (() => {
        try {
          return spec.sources({}, session.ctx).find((s) => Boolean(s && modelCategoriesForSource(s)));
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const ownSource =
    name === "run_code"
      ? "local-files"
      : (spec?.app ?? specSource ?? (modelCategoriesForSource(name) ? name : undefined));
  const ownCategories = ownSource ? modelCategoriesForSource(ownSource) : undefined;
  const chatScopes = chatModelSources(session.chat).map(modelCategoriesForSource);
  // A text-only receipt from a non-reading tool (e.g. create_podcast)
  // can echo sensitive input. It adds no private source of its own.
  const needsOwnSource = privateTool || result.didReadPrivate || Boolean(result.images?.length);
  const unknownCategory = chatScopes.includes(undefined) ||
    Boolean(needsOwnSource && !ownCategories && (ownSource !== undefined || chatScopes.length === 0));
  const categories = unknownCategory
    ? undefined
    : [...new Set([...(ownCategories ?? []), ...chatScopes.flatMap((scope) => scope ?? [])])];
  const blocked = reviewContext ? await reviewContext(outgoing, { categories, unknownCategory })
    : await session.reviewModelDisclosure({ tool: name, ...outgoing }, signal, Boolean(result.images?.length), categories, undefined, unknownCategory, name, result.modelCallId);
  if (!blocked) return outgoing;
  const text = credentialFinding(outgoing) === "credential"
    ? "The tool result was withheld because it contained text that looks like a credential or token. Do not retry this request."
    : "The tool result was withheld. Do not retry this request.";
  return { isError: true, content: [{ type: "text", text }] };
}
