import { createHash } from "node:crypto";
import { translator } from "../../shared/messages.ts";
import { OCR_PROMPT, OCR_SYSTEM } from "../../shared/online-ocr.ts";
import { reviewJson } from "../../shared/review-json.ts";
import type { ModelRef } from "../../shared/types.ts";
import { completeOnce, isLocalOnlyProvider, modelSupportsVision } from "../core/providers.ts";
import type { Review, ToolContext } from "../core/tools.ts";
import { prepareOcrImage } from "../documents/pdf.ts";
import type { UserState } from "../store/db.ts";
import { modelDisclosureRules } from "../store/model-context.ts";

/** One permitted, tool-free completion per image per turn. The ordinary chat
 * receives only the untrusted transcription, never a replayable image block. */
export function onlineOcrForRun(session: {
  userId: string; info: ModelRef; state: UserState; stopSignal: AbortSignal;
  modelDestinationCheck(): () => void;
}, ask: (review: Extract<Review, { outcome: "ask" }>, signal: AbortSignal) => Promise<boolean>):
  NonNullable<ToolContext["onlineOcr"]> {
  const attempted = new Set<string>();
  return async ({ name, bytes, page, current }, signal) => {
    const model = { provider: session.info.provider, id: session.info.id };
    if (isLocalOnlyProvider(model.provider) || !modelSupportsVision(model)) {
      return { notice: "Online OCR requires an online chat model that accepts images. Ask the user to select one in the model picker." };
    }
    const cancel = signal ? AbortSignal.any([signal, session.stopSignal]) : session.stopSignal;
    cancel.throwIfAborted();
    const key = createHash("sha256").update(bytes).digest("hex") + "/" + (page ?? 0);
    if (attempted.has(key)) return { notice: "Online OCR already requested for this image. Do not retry.", duplicate: true };
    attempted.add(key);
    const checkDestination = session.modelDestinationCheck();
    const stillAllowed = () => {
      checkDestination();
      return !cancel.aborted && (current?.() ?? true);
    };
    let declined = false;
    try {
      const data = await prepareOcrImage(bytes, page, cancel);
      const text = await completeOnce(model, OCR_SYSTEM, OCR_PROMPT, {
        purpose: "online-ocr", userId: session.userId, signal: cancel, maxTokens: 4096,
        image: { data, mimeType: "image/jpeg" }, stillAllowed,
        review: async (outgoing, image) => {
          if (modelDisclosureRules(session.state, model.provider).images === "allow") return true;
          const t = translator(session.state.settings.locale);
          const destination = model.provider + " / " + model.id;
          const approved = await ask({ outcome: "ask", request: {
            kind: "send", app: "model-provider", account: destination,
            title: t("disclosure.ocrTitle"),
            fields: [
              { label: t("files.file"), value: name },
              ...(page ? [{ label: t("disclosure.ocrPage"), value: String(page) }] : []),
              { label: t("label.destination"), value: destination },
              { label: t("disclosure.check"), value: t("disclosure.ocrNotice") },
            ],
            ocrPreview: { id: "ocr", label: name, ...image },
            details: reviewJson(outgoing),
          } }, cancel);
          declined = !approved;
          return approved;
        },
      });
      cancel.throwIfAborted();
      if (text.trim()) return { text: text.trim().slice(0, 24_000) };
    } catch {
      cancel.throwIfAborted();
      // Keep any useful offline text without exposing provider diagnostics.
      if (declined) return { notice: "Online OCR was not approved. Do not retry or ask again." };
    }
    return { notice: "Online OCR could not complete. Do not retry or guess missing details." };
  };
}
