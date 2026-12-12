import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import { COMPOSIO_ACCOUNT_ID_RE, type AccountSelector } from "../connectors/composio/account-routing.ts";
import { batchResults } from "../connectors/composio/batch-result.ts";
import { downloadOperations, fileArguments, type FileApp, type ListedFiles } from "../connectors/composio/listed-files.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

// Exact Composio staging bucket, not the multi-tenant R2 suffix. See ComposioHQ/composio#3477.
// Changes to bucket ownership, response shape or signing protocol require fresh verification.
export const stagingOrigin = "https://temp.4d4f16c61d89ec64e760039c4ec50717.r2.cloudflarestorage.com";
const invalid = () => new Error("Could not verify the temporary file. Open it in the provider app. Do not use a web request.");
const toolkit = { gmail: "gmail", outlook: "outlook", "google-drive": "googledrive" };

function checkedLink(raw: unknown, app: FileApp) {
  if (typeof raw !== "string" || raw.length > 8192 || !raw.startsWith(stagingOrigin + "/") || /[\\#\s]/.test(raw)) throw invalid();
  const url = new URL(raw);
  const parts = url.pathname.split("/");
  const query = url.searchParams;
  const date = query.get("X-Amz-Date") ?? "";
  const expires = Number(query.get("X-Amz-Expires"));
  const stamp = Date.parse(date.replace(/^(\d{4})(\d{2})(\d{2})T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  if (url.origin !== stagingOrigin || url.href !== raw || url.username || url.password ||
      !/^[\w-]{1,180}$/.test(parts[1] ?? "") || parts[2] !== toolkit[app] || parts[3] !== downloadOperations[app] ||
      parts[4] !== "response" || !parts[5] || /%(?:2f|5c|00|0d|0a)/i.test(url.pathname) ||
      new Set(query.keys()).size !== query.size ||
      query.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" || query.get("X-Amz-SignedHeaders") !== "host" ||
      !/^[0-9a-f]{64}$/i.test(query.get("X-Amz-Signature") ?? "") ||
      !/^[\w-]+\/\d{8}\/[\w-]+\/s3\/aws4_request$/.test(query.get("X-Amz-Credential") ?? "") ||
      !/^\d{8}T\d{6}Z$/.test(date) || !Number.isFinite(stamp) || stamp > Date.now() + 60_000 ||
      !Number.isInteger(expires) || expires <= 0 || expires > 86400 || stamp + expires * 1000 <= Date.now()) throw invalid();
  return url;
}

interface DownloadDeps {
  files: ListedFiles;
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ structured: unknown }>;
  send: typeof fetch;
}

export function attachmentTransport(dataDir: string) {
  return isolatedFetch(dataDir, {
    authorize: url => { if (url.origin !== stagingOrigin) throw invalid(); },
    responseLimit: MAX_EMAIL_ATTACHMENT_BYTES, timeoutMs: 45_000, idleTimeoutMs: 10_000,
  });
}

export function fileRoute(account: string, selector: AccountSelector) {
  return JSON.stringify([account, selector]);
}

/** No caller-supplied URL, headers, storage key, tool arguments, or provider errors cross this interface. */
export async function downloadListedFile(deps: DownloadDeps, params: Record<string, unknown>, signal: AbortSignal) {
  const { account, selector, app, id, message } = params;
  if (typeof account !== "string" || !COMPOSIO_ACCOUNT_ID_RE.test(account) ||
      (selector !== "account" && selector !== "connected_account_id") ||
      (app !== "gmail" && app !== "outlook" && app !== "google-drive")) throw invalid();
  const file = deps.files.get(fileRoute(account, selector), app, message, id);
  if (file.name !== params.name || file.mime !== params.mime || file.bytes !== params.bytes ||
      (file.bytes !== undefined && file.bytes > MAX_EMAIL_ATTACHMENT_BYTES)) throw invalid();
  const slug = downloadOperations[app];
  try {
    signal.throwIfAborted();
    const res = await deps.call("COMPOSIO_MULTI_EXECUTE_TOOL", {
      sync_response_to_workbench: false, tools: [{ tool_slug: slug, arguments: fileArguments(file), [selector]: account }],
    }, signal);
    const data = batchResults([{ slug }], res.structured)[0]?.data;
    const record = asRecord(app === "google-drive" ? data?.downloaded_file_content : data?.file);
    const url = checkedLink(record?.s3url, app);
    signal.throwIfAborted();
    await authorizeProviderSend();
    const response = await deps.send(url, { method: "GET", credentials: "omit", redirect: "error", signal });
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
        (response.headers.get("content-encoding") ?? "identity") !== "identity") {
      await response.body?.cancel();
      throw invalid();
    }
    const bytes = await boundedBody(response, MAX_EMAIL_ATTACHMENT_BYTES);
    try {
      signal.throwIfAborted();
      if (!bytes.length || (file.bytes !== undefined && app !== "outlook" && bytes.length !== file.bytes)) throw invalid();
      await authorizeProviderSend();
      return bytes.toString("base64");
    } finally { bytes.fill(0); }
  } catch {
    signal.throwIfAborted();
    throw invalid();
  }
}
