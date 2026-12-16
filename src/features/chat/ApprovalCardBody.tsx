// Canonical approval card body shared by text chat (`Parts.tsx`), voice mode (`VoiceCards.tsx`),
// and plugin review modals (`plugins/fastforward/client.tsx`) so every review surface displays
// identical account attribution, server-vs-argument provenance (`F49`), broker-verified web
// request summaries (`F8`), partial warnings, and complete scrollable details (`F20`).

import { ModelPermissionShortcut } from "@/features/connections/ModelContextPermissions";
import { cn } from "@/design/ui";
import { useT } from "@/lib/i18n";
import type { ApprovalPart } from "@shared/types";
import { ChevronRight, X } from "lucide-react";
import { useId, useState } from "react";
import { ApprovalConsent } from "./ApprovalConsent";

export interface VerifiedWebRequestSummary {
  query?: string;
  method?: string;
  urls: string[];
  primaryOrigin?: string;
  headers: [string, string][];
  binaryBytes?: number;
}

/**
 * Parses the broker-signed JSON payload (`part.details`) for `verifyDisplayedRequest` cards (`F8`)
 * so visible destination URLs, methods, queries, headers, and domain-scope labels come directly
 * from the signed text rather than runtime-authored unsigned metadata.
 */
export function extractVerifiedWebRequest(part: ApprovalPart): VerifiedWebRequestSummary | null {
  if (!part.verifyDisplayedRequest || typeof part.details !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(part.details);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const requests: Record<string, unknown>[] = Array.isArray(obj.requests)
    ? obj.requests.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === "object" && !Array.isArray(r))
    : typeof obj.url === "string"
      ? [obj]
      : [];
  if (!requests.length) return null;
  const urls = requests.map((r) => (typeof r.url === "string" ? r.url : "")).filter(Boolean);
  if (!urls.length) return null;
  let primaryOrigin: string | undefined;
  try {
    primaryOrigin = new URL(urls[0]).origin;
  } catch {
    primaryOrigin = undefined;
  }
  const first = requests[0];
  const method = typeof first.method === "string" ? first.method : undefined;
  const query = typeof obj.query === "string" ? obj.query : undefined;
  const rawHeaders = first.headers && typeof first.headers === "object" && !Array.isArray(first.headers)
    ? (first.headers as Record<string, unknown>)
    : {};
  const headers: [string, string][] = Object.entries(rawHeaders)
    .filter(([, v]) => typeof v === "string" && v.length > 0)
    .map(([k, v]) => [k, v as string]);
  let binaryBytes: number | undefined;
  if (typeof first.bodyBase64 === "string" && first.bodyBase64.length > 0) {
    const pad = first.bodyBase64.endsWith("==") ? 2 : first.bodyBase64.endsWith("=") ? 1 : 0;
    binaryBytes = Math.max(0, Math.floor((first.bodyBase64.length * 3) / 4) - pad);
  }
  return { query, method, urls, primaryOrigin, headers, binaryBytes };
}

// The broker signs the complete ride review. Only omit its raw JSON when the
// visible action, account and fields reproduce every byte the client hashes.
// Extra disclosure warnings appended by the engine still render below them.
function displaysCompleteRide(part: ApprovalPart): boolean {
  if (part.app !== "uber" || !part.verifyDisplayedRequest || !part.details || !part.account ||
      (part.kind !== "write" && part.kind !== "delete")) return false;
  let signed: unknown;
  try {
    signed = JSON.parse(part.details);
  } catch {
    return false;
  }
  if (!signed || typeof signed !== "object" || !("fields" in signed) ||
      !Array.isArray(signed.fields) || !signed.fields.length) return false;
  const action = part.kind === "write" ? "book" : "cancel";
  const fields = part.fields.slice(0, signed.fields.length).map(({ label, value }) => ({ label, value }));
  return JSON.stringify({ action, account: part.account, fields }, null, 2) === part.details;
}

