import { isVerifiedStorageAccountId } from "../../shared/attachment-storage.ts";
import { MAX_EMAIL_ATTACHMENT_BYTES } from "../../shared/connector-files.ts";
import { asRecord } from "../../shared/record.ts";
import { boundedBody } from "../connectors/bounded-http.ts";
import type { AccountSelector } from "../connectors/composio/account-routing.ts";
import { batchResults } from "../connectors/composio/batch-result.ts";
import { downloadOperations, fileArguments, type FileApp, type ListedFiles } from "../connectors/composio/listed-files.ts";
import { isCatalogOperation } from "../connectors/composio/operations.ts";
import { builtInToolkitApp } from "../connectors/composio/toolkits.ts";
import { isolatedFetch } from "../egress/dispatch.ts";
import { authorizeProviderSend } from "./provider-authority.ts";

// Exact Composio staging bucket, not the multi-tenant R2 suffix. See ComposioHQ/composio#3477.
// Changes to bucket ownership, response shape or signing protocol require fresh verification.
export const stagingOrigin = "https://temp.4d4f16c61d89ec64e760039c4ec50717.r2.cloudflarestorage.com";
const downloadSlugs = new Set<string>(Object.values(downloadOperations));

type DownloadFailureStage =
  | "params-invalid"
  | "metadata-mismatch"
  | "size-limit"
  | "provider-call"
  | "batch-failed"
  | "batch-unconfirmed"
  | "batch-confirmed"
  | "batch-missing"
  | "missing-s3url"
  | "inline-data-invalid"
  | "link-type"
  | "link-origin"
  | "link-canonical"
  | "link-path-encoding"
  | "link-path-length"
  | "link-path-segment"
  | "link-path-toolkit"
  | "link-path-operation"
  | "link-query"
  | "link-time"
  | "fetch-error"
  | `http-status-${number}`
  | "http-redirect"
  | "http-encoding"
  | "body-read"
  | "empty-body"
  | "size-mismatch"
  | "unexpected";

const invalid = (stage?: DownloadFailureStage) =>
  new Error(
    stage
      ? `Could not verify the temporary file (${stage}). Open it in the provider app. Do not use a web request.`
      : "Could not verify the temporary file. Open it in the provider app. Do not use a web request.",
  );

class DownloadCheckError extends Error {
  constructor(readonly stage: DownloadFailureStage, readonly detail?: string) {
    super(stage);
  }
}

function safeKeyList(value: unknown): string {
  const rec = asRecord(value);
  if (!rec) return typeof value;
  const keys = Object.keys(rec)
    .slice(0, 12)
    .map(k => k.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 32))
    .filter(Boolean);
  return `[${keys.join(",")}]`;
}

// The confirmed batch row binds the operation. Composio can use opaque keys or
// add prefixes. Reject conflicting directory markers without changing
// the signed request. R2 limits the entire decoded key to 1,024 bytes.
function checkStagingPath(pathname: string, app: FileApp) {
  let key: string;
  try {
    key = decodeURIComponent(pathname.slice(1));
  } catch {
    throw new DownloadCheckError("link-path-encoding");
  }
  if (/%2f/i.test(pathname) || /[\\\x00-\x1f\x7f]/.test(key)) {
    throw new DownloadCheckError("link-path-encoding");
  }
  if (Buffer.byteLength(key) > 1024) throw new DownloadCheckError("link-path-length");
  const segments = key.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    throw new DownloadCheckError("link-path-segment");
  }
  // A file itself can be named after an app or operation.
  for (const segment of segments.slice(0, -1)) {
    const owner = builtInToolkitApp(segment);
    if (owner && owner !== app) throw new DownloadCheckError("link-path-toolkit");
    const slug = segment.toUpperCase();
    if (slug !== downloadOperations[app] && (downloadSlugs.has(slug) || isCatalogOperation(slug))) {
      throw new DownloadCheckError("link-path-operation");
    }
  }
}

