import { parseBatchFailureBanner } from "./dispatch.ts";

// Match acknowledgements to submitted steps before compacting or truncating provider output.
type Fields = Record<string, unknown>;
export const record = (value: unknown): Fields | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;

interface Step {
  status: "confirmed" | "failed" | "unconfirmed";
  data?: Fields;
}

export function batchResults(calls: readonly { slug: string }[], envelope: unknown): Step[] {
  const root = record(envelope), batch = record(root?.data);
  const rows = Array.isArray(batch?.results)
    ? batch.results
    : Array.isArray(root?.results)
      ? root.results
      : undefined;
  const steps: Step[] = calls.map(() => ({ status: "unconfirmed" }));
  const seen = new Set<number>();
  if (!Array.isArray(rows)) return steps;
  const uniqueSlug = new Map<string, number | undefined>();
  calls.forEach((call, i) => {
    const slug = call.slug.toUpperCase();
    uniqueSlug.set(slug, uniqueSlug.has(slug) ? undefined : i);
  });
  const successes = batch?.success_count ?? root?.success_count;
  const failures = batch?.error_count ?? root?.error_count;
  const rootBanner = parseBatchFailureBanner(root?.error);
  const batchBanner = parseBatchFailureBanner(batch?.error);
  const completeEnvelope = root?.successful !== false && !root?.error && !batch?.error && rows.length === calls.length;
  const indices = rows.map(value => record(value)?.index ?? (rows.length === 1 && calls.length === 1 ? 0 : undefined));
  const verifiedIndices = indices.every(index => typeof index === "number" && Number.isInteger(index) && calls[index]) &&
    new Set(indices).size === calls.length;
  const candidateData: (Fields | undefined)[] = Array(calls.length).fill(undefined);
  const exactSlugData: boolean[] = Array(calls.length).fill(false);

  for (const [i, value] of rows.entries()) {
    const row = record(value);
    const rowSlug = typeof row?.tool_slug === "string" ? row.tool_slug.toUpperCase() : undefined;
    const index = indices[i] ?? (rowSlug ? uniqueSlug.get(rowSlug) : undefined);
    if (typeof index !== "number" || !Number.isInteger(index) || !calls[index]) continue;
    if (seen.has(index)) { steps[index] = { status: "unconfirmed" }; continue; }
    seen.add(index);
    const expectedSlug = calls[index].slug.toUpperCase();
    const response = record(row?.response);
    if (!row || (rowSlug !== expectedSlug && !(rowSlug === undefined && calls.length === 1))) continue;
    if (row.error || response?.error || response?.successful === false || row.successful === false) {
      steps[index] = { status: "failed" };
    } else if (response && (response.successful === true ||
      (calls.length === 1 && successes === 1 && !failures))) {
      steps[index] = { status: "confirmed" };
      if (verifiedIndices && response.successful === true && rowSlug === expectedSlug) {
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

export function batchProblem(calls: readonly { slug: string }[], steps: Step[], pt: boolean): string | undefined {
  if (steps.every(step => step.status === "confirmed")) return;
  const labels = pt ? { confirmed: "confirmada", failed: "falhou", unconfirmed: "sem confirmação" }
    : { confirmed: "confirmed", failed: "failed", unconfirmed: "unconfirmed" };
  const details = calls.map((call, i) => (i + 1) + ". " + call.slug + " — " + labels[steps[i]?.status ?? "unconfirmed"]);
  const count = (status: Step["status"]) => steps.filter(step => step.status === status).length;
  const summary = pt ? `Lote incompleto. Confirmadas: ${count("confirmed")}. Falhas: ${count("failed")}. Sem confirmação: ${count("unconfirmed")}.`
    : `Batch incomplete. ${count("confirmed")} confirmed, ${count("failed")} failed, ${count("unconfirmed")} unconfirmed.`;
  return [summary, ...details, pt ? "Confira cada etapa antes de tentar novamente." : "Check each step before retrying."].join("\n");
}