export function ApprovalCardBody({
  part,
  alwaysExpandDetails = false,
  compact = false,
  excludedPreviewIds,
  onTogglePreview,
}: {
  part: ApprovalPart;
  /** True in voice mode and plugin modals where the complete payload stays expanded on screen. */
  alwaysExpandDetails?: boolean;
  /** Compact spacing for modal / voice layouts. */
  compact?: boolean;
  /** Preview IDs toggled off by the reviewer before approving. */
  excludedPreviewIds?: readonly string[];
  /** Optional toggle handler allowing per-frame exclusion on review cards. */
  onTogglePreview?: (id: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(alwaysExpandDetails || part.partial === true || part.verifyDisplayedRequest === true);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const detailsId = useId();
  const verified = extractVerifiedWebRequest(part);
  const verifiedRide = displaysCompleteRide(part);
  const lockedOpen = alwaysExpandDetails || part.verifyDisplayedRequest === true;
  const padX = compact ? "" : "px-4";
  const marginX = compact ? "" : "mx-4";
  const onlineOcr = part.app === "model-provider" && part.oneTimeReason === "online-ocr";
  const excludedSet = new Set(excludedPreviewIds ?? []);
  const validPreviews = (part.previews ?? []).filter(
    (p) =>
      (p.mimeType === "image/jpeg" || p.mimeType === "image/png" || p.mimeType === "image/webp") &&
      /^[A-Za-z0-9+/=]+$/.test(p.data),
  );
  const keptPreviewCount = validPreviews.filter((p) => !excludedSet.has(p.id)).length;
  const inspected = validPreviews.find((p) => `${part.id}:${p.id}` === inspectedId) ?? null;

  return (
    <>
      <div className={cn(padX, "mt-2.5")}>
        <ApprovalConsent approval={part} />
      </div>
      {verified && (
        <div className={cn(marginX, "mt-3 rounded-xl border border-accent/30 bg-accent-soft/30 px-3 py-2.5 text-sm")}>
          <p className="mb-1.5 text-xs font-semibold tracking-wide text-accent uppercase">
            {t("parts.approval.verifiedRequestHeading")}
          </p>
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
            {verified.method && (
              <div className="contents">
                <dt className="text-ink-3">{t("parts.approval.verifiedMethod")}</dt>
                <dd className="min-w-0 font-mono text-xs text-ink [overflow-wrap:anywhere]">{verified.method}</dd>
              </div>
            )}
            {verified.query && (
              <div className="contents">
                <dt className="text-ink-3">{t("parts.approval.verifiedQuery")}</dt>
                <dd className="min-w-0 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{verified.query}</dd>
              </div>
            )}
            <div className="contents">
              <dt className="text-ink-3">{t("parts.approval.verifiedDestination")}</dt>
              <dd className="min-w-0 font-mono text-xs whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                {verified.urls.join("\n")}
              </dd>
            </div>
            {verified.headers.length > 0 && (
              <div className="contents">
                <dt className="text-ink-3">{t("parts.approval.verifiedHeaders")}</dt>
                <dd className="min-w-0 font-mono text-xs whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                  {verified.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}
                </dd>
              </div>
            )}
            {verified.binaryBytes !== undefined && (
              <div className="contents">
                <dt className="text-ink-3">{t("parts.approval.verifiedBinaryBody")}</dt>
                <dd className="min-w-0 text-ink">{verified.binaryBytes} bytes</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {verifiedRide && (
        <p className={cn(padX, "mt-3 text-xs font-semibold tracking-wide text-accent uppercase")}>
          {t("parts.approval.verifiedRequestHeading")} · {t(part.kind === "write" ? "parts.approval.uberBook" : "parts.approval.uberCancel")}
        </p>
      )}

      {part.fields.length > 0 && (
        <dl className={cn("mt-3 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)] sm:gap-y-1.5 text-sm", padX)}>
          {part.fields.map((f, i) => {
            const isArg = f.source === "argument";
            return (
              // Two actions on one card can share a label, so the position is part of the key.
              <div key={`${i}:${f.label}`} className="contents">
                <dt className={cn("min-w-0 [overflow-wrap:anywhere]", isArg ? "flex flex-wrap items-center gap-1.5 text-ink-2" : "text-ink-3")}>
                  <span>{f.label}</span>
                  {isArg && (
                    <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] font-medium text-ink-3">
                      {t("parts.approval.argumentBadge")}
                    </span>
                  )}
                </dt>
                <dd className={cn("mb-1.5 min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-ink sm:mb-0", isArg && "rounded-md bg-sunken/60 px-2 py-0.5")}>
                  {f.value}
                </dd>
              </div>
            );
          })}
        </dl>
      )}

      {part.body && (
        <div className={cn(marginX, "mt-3 max-h-64 overflow-y-auto rounded-xl bg-sunken px-3.5 py-3 text-[0.875rem] leading-relaxed break-words whitespace-pre-wrap text-ink")}>
          {part.body}
        </div>
      )}

      {part.partial && (
        <p role="alert" className={cn(marginX, "mt-3 text-[0.8125rem] font-medium text-warn")}>
          {t(alwaysExpandDetails ? "voice.approval.partialWarn" : "parts.approval.partialWarn")}
        </p>
      )}

      {part.app === "model-provider" && !onlineOcr && (
        <div className={padX}>
          <ModelPermissionShortcut />
        </div>
      )}

      {onlineOcr && validPreviews[0] && (
        <div className={cn(marginX, "mt-3 overflow-hidden rounded-xl border border-line bg-bg")}>
          <img
            src={`data:${validPreviews[0].mimeType};base64,${validPreviews[0].data}`}
            alt={validPreviews[0].label}
            className="max-h-[min(32rem,55dvh)] w-full object-contain"
          />
        </div>
      )}

      {!onlineOcr && validPreviews.length > 0 && (
        <div className={cn(marginX, "mt-3")}>
          <p className="mb-2 text-xs font-medium text-ink-2">
            {keptPreviewCount === 0
              ? t("parts.approval.keyframesAllExcluded")
              : t("parts.approval.keyframesHeading", { count: keptPreviewCount, total: validPreviews.length })}
          </p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {validPreviews.map((p) => {
              const isExcluded = excludedSet.has(p.id);
              const isInspected = inspected?.id === p.id;
              return (
                <div
                  key={p.id}
                  className={cn(
                    "relative flex flex-col overflow-hidden rounded-xl border bg-sunken transition-opacity",
                    isInspected ? "border-accent ring-1 ring-accent" : isExcluded ? "border-line opacity-55" : "border-line-strong",
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={isInspected}
                    aria-label={t(isInspected ? "parts.approval.closeInspectKeyframe" : "parts.approval.inspectKeyframe", { label: p.label })}
                    onClick={() => {
                      const key = `${part.id}:${p.id}`;
                      setInspectedId((cur) => (cur === key ? null : key));
                    }}
                    className="block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <img
                      src={`data:${p.mimeType};base64,${p.data}`}
                      alt={p.label}
                      className="aspect-video w-full bg-bg object-contain"
                    />
                    <span className="block truncate px-2 py-1 text-[11px] font-medium text-ink-2">{p.label}</span>
                  </button>
                  {onTogglePreview && (
                    <button
                      type="button"
                      aria-pressed={isExcluded}
                      aria-label={t(isExcluded ? "parts.approval.restoreKeyframe" : "parts.approval.excludeKeyframe", { label: p.label })}
                      title={t(isExcluded ? "parts.approval.restoreKeyframe" : "parts.approval.excludeKeyframe", { label: p.label })}
                      onClick={() => onTogglePreview(p.id)}
                      className="absolute top-1.5 right-1.5 grid size-7 place-items-center rounded-full border border-line bg-bg/90 text-ink shadow-soft hover:bg-surface"
                    >
                      <X className={cn("size-3.5 transition-transform", isExcluded && "rotate-45")} aria-hidden />
                    </button>
                  )}
                  {isExcluded && (
                    <span className="mx-2 mb-1.5 self-start rounded bg-warn-soft px-1.5 py-0.5 text-[10px] font-medium text-warn">
                      {t("parts.approval.excludedTag")}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {inspected && (
            <div className="mt-2.5 overflow-hidden rounded-xl border border-line-strong bg-bg">
              <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5">
                <span className="min-w-0 truncate text-xs font-medium text-ink">{inspected.label}</span>
                <button
                  type="button"
                  onClick={() => setInspectedId(null)}
                  aria-label={t("parts.approval.closeInspectKeyframe", { label: inspected.label })}
                  className="inline-flex min-h-8 items-center rounded-lg px-2 text-xs font-medium text-ink-2 hover:bg-sunken hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </div>
              <img
                src={`data:${inspected.mimeType};base64,${inspected.data}`}
                alt={inspected.label}
                className="max-h-64 w-full object-contain sm:max-h-80"
              />
            </div>
          )}
        </div>
      )}

      {part.details && !verifiedRide && (
        <div className={cn(marginX, "mt-3")}>
          {lockedOpen ? (
            <>
              {alwaysExpandDetails && (
                <h4 className="text-sm font-medium text-ink">{t("voice.approval.fullRequest")}</h4>
              )}
              <pre
                id={detailsId}
                tabIndex={0}
                className={cn(
                  "mt-1.5 overflow-auto rounded-xl bg-sunken px-3.5 py-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-2",
                  compact ? "max-h-40 sm:max-h-56" : "max-h-60",
                )}
              >
                {part.details}
              </pre>
            </>
          ) : (
            <>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => setOpen((v) => !v)}
                className="-ml-1 inline-flex min-h-9 items-center gap-1 rounded-lg px-1 text-[0.8125rem] font-medium text-ink-2 hover:text-ink"
              >
                <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} aria-hidden />
                {open ? t("parts.approval.hideFull") : t("parts.approval.showEverything")}
              </button>
              {open && (
                <pre
                  id={detailsId}
                  tabIndex={0}
                  className="mt-1.5 max-h-80 overflow-auto rounded-xl bg-sunken px-3.5 py-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-2"
                >
                  {part.details}
                </pre>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
