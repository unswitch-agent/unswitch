import { COMPOSIO_ACCOUNT_ID_RE } from "../../../shared/attachment-storage.ts";
import { translator } from "../../../shared/messages.ts";
import { parseBatchFailureBanner } from "./dispatch.ts";
import { appForSlug, isBuiltInToolkitHandle } from "./toolkits.ts";

// Match acknowledgements to submitted steps before compacting or truncating provider output.
type Fields = Record<string, unknown>;
export const record = (value: unknown): Fields | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

interface Step {
  status: "confirmed" | "failed" | "unconfirmed";
  data?: Fields;
}

function matchedRows(calls: readonly { slug: string }[], envelope: unknown) {
  const root = record(envelope), batch = record(root?.data);
  const rows: unknown[] = Array.isArray(batch?.results)
    ? batch.results
    : Array.isArray(root?.results)
      ? root.results
      : [];
  const matched: (Fields | undefined)[] = [];
  const seen = new Set<number>();
  const uniqueSlug = new Map<string, number | undefined>();
  calls.forEach((call, i) => {
    const slug = call.slug.toUpperCase();
    uniqueSlug.set(slug, uniqueSlug.has(slug) ? undefined : i);
  });
  const indices = rows.map(value => record(value)?.index ?? (rows.length === 1 && calls.length === 1 ? 0 : undefined));
  const verifiedIndices = indices.every(index => typeof index === "number" && Number.isInteger(index) && calls[index]) &&
    new Set(indices).size === calls.length;
  for (const [i, value] of rows.entries()) {
    const row = record(value);
    const rowSlug = typeof row?.tool_slug === "string" ? row.tool_slug.toUpperCase() : undefined;
    const index = indices[i] ?? (rowSlug ? uniqueSlug.get(rowSlug) : undefined);
    if (typeof index !== "number" || !Number.isInteger(index) || !calls[index]) continue;
    if (seen.has(index)) { matched[index] = undefined; continue; }
    seen.add(index);
    const expectedSlug = calls[index].slug.toUpperCase();
    if (!row || (rowSlug !== expectedSlug && !(rowSlug === undefined && calls.length === 1))) continue;
    matched[index] = row;
  }
  return { root, batch, rows, matched, verifiedIndices };
}

export function batchResults(calls: readonly { slug: string }[], envelope: unknown): Step[] {
  const steps: Step[] = calls.map(() => ({ status: "unconfirmed" }));
  const { root, batch, rows, matched, verifiedIndices } = matchedRows(calls, envelope);
  const successes = batch?.success_count ?? root?.success_count;
  const failures = batch?.error_count ?? root?.error_count;
  const rootBanner = parseBatchFailureBanner(root?.error);
  const batchBanner = parseBatchFailureBanner(batch?.error);
  const completeEnvelope = root?.successful !== false && !root?.error && !batch?.error && rows.length === calls.length;
  const candidateData: (Fields | undefined)[] = Array(calls.length).fill(undefined);
  const exactSlugData: boolean[] = Array(calls.length).fill(false);

  for (const [index, row] of matched.entries()) {
    if (!row) continue;
    const response = record(row.response);
    if (row.error || response?.error || response?.successful === false || row.successful === false) {
      steps[index] = { status: "failed" };
    } else if (response && (response.successful === true ||
      (calls.length === 1 && successes === 1 && !failures))) {
      steps[index] = { status: "confirmed" };
      if (verifiedIndices && response.successful === true && typeof row.tool_slug === "string") {
        candidateData[index] = record(response.data);
        exactSlugData[index] = true;
      }
    }
  }

  const confirmed = steps.filter(s => s.status === "confirmed").length;
  const failed = steps.filter(s => s.status === "failed").length;
  const unknown = calls.length - confirmed - failed;
  const consistent = (total: unknown, observed: number) => total === undefined ||
    (typeof total === "number" && Number.isInteger(total) && total >= observed && total <= observed + unknown);
  if (!consistent(successes, confirmed) || !consistent(failures, failed) ||
      (typeof successes === "number" && typeof failures === "number" && successes + failures > calls.length)) {
    return calls.map(() => ({ status: "unconfirmed" }));
  }
  for (const banner of [rootBanner, batchBanner]) {
    if (banner && (banner.total !== calls.length || banner.failed < failed || banner.failed > failed + unknown)) {
      return calls.map(() => ({ status: "unconfirmed" }));
    }
  }
  // Contradictory aggregate failures cannot certify an entirely successful batch.
  if (steps.every(step => step.status === "confirmed") &&
      (root?.successful === false || root?.error || batch?.error || failures ||
       (successes !== undefined && successes !== calls.length) || rows.length !== calls.length)) {
    return calls.map(() => ({ status: "unconfirmed" }));
  }

  const consistentPartialFailure =
    failed > 0 &&
    unknown === 0 &&
    rows.length === calls.length &&
    verifiedIndices &&
    (!root?.error || Boolean(rootBanner)) &&
    (!batch?.error || Boolean(batchBanner)) &&
    (!rootBanner || (rootBanner.failed === failed && rootBanner.total === calls.length)) &&
    (!batchBanner || (batchBanner.failed === failed && batchBanner.total === calls.length));

  if (completeEnvelope || consistentPartialFailure) {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (step?.status === "confirmed" && exactSlugData[i] && candidateData[i]) {
        step.data = candidateData[i];
      }
    }
  }
  return steps;
}

