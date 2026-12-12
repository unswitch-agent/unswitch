import { createHash } from "node:crypto";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { MAX_BROWSER_FILES, MAX_BROWSER_UPLOAD } from "../../shared/browser-navigation.ts";
import { getBrokerClient } from "../../server/broker/client.ts";
import { showInvisible } from "../../server/connectors/review-card.ts";
import type { ToolContext, ToolSpec } from "../../server/core/tools.ts";
import { resolveAttachableArtifact } from "../../server/store/chat-files.ts";
import { user } from "../../server/store/db.ts";
import { browserBridge } from "./session-bridge.ts";

function uploadPlan(args: Record<string, unknown>, ctx: ToolContext) {
  const snap = browserBridge.getSnapshotForChat(ctx.chatId);
  if (!snap || snap.mode !== "agent") throw new Error("Open the page and wait for control first.");
  const origin = new URL(snap.currentUrl).origin;
  if (!snap.approvedOrigins.includes(origin)) throw new Error("The destination is not approved.");
  const ref = typeof args.ref === "string" ? args.ref : "";
  const field = ref ? browserBridge.getCachedRef(ctx.chatId, ref) : undefined;
  const picker = ref ? undefined : snap.filePicker;
  if (!picker && (!field?.isFileInput || field.disabled)) throw new Error("Choose a file input from browser_snapshot or open the upload picker.");
  const ids = args.file_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BROWSER_FILES || new Set(ids).size !== ids.length ||
      (picker && !picker.multiple && ids.length > 1)) throw new Error("Check the number of files allowed by this picker.");
  const locale = user(ctx.userId).settings.locale;
  const files = ids.map(id => resolveAttachableArtifact(ctx.userId, ctx.chatId, id, locale));
  if (files.reduce((sum, file) => sum + file.bytes, 0) > MAX_BROWSER_UPLOAD) throw new Error("Choose up to 12 MiB per upload.");
  const target = { origin, docEpoch: snap.docEpoch, ...(picker ? { pickerId: picker.id } : { ref }) };
  const identity = JSON.stringify([snap.scopeId, snap.modeEpoch, target, field, files.map(f => [f.id, f.name, f.mimetype, f.sha256])]);
  return { files, target, identity, field, scopeId: snap.scopeId };
}

export const browserUpload: ToolSpec = {
  name: "browser_upload", pluginId: "browser", scheduledConnector: "browser", app: "browser",
  label: "Attach files to a website", live: true, readsPrivateData: true, readsUntrustedExternal: true,
  recheckBeforeRun: true,
  description: "Attach up to 10 user-uploaded or generated files from this chat (12 MiB total) to a file input. Requires one-time approval. Omit ref only if a site file picker is open.",
  parameters: obj({ ref: opt(str({ description: "File input @eN from browser_snapshot." })),
    file_ids: arr(str(), { description: "Exact file_id values from this chat, never paths or URLs." }) }),
  running: () => "Attaching files in hosted browser",
  targetIdentity: (args, ctx) => uploadPlan(args, ctx).identity,
  review: (args, ctx) => {
    try {
      const { files, target, field } = uploadPlan(args, ctx);
      const pt = user(ctx.userId).settings.locale === "pt-BR";
      return { outcome: "ask", sendsContent: true, opaqueContent: true, request: {
        kind: "send", app: "browser", noAlways: true, oneTimeReason: "browser-upload",
        title: pt ? "Enviar arquivos ao site?" : "Upload files to this site?",
        fields: [
          { label: pt ? "Site" : "Website", value: target.origin, source: "server" },
          ...(field?.formActionOrigin && field.formActionOrigin !== target.origin ?
            [{ label: pt ? "Formulário" : "Form destination", value: field.formActionOrigin, source: "server" as const }] : []),
          ...files.map(file => ({ label: file.sourceLabel, value: showInvisible(file.name) + " (" + file.bytes + " bytes)", source: "server" as const })),
          { label: pt ? "Atenção" : "File access", value: pt ? "O site poderá ler os arquivos imediatamente." :
            "The page can read these files immediately, before you submit the form.", source: "server" },
        ],
      } };
    } catch (error) {
      return { outcome: "refuse", reason: error instanceof Error ? error.message : "Invalid browser upload." };
    }
  },
  run: async (args, ctx, signal) => {
    const { files, target, scopeId, identity } = uploadPlan(args, ctx);
    if (ctx.reviewedTarget !== identity) throw new Error("The reviewed files or page changed.");
    const payloads = files.map(file => {
      const bytes = file.readBytes();
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("The selected file changed.");
      return { name: file.name, mime: file.mimetype, data: bytes.toString("base64") };
    });
    await getBrokerClient().call("browser.action", { scopeId, action: { op: "upload", ...target, files: payloads } }, { signal });
    return { text: "Attached files to the file input. Check browser_snapshot for site upload status before continuing.",
      summary: "Attached " + files.length + " file(s)" };
  },
};
