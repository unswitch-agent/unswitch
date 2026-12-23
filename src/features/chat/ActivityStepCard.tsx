// Renders a single timeline item (thought, tool call, or goal/schedule) inside the
// right-hand Agent Activity panel with human-readable formatting and deep links.

import { cn, Spinner } from "@/design/ui";
import { useLocale, useT } from "@/lib/i18n";
import { useApp } from "@/lib/store";
import {
  Brain,
  CalendarClock,
  Check,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Copy,
  FileText,
  FolderClosed,
  Hourglass,
  Landmark,
  MessageSquare,
  NotebookPen,
  Plug,
  Sun,
  Target,
  Wand,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useInRouterContext } from "react-router";
import { formatToolActivity, type FormattedBlock, type FormatterLabels } from "./activityFormatters";
import type { SystemLink, SystemLinkKind } from "./activityLinks";
import { formatClockTime, formatDurationMs, splitThoughtTitleAndBody, type ActivityItem } from "./activityModel";
import { useLiveElapsedMs } from "./useActivityPanel";

const LINK_ICON: Record<SystemLinkKind, typeof Sun> = {
  today: Sun,
  project: FolderClosed,
  files: FileText,
  artifact: FileText,
  notes: NotebookPen,
  memory: Brain,
  "memory-map": Brain,
  schedules: CalendarClock,
  connections: Plug,
  skills: Wand,
  chat: MessageSquare,
};

const TONE_PILL = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  accent: "bg-accent-soft text-accent",
  neutral: "bg-sunken text-ink-2",
} as const;

function SystemLinkChips({ links, onNavigate }: { links: readonly SystemLink[]; onNavigate?: () => void }) {
  const inRouter = useInRouterContext();
  if (links.length === 0) return null;

  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5">
      {links.map((link) => {
        const Icon = LINK_ICON[link.kind];
        const chipClass =
          "inline-flex max-w-full items-center gap-1 rounded-full border border-line/90 bg-sunken/70 px-2 py-0.5 text-[0.6875rem] font-medium text-ink-2 transition-colors hover:border-accent/40 hover:bg-accent-soft/60 hover:text-accent";
        if (link.artifactId) {
          const artifactId = link.artifactId;
          return (
            <button
              key={link.id}
              type="button"
              onClick={() => useApp.getState().openArtifact(artifactId)}
              className={chipClass}
            >
              <Icon className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{link.label}</span>
            </button>
          );
        }
        if (link.notePath) {
          const notePath = link.notePath;
          return (
            <button
              key={link.id}
              type="button"
              onClick={() => {
                useApp.getState().openNoteDrawer(notePath);
                onNavigate?.();
              }}
              className={chipClass}
            >
              <Icon className="size-3 shrink-0" aria-hidden />
              <bdi className="truncate">{link.label}</bdi>
            </button>
          );
        }
        if (link.to) {
          return inRouter ? (
            <Link key={link.id} to={link.to} onClick={onNavigate} className={chipClass}>
              <Icon className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{link.label}</span>
            </Link>
          ) : (
            <a key={link.id} href={link.to} onClick={onNavigate} className={chipClass}>
              <Icon className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{link.label}</span>
            </a>
          );
        }
        return null;
      })}
    </div>
  );
}

