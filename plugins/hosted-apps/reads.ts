// What an app may ask Unswitch to read for it: the assistant's own reading tools for the person's connections.
// The app never gets a connection. Unswitch makes each call, and it goes through the checks and cards of every other call.
import { isRecord } from "../../shared/record.ts";
import { isLookupDisclosurePlugin } from "../../shared/consent-registry.ts";
import { APP_IDS, type Chat } from "../../shared/types.ts";
import type { Review, ToolSpec } from "../../server/core/tools.ts";
import { unwrapUntrustedForDisplay } from "../../server/security/untrusted-text.ts";
import { toolsFor } from "../../server/tools/resolve.ts";

const MAX_READS = 6, MAX_ARGS = 8_000;

/** By the name that the app gives to each result. */
export type AppReads = Record<string, { tool: string; args: Record<string, unknown> }>;

/** Checks what an app's `reads` answered. The message is for the assistant. */
export function readWanted(value: unknown): AppReads {
  if (!isRecord(value)) throw new Error("`reads` must return an object, such as { sleep: { tool, args } }.");
  const wanted = Object.entries(value);
  if (wanted.length > MAX_READS) throw new Error(`\`reads\` can name up to ${MAX_READS} results.`);
  return Object.fromEntries(wanted.map(([name, read]) => {
    const args = isRecord(read) ? read.args ?? {} : undefined;
    if (!/^[a-z]\w{0,39}$/i.test(name) || !isRecord(read) || typeof read.tool !== "string" || !isRecord(args)) throw new Error(`\`reads.${name.slice(0, 40)}\` must be { tool: "the tool's name", args: { … } }.`);
    if (JSON.stringify(args).length > MAX_ARGS) throw new Error(`\`reads.${name}\` has more than ${MAX_ARGS} characters of args.`);
    return [name, { tool: read.tool, args }];
  }));
}

/** Only a call that the tool's own rules call a read gets through, whether it is already allowed or the person is asked. */
function onlyReads(review: Review): Review {
  const reads = review.outcome === "allow" ? review.readOnly === true
    : review.outcome === "refuse" || !!review.request.healthReadTarget || review.request.kind === "read";
  return reads ? review : { outcome: "refuse", reason: "An app can only read. This call could change or send something." };
}

const fromConnection = ({ name, app, pluginId }: ToolSpec) =>
  name === "COMPOSIO_MULTI_EXECUTE_TOOL" || APP_IDS.some(id => id === app) || !!pluginId && isLookupDisclosurePlugin(pluginId);

/** The tools that an app's `reads` can name. */
export async function readingTools(userId: string, chat?: Chat): Promise<ToolSpec[]> {
  const specs = await toolsFor(userId, { ...chat, memoryPaused: true }, { scheduled: false });
  return specs.flatMap(spec => {
    const { review } = spec;
    return review && fromConnection(spec) ? [{ ...spec, review: (args, ctx) => onlyReads(review(args, ctx)) } satisfies ToolSpec] : [];
  });
}

/** A tool's answer as the app gets it: the data itself where the answer is JSON, and its words otherwise. */
export function plainResult(text: string): unknown {
  const plain = unwrapUntrustedForDisplay(text);
  try { return JSON.parse(plain); } catch { return plain; }
}