// Only classify provider error fields on a matched failure. A spreadsheet's
// cells, fields from a sibling result or an aggregate banner are not evidence.
function permissionDenied(row: Fields): boolean {
  const response = record(row.response);
  const errors = [row.error, response?.error];
  if (response?.successful === false) errors.push(record(response.data)?.error, response.message);
  if (row.successful === false) errors.push(row.message);
  const denied = (value: unknown) => {
    const error = record(value);
    const code = error?.code ?? error?.status_code ?? error?.status ?? value;
    if (code === 403 || code === "403" || code === "PERMISSION_DENIED") return true;
    if (typeof code === "number" || (typeof code === "string" && /^\d{3}$/.test(code))) return false;
    const message = error?.message ?? value;
    return typeof message === "string" &&
      /\bPERMISSION_DENIED\b|(?:^\s*|\b(?:http(?:error)?|error|status(?:[_ ]code)?|code)["'\s:=(]{0,12})\[?403\b|\b403\s+Forbidden\b/i.test(message);
  };
  return errors.some(error => denied(error) || denied(record(error)?.error));
}

function sheetDenialAccount(account?: string): string {
  if (!account) return "no account selector was sent";
  if (COMPOSIO_ACCOUNT_ID_RE.test(account) ||
      (account === account.trim() && isBuiltInToolkitHandle(account) && appForSlug(account) === "google-sheets")) {
    return `requested account ${account}`;
  }
  return "an explicit account selector was sent";
}

export function batchProblem(
  calls: readonly { slug: string; account?: string }[], steps: Step[], locale: string, envelope: unknown,
): string | undefined {
  if (steps.every(step => step.status === "confirmed")) return;
  const t = translator(locale);
  const details = calls.map((call, i) => (i + 1) + ". " + call.slug + " — " + t(`connector.batch.${steps[i]?.status ?? "unconfirmed"}`));
  const { matched } = matchedRows(calls, envelope);
  let denied = false;
  for (const [i, row] of matched.entries()) {
    const call = calls[i];
    if (!row || !call || steps[i]?.status !== "failed" || appForSlug(call.slug) !== "google-sheets" || !permissionDenied(row)) continue;
    details[i] += ` (Google Sheets permission denied, ${sheetDenialAccount(call.account)})`;
    denied = true;
  }
  if (denied) {
    details.push("A permission denial can be specific to the file or action. Verify the intended account and its access. Do not infer disconnection, switch accounts or drop the selector.");
  }
  const count = (status: Step["status"]) => steps.filter(step => step.status === status).length;
  const summary = t("connector.batch.incomplete", {
    confirmed: count("confirmed"), failed: count("failed"), unconfirmed: count("unconfirmed"),
  });
  return [summary, ...details, t("connector.batch.checkSteps")].join("\n");
}
