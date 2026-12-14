import { getBrokerClient } from "../../server/broker/client.ts";
import type { RideResult, RideReview } from "../../server/connectors/uber-review.ts";
import type { Review, ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { wrapUntrusted } from "../../server/security/untrusted-text.ts";
import { translator } from "../../shared/messages.ts";
import { isRecord } from "../../shared/record.ts";
import { currentConnection, dispatchPolicyKey, verifyConnection } from "./settings.ts";

type Action = RideReview["action"];
const previews = new WeakMap<object, { chat: string; enrollment: string; review: RideReview }>();

export function rememberPreview(ctx: ToolContext, enrollment: string, review: RideReview) {
  previews.set(ctx.runIdentity ?? ctx, { chat: ctx.chatId, enrollment, review });
}

function preview(action: Action, args: unknown, ctx: ToolContext) {
  if (!isRecord(args) || Object.keys(args).length !== 1 || typeof args.previewId !== "string") return;
  const p = previews.get(ctx.runIdentity ?? ctx);
  if (p && p.chat === ctx.chatId && p.enrollment === currentConnection()?.enrollment && ctx.reviewedTarget === p.enrollment &&
      p.review.action === action && args.previewId === p.review.id && p.review.expires > Date.now()) return p.review;
}

export async function targetIdentity(_args: unknown, ctx: ToolContext) {
  const active = !ctx.scheduled && await verifyConnection();
  if (!active) throw new Error("Uber profile unavailable.");
  return active.enrollment;
}

function reviewAction(action: Action, args: unknown, ctx: ToolContext, locale: string): Review {
  const t = translator(locale);
  const p = preview(action, args, ctx);
  if (!p) return { outcome: "refuse", reason: t("connector.uber.expired") };
  return {
    outcome: "ask",
    request: {
      kind: action === "book" ? "write" : "delete", app: "uber", noAlways: true, oneTimeReason: "ungrantable-action",
      title: t(action === "book" ? "connector.uber.bookTitle" : "connector.uber.cancelTitle"),
      account: p.account, fields: p.fields.map(field => ({ ...field, source: "server" })),
      signedReview: { id: p.id, expires: p.expires }, detailsFormat: "json", details: p.details,
    },
  };
}

async function runAction(op: Action, args: unknown, ctx: ToolContext, locale: string, signal?: AbortSignal) {
  const t = translator(locale);
  const p = preview(op, args, ctx);
  if (ctx.scheduled || !p) throw new Error(t("connector.uber.expired"));
  // Consume before dispatch, including on an ambiguous timeout. Only the
  // broker has the CLI confirmation token and the signed decision.
  previews.delete(ctx.runIdentity ?? ctx);
  try {
    const { result } = await getBrokerClient().call<RideResult>("uber.call", {
      op, args: { previewId: p.id }, chat: ctx.chatId, enrollment: ctx.reviewedTarget, locale,
    }, { signal });
    if (!isRecord(result) || result.status !== (op === "book" ? "requested" : "cancelled")) throw new Error("Unknown outcome.");
    return {
      text: wrapUntrusted("uber", JSON.stringify(result), "Uber"), confirmedAction: true,
      summary: t(op === "book" ? "connector.uber.requested" : "connector.uber.cancelled"),
    };
  } catch {
    throw new Error(t("connector.uber.uncertain"));
  }
}

const parameters = {
  type: "object", additionalProperties: false, required: ["previewId"],
  properties: { previewId: { type: "string", description: "Exact previewId from the latest matching preview in this run." } },
};

export function actionTools(locale: string): ToolSpec[] {
  const t = translator(locale);
  const book = t("connector.uber.book");
  const cancel = t("connector.uber.cancel");
  return [
    {
      name: "uber_book", label: book, app: "uber", live: true, parameters,
      description: "Request the exact ride from uber_preview. Opens a one-time paid booking approval. Never retry a submission.",
      readsPrivateData: false, readsUntrustedExternal: true, targetIdentity, dispatchPolicyKey,
      running: () => book,
      review: (args, ctx) => reviewAction("book", args, ctx, locale),
      run: (args, ctx, signal) => runAction("book", args, ctx, locale, signal),
    },
    {
      name: "uber_cancel", label: cancel, app: "uber", live: true, parameters,
      description: "Cancel the active trip from uber_cancel_preview after one-time approval. A fee may apply. Never retry a submission.",
      readsPrivateData: false, readsUntrustedExternal: true, targetIdentity, dispatchPolicyKey,
      running: () => cancel,
      review: (args, ctx) => reviewAction("cancel", args, ctx, locale),
      run: (args, ctx, signal) => runAction("cancel", args, ctx, locale, signal),
    },
  ];
}