function FormattedBlocksView({ blocks }: { blocks: readonly FormattedBlock[] }) {
  const t = useT();
  if (blocks.length === 0) return null;
  return (
    <div className="mt-2 space-y-2">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "accounts":
            return (
              <div key={idx} className="overflow-hidden rounded-xl border border-line/85 bg-sunken/35">
                {block.heading && (
                  <p className="border-b border-line/70 px-2.5 py-1.5 text-[0.6875rem] font-semibold text-ink-2">
                    {block.heading}
                  </p>
                )}
                <ul className="divide-y divide-line/60">
                  {block.items.map((acct, i) => (
                    <li
                      key={i}
                      className={cn(
                        "flex items-center gap-2 px-2.5 py-1.5 text-xs",
                        i === 0 && "bg-ok-soft/40",
                      )}
                    >
                      <Landmark className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-ink">{acct.name}</span>
                        {(acct.mask || acct.institution) && (
                          <span className="block truncate text-[0.6875rem] text-ink-3">
                            {[acct.institution, acct.mask].filter(Boolean).join(" · ")}
                          </span>
                        )}
                      </div>
                      {acct.balance && (
                        <span
                          className={cn(
                            "shrink-0 font-mono text-[0.6875rem] font-semibold tabular-nums",
                            acct.negative ? "text-bad" : "text-ok",
                          )}
                        >
                          {acct.balance}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {block.omitted ? (
                  <p className="border-t border-line/60 px-2.5 py-1 text-[0.6875rem] text-ink-3">
                    {t("chat.activity.moreItems", { count: block.omitted })}
                  </p>
                ) : null}
              </div>
            );
          case "rows":
            return (
              <div key={idx} className="overflow-hidden rounded-xl border border-line/85 bg-sunken/35">
                {block.heading && (
                  <p className="border-b border-line/70 px-2.5 py-1.5 text-[0.6875rem] font-semibold text-ink-2">
                    {block.heading}
                  </p>
                )}
                <ul className="divide-y divide-line/60">
                  {block.items.map((row, i) => (
                    <li key={i} className="flex items-start justify-between gap-2 px-2.5 py-1.5 text-xs">
                      <div className="min-w-0 flex-1">
                        {row.href ? (
                          <a
                            href={row.href}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="block truncate font-medium text-accent hover:underline"
                          >
                            {row.title}
                          </a>
                        ) : (
                          <span className="block font-medium text-ink [overflow-wrap:anywhere]">{row.title}</span>
                        )}
                        {row.subtitle && (
                          <span className="block text-[0.6875rem] text-ink-3 [overflow-wrap:anywhere]">{row.subtitle}</span>
                        )}
                      </div>
                      {row.value && (
                        <span
                          className={cn(
                            "shrink-0 font-mono text-[0.6875rem] tabular-nums",
                            row.valueTone === "ok"
                              ? "font-semibold text-ok"
                              : row.valueTone === "bad"
                                ? "font-semibold text-bad"
                                : "text-ink-2",
                          )}
                        >
                          {row.value}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {block.omitted ? (
                  <p className="border-t border-line/60 px-2.5 py-1 text-[0.6875rem] text-ink-3">
                    {t("chat.activity.moreItems", { count: block.omitted })}
                  </p>
                ) : null}
              </div>
            );
          case "goal":
            return (
              <div key={idx} className="rounded-xl border border-line/85 bg-sunken/40 p-2.5 text-xs">
                <p className="font-medium text-ink [overflow-wrap:anywhere]">{block.title}</p>
                {block.badges.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {block.badges.map((badge, i) => (
                      <span
                        key={i}
                        className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[0.6875rem] font-medium", TONE_PILL[badge.tone])}
                      >
                        {badge.label}
                      </span>
                    ))}
                  </div>
                )}
                {block.steps && block.steps.length > 0 && (
                  <ol className="mt-2 space-y-1 text-[0.6875rem] text-ink-2">
                    {block.steps.map((step, i) => (
                      <li key={i} className="flex gap-1.5 [overflow-wrap:anywhere]">
                        <span className="shrink-0 font-mono text-ink-3">{i + 1}.</span>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {block.note && (
                  <p className="mt-1.5 text-[0.6875rem] leading-relaxed text-ink-3 [overflow-wrap:anywhere]">{block.note}</p>
                )}
              </div>
            );
          case "kv":
            return (
              <dl key={idx} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-xl border border-line/85 bg-sunken/35 px-2.5 py-2 text-xs">
                {block.items.map((kv, i) => (
                  <div key={i} className="contents">
                    <dt className="text-[0.6875rem] font-medium text-ink-3">{kv.label}</dt>
                    <dd className="text-[0.6875rem] text-ink [overflow-wrap:anywhere]">{kv.value}</dd>
                  </div>
                ))}
              </dl>
            );
          case "empty":
            return (
              <div key={idx} className="rounded-xl border border-line/85 bg-sunken/35 px-2.5 py-2 text-xs">
                <p className="flex items-center gap-1.5 font-medium text-ink-2">
                  <CircleSlash className="size-3.5 shrink-0 text-ink-3" aria-hidden />
                  <span>{block.title}</span>
                </p>
                {block.detail && <p className="mt-0.5 pl-5 text-[0.6875rem] text-ink-3 [overflow-wrap:anywhere]">{block.detail}</p>}
                {block.note && <p className="mt-1 pl-5 text-[0.6875rem] text-ink-3 [overflow-wrap:anywhere]">{block.note}</p>}
              </div>
            );
          case "notice":
            return (
              <p
                key={idx}
                className={cn(
                  "rounded-xl px-2.5 py-2 text-[0.6875rem] leading-relaxed [overflow-wrap:anywhere]",
                  block.tone === "bad"
                    ? "bg-bad-soft text-bad"
                    : block.tone === "warn"
                      ? "bg-warn-soft text-warn"
                      : block.tone === "ok"
                        ? "bg-ok-soft text-ok"
                        : "bg-sunken/60 text-ink-2",
                )}
              >
                {block.text}
              </p>
            );
          case "list":
            return (
              <ul key={idx} className="space-y-1 rounded-xl border border-line/85 bg-sunken/35 px-2.5 py-2 text-[0.6875rem] text-ink-2">
                {block.items.map((entry, i) => (
                  <li key={i} className="flex gap-1.5 [overflow-wrap:anywhere]">
                    <span className="text-ink-3" aria-hidden>•</span>
                    <span>{entry}</span>
                  </li>
                ))}
                {block.omitted ? (
                  <li className="pt-0.5 text-ink-3">{t("chat.activity.moreItems", { count: block.omitted })}</li>
                ) : null}
              </ul>
            );
          case "markdown":
            return (
              <p key={idx} className="whitespace-pre-line rounded-xl border border-line/80 bg-sunken/35 px-2.5 py-2 text-[0.6875rem] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
                {block.text}
              </p>
            );
        }
      })}
    </div>
  );
}

function TechnicalJsonDisclosure({
  rawArgs,
  rawResult,
  defaultOpen,
}: {
  rawArgs?: unknown;
  rawResult?: string;
  defaultOpen: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);

  const hasArgs = rawArgs !== undefined && !(typeof rawArgs === "object" && rawArgs !== null && Object.keys(rawArgs).length === 0);
  const hasResult = Boolean(rawResult && rawResult.trim());
  if (!hasArgs && !hasResult) return null;

  const argsText = hasArgs ? JSON.stringify(rawArgs, null, 2) : "";
  const copyAll = async () => {
    const combined = [hasArgs ? `// Input\n${argsText}` : "", hasResult ? `// Output\n${rawResult}` : ""].filter(Boolean).join("\n\n");
    try {
      await navigator.clipboard.writeText(combined);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      useApp.getState().toast(t("chat.copyBlocked"), "bad");
    }
  };

  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mt-2 border-t border-line/70 pt-1.5 text-[0.6875rem]"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1 rounded py-0.5 font-medium text-ink-3 outline-none transition-colors hover:text-ink-2 focus-visible:ring-2 focus-visible:ring-accent">
        <ChevronRight className={cn("size-3 shrink-0 transition-transform duration-150", open && "rotate-90")} aria-hidden />
        <span className="flex-1 truncate">{t("chat.activity.technicalJson")}</span>
      </summary>
      {open && (
        <div className="mt-1.5 space-y-2">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void copyAll()}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium text-ink-3 hover:bg-hover hover:text-ink"
            >
              {copied ? <Check className="size-3 text-ok" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              <span>{copied ? t("common.copied") : t("common.copy")}</span>
            </button>
          </div>
          {hasArgs && (
            <div>
              <p className="mb-1 text-[0.625rem] font-semibold tracking-wider text-ink-3 uppercase">
                {t("chat.activity.inputLabel")}
              </p>
              <pre className="max-h-40 overflow-auto rounded-lg border border-line/80 bg-sunken/70 p-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
                {argsText}
              </pre>
            </div>
          )}
          {hasResult && (
            <div>
              <p className="mb-1 text-[0.625rem] font-semibold tracking-wider text-ink-3 uppercase">
                {t("chat.activity.outputLabel")}
              </p>
              <pre className="max-h-48 overflow-auto rounded-lg border border-line/80 bg-sunken/70 p-2 font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
                {rawResult}
              </pre>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

function NodeIcon({ item }: { item: ActivityItem }) {
  if (item.kind === "thought") {
    return (
      <span
        className="grid size-7 shrink-0 place-items-center rounded-full bg-purple-500/15 text-purple-700 ring-2 ring-surface dark:bg-purple-400/20 dark:text-purple-300"
        aria-hidden
      >
        <Brain className="size-3.5" strokeWidth={2} />
      </span>
    );
  }
  if (item.kind === "goal") {
    return (
      <span
        className="grid size-7 shrink-0 place-items-center rounded-full bg-amber-500/18 text-amber-700 ring-2 ring-surface dark:bg-amber-400/20 dark:text-amber-300"
        aria-hidden
      >
        <Target className="size-3.5" strokeWidth={2} />
      </span>
    );
  }
  if (item.status === "error") {
    return (
      <span
        className="grid size-7 shrink-0 place-items-center rounded-full bg-bad-soft text-bad ring-2 ring-surface"
        aria-hidden
      >
        <CircleAlert className="size-3.5" strokeWidth={2} />
      </span>
    );
  }
  return (
    <span
      className="grid size-7 shrink-0 place-items-center rounded-full bg-teal-500/15 text-teal-700 ring-2 ring-surface dark:bg-teal-400/20 dark:text-teal-300"
      aria-hidden
    >
      <Wrench className="size-3.5" strokeWidth={2} />
    </span>
  );
}

function StepStatusIcon({ status }: { status: ActivityItem["status"] }) {
  if (status === "running" || status === "streaming") return <Spinner className="size-3 shrink-0 text-accent" />;
  if (status === "waiting") return <Hourglass className="size-3 shrink-0 text-warn" aria-hidden />;
  if (status === "done") return <Check className="size-3 shrink-0 text-ok" strokeWidth={2.5} aria-hidden />;
  if (status === "error") return <CircleAlert className="size-3 shrink-0 text-bad" aria-hidden />;
  return <CircleSlash className="size-3 shrink-0 text-ink-3" aria-hidden />;
}

export function ActivityStepCard({
  item,
  links,
  isLast,
  highlighted,
  onNavigate,
}: {
  item: ActivityItem;
  links: readonly SystemLink[];
  isLast: boolean;
  highlighted?: boolean;
  onNavigate?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const showTechnicalDetails = useApp((s) => s.settings.showTechnicalDetails);
  const [expanded, setExpanded] = useState(false);
  const [bodyExpanded, setBodyExpanded] = useState(false);

  const isActive = item.status === "running" || item.status === "streaming";
  const liveMs = useLiveElapsedMs(isActive && item.durationMs === undefined, item.createdAt);
  const durText = formatDurationMs(item.durationMs ?? liveMs);
  const timeText = formatClockTime(item.createdAt, locale);

  const formatted = useMemo(() => {
    if (item.kind === "thought") return null;
    const labels: FormatterLabels = {
      locale,
      completed: t("chat.activity.completed"),
      linkedAccounts: t("chat.activity.linkedAccounts"),
      accountsFound: (count) => t("chat.activity.accountsFound", { count }),
      noMatches: t("chat.activity.noMatches"),
      goalActive: t("chat.activity.goalActive"),
      goalApproved: t("chat.activity.goalApproved"),
      waitingForYou: t("nav.waitingForYou"),
      failed: t("parts.status.error"),
    };
    return formatToolActivity(item.part, labels);
  }, [item, locale, t]);

  const cardHighlight = highlighted ? "ring-2 ring-accent/55 border-accent/45" : "border-line/90";

  if (item.kind === "thought") {
    const { title, body } = splitThoughtTitleAndBody(item.text, item.title);
    const isLong = body.length > 320;
    const shownBody = isLong && !bodyExpanded ? `${body.slice(0, 320).trimEnd()}…` : body;
    return (
      <div
        data-activity-step={item.id}
        data-activity-message={item.messageId}
        className="relative flex gap-2.5"
      >
        <div className="relative flex w-7 shrink-0 flex-col items-center">
          <NodeIcon item={item} />
          {!isLast && <span className="mt-1 w-px flex-1 bg-line" aria-hidden />}
        </div>
        <div className={cn("mb-3 min-w-0 flex-1 rounded-xl border bg-surface px-3 py-2.5 shadow-soft transition-[border-color,box-shadow]", cardHighlight)}>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.6875rem]">
            <span className="font-semibold tracking-[0.04em] text-purple-700 uppercase dark:text-purple-300">
              {t("chat.activity.thoughtKicker")}
            </span>
            {timeText && <span className="text-ink-3">· {timeText}</span>}
            {durText && <span className="font-mono text-ink-3 tabular-nums">· {durText}</span>}
            {item.status === "streaming" && <Spinner className="ml-auto size-3 text-accent" />}
          </div>
          {title && <p className="mt-1 text-xs font-semibold text-ink [overflow-wrap:anywhere]">{title}</p>}
          {shownBody && (
            <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
              {shownBody}
            </p>
          )}
          {isLong && (
            <button
              type="button"
              onClick={() => setBodyExpanded((v) => !v)}
              className="mt-1 text-[0.6875rem] font-medium text-accent hover:underline"
            >
              {bodyExpanded ? t("chat.activity.showLess") : t("chat.activity.showMore")}
            </button>
          )}
          <SystemLinkChips links={links} onNavigate={onNavigate} />
        </div>
      </div>
    );
  }

  const compact = Boolean(formatted?.compactByDefault && !expanded && !showTechnicalDetails);

  return (
    <div
      data-activity-step={item.id}
      data-activity-message={item.messageId}
      className="relative flex gap-2.5"
    >
      <div className="relative flex w-7 shrink-0 flex-col items-center">
        <NodeIcon item={item} />
        {!isLast && <span className="mt-1 w-px flex-1 bg-line" aria-hidden />}
      </div>
      <div className={cn("mb-3 min-w-0 flex-1 rounded-xl border bg-surface px-3 py-2 shadow-soft transition-[border-color,box-shadow]", cardHighlight)}>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={!compact}
          className="flex w-full items-center gap-1.5 text-left"
        >
          <StepStatusIcon status={item.status} />
          <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{item.part.label}</span>
          {durText && <span className="shrink-0 font-mono text-[0.6875rem] text-ink-3 tabular-nums">{durText}</span>}
          {compact && formatted?.badge && (
            <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[0.625rem] font-medium", TONE_PILL[formatted.badge.tone])}>
              {formatted.badge.label}
            </span>
          )}
        </button>

        {!compact && formatted && (
          <>
            {formatted.inputSummary && (
              <p className="mt-1 text-[0.6875rem] text-ink-3 [overflow-wrap:anywhere]">{formatted.inputSummary}</p>
            )}
            <FormattedBlocksView blocks={formatted.blocks} />
            {formatted.badge && (
              <div className="mt-2">
                <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-medium", TONE_PILL[formatted.badge.tone])}>
                  {formatted.badge.tone === "ok" && <Check className="size-3" strokeWidth={2.5} aria-hidden />}
                  {formatted.badge.label}
                </span>
              </div>
            )}
            <SystemLinkChips links={links} onNavigate={onNavigate} />
            <TechnicalJsonDisclosure
              key={String(showTechnicalDetails)}
              rawArgs={formatted.rawArgs}
              rawResult={formatted.rawResult}
              defaultOpen={showTechnicalDetails}
            />
          </>
        )}
      </div>
    </div>
  );
}