function checkedLink(raw: unknown, app: FileApp) {
  if (typeof raw !== "string" || raw.length > 8192 || /[\\#\s]/.test(raw)) {
    throw new DownloadCheckError("link-type", `type=${typeof raw}`);
  }
  if (!raw.startsWith(stagingOrigin + "/")) {
    let schemeOk = false;
    let r2Suffix = false;
    try {
      const parsed = new URL(raw);
      schemeOk = parsed.protocol === "https:";
      r2Suffix = parsed.hostname.endsWith(".r2.cloudflarestorage.com");
    } catch {
      // Malformed URL; keep boolean flags false.
    }
    throw new DownloadCheckError("link-origin", `https=${schemeOk} r2=${r2Suffix}`);
  }
  const url = new URL(raw);
  const query = url.searchParams;
  const queryByLower = new Map<string, string>();
  for (const [k, v] of query.entries()) {
    const lower = k.toLowerCase();
    if (queryByLower.has(lower)) {
      throw new DownloadCheckError("link-query", "dup-key");
    }
    queryByLower.set(lower, v);
  }
  const date = queryByLower.get("x-amz-date") ?? "";
  const expires = Number(queryByLower.get("x-amz-expires"));
  const stamp = Date.parse(date.replace(/^(\d{4})(\d{2})(\d{2})T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));
  if (url.origin !== stagingOrigin || url.username || url.password) {
    throw new DownloadCheckError("link-origin", "origin-or-userinfo");
  }
  if (url.href !== raw) {
    throw new DownloadCheckError("link-canonical", "href-normalized");
  }
  checkStagingPath(url.pathname, app);
  const algOk = queryByLower.get("x-amz-algorithm") === "AWS4-HMAC-SHA256";
  const signedHeadersOk = (queryByLower.get("x-amz-signedheaders") ?? "").toLowerCase() === "host";
  const sigOk = /^[0-9a-f]{64}$/i.test(queryByLower.get("x-amz-signature") ?? "");
  const credOk = /^[\w-]+\/\d{8}\/[\w-]+\/s3\/aws4_request$/.test(queryByLower.get("x-amz-credential") ?? "");
  if (!algOk || !signedHeadersOk || !sigOk || !credOk) {
    throw new DownloadCheckError(
      "link-query",
      `alg=${algOk} hdr=${signedHeadersOk} sig=${sigOk} cred=${credOk}`,
    );
  }
  const dateOk = /^\d{8}T\d{6}Z$/.test(date) && Number.isFinite(stamp);
  const notFuture = stamp <= Date.now() + 5 * 60_000;
  const expiresOk = Number.isInteger(expires) && expires > 0 && expires <= 604_800;
  const notExpired = stamp + expires * 1000 > Date.now();
  if (!dateOk || !notFuture || !expiresOk || !notExpired) {
    throw new DownloadCheckError(
      "link-time",
      `date=${dateOk} notFuture=${notFuture} expOk=${expiresOk} notExpired=${notExpired}`,
    );
  }
  return url;
}

function decodeInlineGmailAttachment(raw: string): Buffer {
  const maxEncoded = Math.ceil((MAX_EMAIL_ATTACHMENT_BYTES * 4) / 3) + 8;
  if (!raw || raw.length > maxEncoded || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) {
    throw new DownloadCheckError("inline-data-invalid");
  }
  const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const bytes = Buffer.from(padded, "base64");
  if (!bytes.length || bytes.length > MAX_EMAIL_ATTACHMENT_BYTES) {
    bytes.fill(0);
    throw new DownloadCheckError(!bytes.length ? "empty-body" : "size-limit");
  }
  return bytes;
}

function extractStagingUrl(container: Record<string, unknown>, app: FileApp): unknown {
  const primary = asRecord(app === "google-drive" ? container.downloaded_file_content : container.file);
  const alternate = asRecord(app === "google-drive" ? container.file : container.downloaded_file_content);
  for (const record of [primary, alternate]) {
    const candidate = record?.s3url ?? record?.s3_url ?? record?.url;
    if (candidate !== undefined) return candidate;
  }
  if (typeof container.file === "string" && container.file.startsWith(stagingOrigin + "/")) return container.file;
  if (container.s3url !== undefined) return container.s3url;
  if (container.s3_url !== undefined) return container.s3_url;
  return undefined;
}

function classifyFetchFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  if (/web policy|blocked/i.test(msg)) return "web-policy";
  if (/permission|authorization|credential/i.test(msg)) return "authority";
  if (/http worker|isolated http/i.test(msg)) return "http-worker";
  if (/redirect/i.test(msg)) return "redirect";
  if (/size limit/i.test(msg)) return "size-limit";
  if (/dns|enotfound|eai_again|public/i.test(msg)) return "dns";
  return "network";
}

function reportVerificationFailure(app: string, err: unknown): DownloadFailureStage {
  const stage: DownloadFailureStage = err instanceof DownloadCheckError ? err.stage : "unexpected";
  if (process.env.NODE_ENV !== "test") {
    const detail = err instanceof DownloadCheckError && err.detail ? ` detail=${err.detail}` : "";
    console.warn(`[attachment-download] verification failed (app=${app}, stage=${stage}${detail})`);
  }
  return stage;
}

interface DownloadDeps {
  files: ListedFiles;
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ structured: unknown }>;
  send: typeof fetch;
}

export function attachmentTransport(dataDir: string) {
  return isolatedFetch(dataDir, {
    authorize: url => { if (url.origin !== stagingOrigin) throw invalid("link-origin"); },
    responseLimit: MAX_EMAIL_ATTACHMENT_BYTES, timeoutMs: 45_000, idleTimeoutMs: 10_000,
  });
}

export function fileRoute(account: string, selector: AccountSelector) {
  return JSON.stringify([account, selector]);
}

/** No caller-supplied URL, headers, storage key, tool arguments, or provider errors cross this interface. */
export async function downloadListedFile(deps: DownloadDeps, params: Record<string, unknown>, signal: AbortSignal) {
  const { account, selector, app, id, message } = params;
  if ((app !== "gmail" && app !== "outlook" && app !== "google-drive") ||
      typeof account !== "string" || !isVerifiedStorageAccountId(account, app) ||
      (selector !== "account" && selector !== "connected_account_id")) {
    throw invalid(reportVerificationFailure(typeof app === "string" ? app : "unknown", new DownloadCheckError("params-invalid")));
  }
  const file = deps.files.get(fileRoute(account, selector), app, message, id);
  if (file.name !== params.name || file.mime !== params.mime || file.bytes !== params.bytes) {
    throw invalid(reportVerificationFailure(app, new DownloadCheckError("metadata-mismatch")));
  }
  if (file.bytes !== undefined && file.bytes > MAX_EMAIL_ATTACHMENT_BYTES) {
    throw invalid(reportVerificationFailure(app, new DownloadCheckError("size-limit")));
  }
  const slug = downloadOperations[app];
  try {
    signal.throwIfAborted();
    const res = await deps.call("COMPOSIO_MULTI_EXECUTE_TOOL", {
      sync_response_to_workbench: false, tools: [{ tool_slug: slug, arguments: fileArguments(file), [selector]: account }],
    }, signal).catch(() => { throw new DownloadCheckError("provider-call"); });
    const step = batchResults([{ slug }], res.structured)[0];
    const data = step?.data;
    if (!data) {
      const rootRec = asRecord(res.structured);
      const batchRec = asRecord(rootRec?.data);
      const firstRow = Array.isArray(batchRec?.results) ? asRecord(batchRec.results[0]) : undefined;
      const firstResp = asRecord(firstRow?.response);
      const hasPreview = firstResp?.data_preview !== undefined;
      const hasRemoteFile = batchRec?.remote_file_info !== undefined || rootRec?.remote_file_info !== undefined;
      const batchStage: DownloadFailureStage =
        step?.status === "failed"
          ? "batch-failed"
          : step?.status === "unconfirmed"
            ? "batch-unconfirmed"
            : step?.status === "confirmed"
              ? "batch-confirmed"
              : "batch-missing";
      throw new DownloadCheckError(
        batchStage,
        `root=${safeKeyList(res.structured)} preview=${hasPreview} remoteFile=${hasRemoteFile}`,
      );
    }
    const container = asRecord(data.response_data) ?? asRecord(data.data) ?? data;
    const rawUrl = extractStagingUrl(container, app);
    if (rawUrl === undefined) {
      if (app === "gmail" && typeof container.data === "string" && container.data.length > 0) {
        const inlineBytes = decodeInlineGmailAttachment(container.data);
        try {
          signal.throwIfAborted();
          await authorizeProviderSend();
          return inlineBytes.toString("base64");
        } finally {
          inlineBytes.fill(0);
        }
      }
      throw new DownloadCheckError("missing-s3url", `keys=${safeKeyList(container)} file=${safeKeyList(container.file)}`);
    }
    const url = checkedLink(rawUrl, app);
    signal.throwIfAborted();
    await authorizeProviderSend();
    const response = await deps.send(url, { method: "GET", credentials: "omit", redirect: "error", signal })
      .catch(err => { throw new DownloadCheckError("fetch-error", classifyFetchFailure(err)); });
    const encoding = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase() || "identity";
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href) ||
        encoding !== "identity") {
      const stage: DownloadFailureStage = response.status !== 200
        ? `http-status-${response.status}`
        : response.redirected || (response.url && response.url !== url.href)
          ? "http-redirect"
          : "http-encoding";
      await response.body?.cancel();
      throw new DownloadCheckError(stage);
    }
    const bytes = await boundedBody(response, MAX_EMAIL_ATTACHMENT_BYTES)
      .catch(() => { throw new DownloadCheckError("body-read"); });
    try {
      signal.throwIfAborted();
      // Gmail (payload.parts[].body.size) and Outlook (fileAttachment.size) report MIME/encoded sizes
      // that often differ from decoded binary bytes; Google Drive file.size is exact.
      if (!bytes.length || (file.bytes !== undefined && app === "google-drive" && bytes.length !== file.bytes)) {
        throw new DownloadCheckError(!bytes.length ? "empty-body" : "size-mismatch");
      }
      await authorizeProviderSend();
      return bytes.toString("base64");
    } finally { bytes.fill(0); }
  } catch (err) {
    signal.throwIfAborted();
    throw invalid(reportVerificationFailure(app, err));
  }
}
